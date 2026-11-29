import { ApiFailure } from './http';
import type { ChatMessage, SessionMeta, Transport } from './types';

const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalNum(value: unknown): number | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return undefined;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function cursorNum(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = optionalNum(value);
  if (parsed === undefined) {
    throw new Error(`分页字段 ${field} 无效；拒绝返回不完整会话列表`);
  }
  return parsed;
}

function requiredNum(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`接口字段 ${field} 无效；拒绝使用不完整数据`);
  }
  return value;
}

function requiredString(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value)) {
    throw new Error(`会话消息字段 ${field} 无效；拒绝生成不完整快照`);
  }
  return value;
}

function toMeta(raw: Record<string, unknown>): SessionMeta {
  const id = raw['id'];
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('会话列表项缺少有效 id；拒绝返回不完整列表');
  }
  if (typeof raw['pinned'] !== 'boolean') {
    throw new Error('会话列表项 pinned 必须为布尔值；拒绝绕过置顶保护');
  }

  const title = raw['title'];
  return {
    id,
    title: typeof title === 'string' && title ? title : '(无标题)',
    pinned: raw['pinned'] === true,
    updatedAt: requiredNum(raw['updated_at'], 'updated_at'),
    seqId: cursorNum(raw['seq_id'], 'seq_id'),
  };
}

/**
 * `fetch_page` has two cursor dialects in the wild:
 *   new: ?count=N&before_seq_id=<seq>, response carries next_cursor / has_more
 *   old: ?lte_cursor.pinned=false&lte_cursor.updated_at=<ts> (inclusive boundary)
 * We start with `count` only, then pick a dialect from the first response.
 *
 * Measured 2026-11-29: the live endpoint returns only `has_more` (no `next_cursor`) and
 * list items carry no `seq_id`, so paging always lands on the time dialect. The time
 * dialect only advances when BOTH cursor fields are sent; `updated_at` alone replays the
 * first page forever. Each page repeats the boundary session once, which `seen` absorbs.
 */
export async function listSessions(
  transport: Transport,
  options: {
    pageSize?: number;
    maxPages?: number;
    /** Live progress for the panel: page number (1-based) and sessions collected so far. */
    onPage?: (page: number, collected: number) => void;
    /**
     * Preview only: stop paging once every listed id has been seen. A missing id still
     * forces a full scan (that is what "不在列表" means), so this only cuts short the
     * the common "link to a recent session" case — 14 pages → 1.
     */
    stopWhenFound?: readonly string[];
    /** Called when stopWhenFound cut the walk short, so the UI can say so. */
    onEarlyStop?: () => void;
  } = {},
): Promise<SessionMeta[]> {
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;

  const sessionsOut: SessionMeta[] = [];
  const seen = new Set<string>();
  let cursor: number | null = null;
  let mode: 'seq' | 'time' | null = null;

  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error('pageSize 必须为正整数');
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new Error('maxPages 必须为正整数');
  let completed = false;
  let satisfied = false;
  for (let page = 0; page < maxPages; page += 1) {
    let path = `/api/v0/chat_session/fetch_page?count=${pageSize}`;
    if (cursor !== null && mode !== null) {
      // Measured on the live site: time paging only works with BOTH cursor fields,
      // `lte_cursor.pinned=false&lte_cursor.updated_at=<ts>`. With updated_at alone the
      // server replays the first page forever, which used to abort the whole listing.
      path +=
        mode === 'seq'
          ? `&before_seq_id=${cursor}`
          : `&lte_cursor.pinned=false&lte_cursor.updated_at=${cursor}`;
    }

    const result = await transport.get<Record<string, unknown>>(path);
    const biz = result.data;

    if (result.http !== 200 || result.code !== 0 || !isRecord(biz)) {
      throw new ApiFailure(result, `会话列表接口异常（http=${result.http}, code=${result.code}）`);
    }
    if (result.bizCode !== undefined && result.bizCode !== 0) {
      throw new ApiFailure(result, `会话列表业务码异常（biz_code=${result.bizCode}）`);
    }
    if (!Array.isArray(biz['chat_sessions']) || biz['chat_sessions'].some(item => !isRecord(item))) {
      throw new Error('会话列表响应缺少有效 chat_sessions 数组；拒绝返回不完整列表');
    }

    const batch = biz['chat_sessions'] as Array<Record<string, unknown>>;

    let added = 0;
    for (const item of batch) {
      const meta = toMeta(item);
      if (!seen.has(meta.id)) {
        seen.add(meta.id);
        sessionsOut.push(meta);
        added += 1;
      }
    }
    options.onPage?.(page + 1, sessionsOut.length);

    // Validate the page envelope before taking the preview shortcut, so a malformed
    // response is not silently accepted just because it happened to contain the id.
    if (typeof biz['has_more'] !== 'boolean') {
      throw new Error('会话分页响应缺少有效 has_more；拒绝返回不完整列表');
    }
    if (!biz['has_more']) {
      completed = true;
      break;
    }

    // Preview shortcut: every wanted id is already found, so later pages cannot change
    // the verdict for those links. The delete gate uses it too (all ids present);
    // verifyDeleted deliberately does not.
    if (
      options.stopWhenFound?.length &&
      options.stopWhenFound.every(id => seen.has(id))
    ) {
      satisfied = true;
      options.onEarlyStop?.();
      break;
    }

    if (batch.length === 0) {
      throw new Error('会话分页返回空页但 has_more=true；拒绝返回不完整列表');
    }

    let candidate: number | undefined;

    const nextCursor = cursorNum(biz['next_cursor'], 'next_cursor');
    if (nextCursor !== undefined) {
      mode = 'seq';
      candidate = nextCursor;
    } else {
      const seqIds = batch
        .map(item => cursorNum(item['seq_id'], 'seq_id'))
        .filter((value): value is number => value !== undefined);

      if (seqIds.length > 0) {
        mode = 'seq';
        candidate = Math.min(...seqIds);
      } else {
        const times = batch
          .map(item => cursorNum(item['updated_at'], 'updated_at'))
          .filter((value): value is number => value !== undefined);

        if (times.length === 0) {
          throw new Error('分页响应声明 has_more=true，但缺少可用游标；拒绝返回不完整会话列表');
        }
        mode = 'time';
        candidate = Math.min(...times);
      }
    }

    // The time cursor is inclusive, so one boundary session repeats by design; only a
    // page that contributes nothing new AND keeps the same cursor is a real stall.
    if (added === 0 && candidate === cursor) {
      throw new Error(`分页游标未推进（${mode}: ${candidate}）；拒绝在重复页面上空转并返回不完整列表`);
    }

    cursor = candidate;
  }

  if (!completed && !satisfied) {
    throw new Error(`会话分页达到最大页数 ${maxPages}，仍无法确认列表完整；已拒绝返回部分结果`);
  }
  return sessionsOut;
}

function toMessage(raw: Record<string, unknown>): ChatMessage {
  if (!Array.isArray(raw['fragments']) || raw['fragments'].some(fragment => !isRecord(fragment))) {
    throw new Error('会话消息 fragments 结构无效；拒绝生成不完整快照');
  }

  const fragments = (raw['fragments'] as Array<Record<string, unknown>>).map(fragment => {
    const type = requiredString(fragment['type'], 'fragments.type');
    const content = fragment['content'];

    if (content !== undefined && content !== null && typeof content !== 'string') {
      throw new Error('会话消息字段 fragments.content 无效；拒绝生成不完整快照');
    }

    // Measured 2026-11-29: FILE fragments are `{id, type, files}` with no `content` at all.
    // Keeping the rest of the payload under `detail` makes the backup lossless.
    const detail = Object.fromEntries(
      Object.entries(fragment).filter(([key]) => key !== 'type' && key !== 'content'),
    );

    return {
      type,
      content: typeof content === 'string' ? content : '',
      ...(Object.keys(detail).length > 0 ? { detail } : {}),
    };
  });

  return {
    messageId: requiredNum(raw['message_id'], 'message_id'),
    role: requiredString(raw['role'], 'role'),
    insertedAt: requiredNum(raw['inserted_at'], 'inserted_at'),
    fragments,
  };
}

export async function getMessages(transport: Transport, sessionId: string): Promise<ChatMessage[]> {
  const path = `/api/v0/chat/history_messages?chat_session_id=${encodeURIComponent(sessionId)}&cache_version=4`;
  const result = await transport.get<Record<string, unknown>>(path);
  const biz = result.data;

  if (result.http !== 200 || result.code !== 0 || !isRecord(biz)) {
    throw new ApiFailure(result, `会话消息接口异常（http=${result.http}, code=${result.code}）`);
  }
  if (result.bizCode !== undefined && result.bizCode !== 0) {
    throw new ApiFailure(result, `会话消息业务码异常（biz_code=${result.bizCode}）`);
  }
  if (!Array.isArray(biz['chat_messages']) || biz['chat_messages'].some(message => !isRecord(message))) {
    throw new Error('会话消息响应缺少有效 chat_messages 数组；拒绝生成空快照');
  }

  const messages = biz['chat_messages'] as Array<Record<string, unknown>>;
  return messages.map(toMessage);
}

/** Tolerant account fingerprint: the payload shape is not documented. */
export async function getAccountId(transport: Transport): Promise<string | undefined> {
  const result = await transport.get<Record<string, unknown>>('/api/v0/users/current');
  const data = result.data;

  for (const key of ['id', 'user_id', 'uid', 'email']) {
    const value = data?.[key];
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

export async function verifyDeleted(
  transport: Transport,
  ids: string[],
): Promise<Array<{ id: string; stillThere: boolean }>> {
  const remaining = new Set((await listSessions(transport)).map(session => session.id));
  return ids.map(id => ({ id, stillThere: remaining.has(id) }));
}
