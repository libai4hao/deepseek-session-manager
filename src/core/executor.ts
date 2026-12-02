import { ApiFailure, classifyResult } from './http';
import type { ApiResult, DeleteShape, ExecHooks, ExecOptions, ExecResult, Transport } from './types';

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const DEFAULT_BACKOFF = [1000, 2000, 4000];

/**
 * A single stale target must not kill the batch (fail-closed per item, not per run),
 * but a *run* of them means the listing moved under us — stop before firing the queue.
 */
const MAX_CONSECUTIVE_VALIDATION_FAILURES = 3;

export function deleteSession(
  transport: Transport,
  id: string,
  shape: DeleteShape,
): Promise<ApiResult<unknown>> {
  const body = shape === 'single' ? { chat_session_id: id } : { chat_session_ids: [id] };
  return transport.post<unknown>('/api/v0/chat_session/delete', body);
}

/**
 * Serial, rate-limited, idempotent delete queue.
 * One auth failure aborts the whole run: continuing with a dead token only produces noise.
 */
export async function runQueue(
  transport: Transport,
  ids: string[],
  options: ExecOptions,
  hooks: ExecHooks = {},
): Promise<ExecResult[]> {
  const sleep = options.sleep ?? defaultSleep;
  const backoff = options.backoff ?? DEFAULT_BACKOFF;
  const cooldownMs = options.forbiddenCooldownMs ?? 30_000;
  const shape = { current: options.shape };

  const results: ExecResult[] = [];
  let aborted = false;
  let stopped = false;
  let consecutiveValidationFailures = 0;

  for (let index = 0; index < ids.length; index += 1) {
    const id = ids[index];

    if (!aborted && !stopped && options.shouldStop?.()) stopped = true;

    if (aborted || stopped) {
      const skipped: ExecResult = {
        id,
        status: 'skipped',
        attempts: 0,
        ms: 0,
        reason: aborted ? 'ABORTED' : 'USER_STOP',
      };
      results.push(skipped);
      hooks.onResult?.(skipped);
      continue;
    }

    if (index > 0) {
      await sleep(index % options.batchSize === 0 ? options.batchPauseMs : options.intervalMs);
    }

    if (options.dryRun) {
      hooks.onStart?.(id, index, ids.length);
      const dry: ExecResult = { id, status: 'skipped', attempts: 0, ms: 0, reason: 'DRY_RUN' };
      results.push(dry);
      hooks.onResult?.(dry);
      continue;
    }

    hooks.onStart?.(id, index, ids.length);

    let requests = 0;
    let retriesUsed = 0;
    let lastReason = 'UNKNOWN';
    let lastMs = 0;
    let lastUncertain = false;
    let outcome: ExecResult | null = null;

    while (outcome === null) {
      try {
        await hooks.beforeDelete?.(id, index, ids.length);
        consecutiveValidationFailures = 0;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        consecutiveValidationFailures += 1;
        aborted = consecutiveValidationFailures >= MAX_CONSECUTIVE_VALIDATION_FAILURES;
        outcome = {
          id,
          status: 'failed',
          attempts: requests,
          ms: lastMs,
          reason: `PRE_DELETE_VALIDATION_FAILED: ${message}`,
        };
        break;
      }

      requests += 1;
      const started = Date.now();

      let response: ApiResult<unknown> | null = null;
      try {
        response = await deleteSession(transport, id, shape.current === 'auto' ? 'single' : shape.current);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'NETWORK';
        if (error instanceof ApiFailure) {
          response = error.result;
          lastReason = message;
        } else {
          const isTimeout = error instanceof Error && (error.name === 'AbortError' || message.includes('超时'));
          lastReason = isTimeout ? `TIMEOUT: ${message}` : message;
          // The POST was dispatched; a client-side abort says nothing about the server.
          lastUncertain = isTimeout;
        }
      }
      lastMs = Date.now() - started;

      if (!response) {
        if (retriesUsed < options.retries) {
          const backoffIndex = retriesUsed;
          retriesUsed += 1;
          await sleep(backoff[Math.min(backoffIndex, backoff.length - 1)] ?? 4000);
          continue;
        }
        break;
      }

      lastUncertain = false;

      const kind = classifyResult(response);

      if (kind === 'ok') {
        const bizOk = response.bizCode === undefined || response.bizCode === 0;
        outcome = bizOk
          ? { id, status: 'deleted', attempts: requests, ms: lastMs }
          : {
              id,
              status: 'failed',
              attempts: requests,
              ms: lastMs,
              reason: response.bizMsg ?? `biz_code=${response.bizCode ?? 'unknown'}`,
            };
        break;
      }

      if (kind === 'schema') {
        if (shape.current === 'auto') {
          shape.current = 'array';
          hooks.onShapeDetected?.('array');
          lastReason = 'SHAPE_SWITCHED';
          continue;
        }
        outcome = { id, status: 'failed', attempts: requests, ms: lastMs, reason: 'SCHEMA_MISMATCH' };
        break;
      }

      if (kind === 'auth') {
        outcome = { id, status: 'aborted', attempts: requests, ms: lastMs, reason: 'AUTH_FAILED' };
        aborted = true;
        break;
      }

      lastReason = kind.toUpperCase();

      if (kind === 'forbidden' || kind === 'rate' || kind === 'server') {
        if (retriesUsed < options.retries) {
          const backoffIndex = retriesUsed;
          retriesUsed += 1;
          // A server-provided Retry-After beats our own guess; no header keeps the old pacing.
          const wait = response.retryAfterMs
            ?? (kind === 'forbidden' ? cooldownMs : backoff[Math.min(backoffIndex, backoff.length - 1)] ?? 4000);
          await sleep(wait);
          continue;
        }
        break;
      }

      outcome = { id, status: 'failed', attempts: requests, ms: lastMs, reason: response.bizMsg ?? kind };
    }

    const final: ExecResult = outcome ?? {
      id,
      status: 'failed',
      attempts: requests,
      ms: lastMs,
      reason: lastReason,
      ...(lastUncertain ? { uncertain: true } : {}),
    };
    results.push(final);
    hooks.onResult?.(final);
  }

  return results;
}

export function reconcileDeletedResults(
  results: ExecResult[],
  verify: Array<{ id: string; stillThere: boolean }> | undefined,
): ExecResult[] {
  return results.map(result => {
    const entry = verify?.find(item => item.id === result.id);

    // A request we sent but never got an answer to: only the re-listing may decide.
    // Never promote an ordinary failure — a 4xx/5xx answer is evidence the delete did not happen.
    if (result.uncertain && result.status === 'failed') {
      if (!entry) return { ...result, status: 'failed', reason: 'VERIFY_FAILED', uncertain: true };
      if (entry.stillThere) return { ...result, status: 'failed', reason: 'VERIFY_STILL_THERE', uncertain: false };
      return { ...result, status: 'deleted', reason: 'VERIFIED_AFTER_TIMEOUT', uncertain: false };
    }

    if (result.status !== 'deleted') return result;
    if (!entry) return { ...result, status: 'failed', reason: 'VERIFY_FAILED' };
    if (entry.stillThere) return { ...result, status: 'failed', reason: 'VERIFY_STILL_THERE' };
    return result;
  });
}
