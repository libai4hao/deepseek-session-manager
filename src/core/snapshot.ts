import type { ChatMessage, SessionMeta } from './types';

export interface SnapshotMessage {
  messageId: number;
  role: string;
  insertedAt: number;
  type: string;
  content: string;
  /** Payload of non-text fragments (files, thinking metadata…) kept for lossless backup. */
  detail?: Record<string, unknown>;
}

export interface Snapshot {
  schema: 'dsx.snapshot.v1';
  id: string;
  title: string;
  pinned: boolean;
  updatedAt: number;
  capturedAt: string;
  messageCount: number;
  messages: SnapshotMessage[];
}

export function validateSnapshot(value: unknown): Snapshot {
  const snapshot = value as Partial<Snapshot> | null;
  if (
    !snapshot ||
    snapshot.schema !== 'dsx.snapshot.v1' ||
    typeof snapshot.id !== 'string' ||
    !snapshot.id ||
    typeof snapshot.title !== 'string' ||
    typeof snapshot.pinned !== 'boolean' ||
    typeof snapshot.updatedAt !== 'number' ||
    !Number.isFinite(snapshot.updatedAt) ||
    typeof snapshot.capturedAt !== 'string' ||
    !Array.isArray(snapshot.messages) ||
    snapshot.messageCount !== snapshot.messages.length
  ) {
    throw new Error('快照结构无效');
  }

  for (const message of snapshot.messages) {
    if (
      !message ||
      typeof message.messageId !== 'number' ||
      !Number.isFinite(message.messageId) ||
      typeof message.role !== 'string' ||
      typeof message.insertedAt !== 'number' ||
      !Number.isFinite(message.insertedAt) ||
      typeof message.type !== 'string' ||
      typeof message.content !== 'string'
    ) {
      throw new Error('快照消息结构无效');
    }
  }

  return snapshot as Snapshot;
}

export function snapshotIdForFileName(id: string): string {
  return Array.from(new TextEncoder().encode(id), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function snapshotMatchesMeta(snapshot: Snapshot, meta: SessionMeta): boolean {
  return snapshot.id === meta.id && snapshot.updatedAt === meta.updatedAt;
}

/**
 * A snapshot is the only way back from an irreversible delete, so an empty capture
 * (zero fragments) cannot stand in for one: it is indistinguishable from no backup.
 * Callers that capture before deleting must fail closed instead of deleting on top of it.
 */
export function assertUsableBackups(snapshots: Snapshot[]): void {
  const empty = snapshots.filter(snapshot => snapshot.messageCount === 0).map(snapshot => snapshot.id);
  if (empty.length > 0) {
    const sample = empty.slice(0, 3).join(', ');
    throw new Error(`快照为空（${empty.length} 条：${sample}）：拒绝在没有备份的情况下删除`);
  }
}

export function buildSnapshot(
  meta: SessionMeta,
  messages: ChatMessage[],
  capturedAt: Date = new Date(),
): Snapshot {
  const flattened: SnapshotMessage[] = messages.flatMap(message =>
    message.fragments.map(fragment => ({
      messageId: message.messageId,
      role: message.role,
      insertedAt: message.insertedAt,
      type: fragment.type,
      content: fragment.content,
      ...(fragment.detail ? { detail: fragment.detail } : {}),
    })),
  );

  return {
    schema: 'dsx.snapshot.v1',
    id: meta.id,
    title: meta.title,
    pinned: meta.pinned,
    updatedAt: meta.updatedAt,
    capturedAt: capturedAt.toISOString(),
    messageCount: flattened.length,
    messages: flattened,
  };
}

export function snapshotFileName(meta: SessionMeta, options: { maskTitle?: boolean } = {}): string {
  const slug = options.maskTitle
    ? 'session'
    : meta.title
        .replace(/[\\/:*?"<>|\s]+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 40) || 'untitled';

  const safeId = snapshotIdForFileName(meta.id);
  const date = new Date(meta.updatedAt * 1000).toISOString().slice(0, 10).replace(/-/g, '');
  return `${date}_${slug}_${safeId}.json`;
}

/**
 * Text for the report header. File-only fragments have no `content`, so fall back to
 * the attached file name rather than printing an empty “首段”.
 */
function fragmentLabel(message: SnapshotMessage | undefined): string {
  if (!message) return '';
  const text = message.content.trim();
  if (text) return text;

  const files = message.detail?.['files'];
  if (Array.isArray(files)) {
    const names = files
      .map(file => (file && typeof file === 'object' ? (file as Record<string, unknown>)['file_name'] : undefined))
      .filter((name): name is string => typeof name === 'string' && name.length > 0);
    if (names.length > 0) return `[附件] ${names.join(', ')}`;
  }

  return message.type ? `[${message.type}]` : '';
}

export function summarizeSnapshot(snapshot: Snapshot): string {
  const first = fragmentLabel(snapshot.messages[0]);
  const last = fragmentLabel(snapshot.messages[snapshot.messages.length - 1]);
  return [
    `会话：${snapshot.title}`,
    `消息片段：${snapshot.messageCount}`,
    `首段：${first.slice(0, 80)}`,
    `末段：${last.slice(0, 80)}`,
  ].join('\n');
}
