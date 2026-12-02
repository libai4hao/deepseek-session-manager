import type { ExecResult, GuardCode, ParsedLink, SessionMeta, Transport } from './types';
import { guardLink } from './guard';
import { getMessages, listSessions, verifyDeleted } from './repository';
import { assertUsableBackups, buildSnapshot } from './snapshot';
import type { Snapshot } from './snapshot';
import { reconcileDeletedResults } from './executor';

export type ClassifiedAction = 'delete' | 'reject' | 'skip';

export interface ClassifiedLink {
  link: ParsedLink;
  id?: string;
  title?: string;
  updatedAt?: number;
  pinned?: boolean;
  action: ClassifiedAction;
  code?: GuardCode | 'RESUME_DONE';
  detail?: string;
}

export function classifyLinks(
  links: ParsedLink[],
  index: Map<string, SessionMeta>,
  options: { protectPinned: boolean; doneIds?: ReadonlySet<string> },
): ClassifiedLink[] {
  return links.map(link => {
    const meta = link.id ? index.get(link.id) : undefined;

    if (link.kind === 'session' && link.id && options.doneIds?.has(link.id)) {
      return {
        link,
        id: link.id,
        title: meta?.title ?? link.id,
        updatedAt: meta?.updatedAt,
        pinned: meta?.pinned,
        action: 'skip',
        code: 'RESUME_DONE',
        detail: '断点续跑：该会话已完成，跳过',
      };
    }

    const outcome = guardLink(link, index, { protectPinned: options.protectPinned });

    if (outcome.ok && outcome.meta) {
      return {
        link,
        id: outcome.meta.id,
        title: outcome.meta.title,
        updatedAt: outcome.meta.updatedAt,
        pinned: outcome.meta.pinned,
        action: 'delete',
        detail: '归属校验通过',
      };
    }

    return {
      link,
      id: link.id,
      title: link.id,
      action: 'reject',
      code: outcome.code,
      detail: outcome.detail,
    };
  });
}

/**
 * How long a delete-gate listing may be reused before it is re-read.
 *
 * The gate is one listing for the whole queue: re-listing per item tripled the wait on a
 * 14-page account (~1400 sessions) for no extra safety on its own. A TTL bounds the
 * staleness window instead of pretending it is zero — inside the window a session that
 * was edited or pinned elsewhere is still deletable. 30s keeps the cost at ~1 extra
 * listing per run while cutting the window from "whole batch" to "last half minute".
 */
export const GATE_TTL_MS = 30_000;

export async function buildDeleteGate(
  transport: Transport,
  ids: readonly string[],
  onPage?: (page: number, collected: number) => void,
): Promise<SessionMeta[]> {
  return listSessions(transport, { onPage, stopWhenFound: ids });
}

export function assertDeletable(
  id: string,
  gateIndex: Map<string, SessionMeta>,
  expectedUpdatedAt: number,
  options: { protectPinned: boolean },
): void {
  const meta = gateIndex.get(id);
  if (!meta) {
    throw new Error(`${id} 已不存在或不再允许删除`);
  }
  if (options.protectPinned && meta.pinned) {
    throw new Error(`${id} 置顶会话受保护`);
  }
  if (meta.updatedAt !== expectedUpdatedAt) {
    throw new Error(`${id} 在确认后已更新`);
  }
}

/**
 * Capture one snapshot at a time and hand it straight to the caller.
 *
 * The browser cannot afford the array variant: 50 long sessions held as objects, then as
 * one JSON string, then as a Blob peaks at three or four copies at once. Streaming lets the
 * panel serialise each snapshot into its blob parts and drop the object immediately.
 */
export async function streamSnapshots(
  transport: Transport,
  metas: SessionMeta[],
  onSnapshot: (snapshot: Snapshot, index: number, total: number) => void | Promise<void>,
): Promise<void> {
  for (let index = 0; index < metas.length; index += 1) {
    const meta = metas[index];
    const messages = await getMessages(transport, meta.id);
    const snapshot = buildSnapshot(meta, messages);
    // Fail before the caller writes anything it would have to take back.
    assertUsableBackups([snapshot]);
    await onSnapshot(snapshot, index, metas.length);
  }
}

export async function captureSnapshots(
  transport: Transport,
  metas: SessionMeta[],
): Promise<Snapshot[]> {
  const snapshots: Snapshot[] = [];
  await streamSnapshots(transport, metas, snapshot => {
    snapshots.push(snapshot);
  });
  return snapshots;
}

export async function verifyAndReconcile(
  transport: Transport,
  ids: string[],
  results: ExecResult[],
): Promise<{
  results: ExecResult[];
  verify?: Array<{ id: string; stillThere: boolean }>;
  verifyError?: string;
}> {
  let verify: Array<{ id: string; stillThere: boolean }> | undefined;
  let verifyError: string | undefined;
  try {
    verify = await verifyDeleted(transport, ids);
  } catch (error) {
    verify = undefined;
    verifyError = error instanceof Error ? error.message : String(error);
  }
  return { results: reconcileDeletedResults(results, verify), verify, verifyError };
}
