import { describe, expect, it } from 'vitest';
import { assertDeletable, buildDeleteGate, captureSnapshots, classifyLinks, streamSnapshots, verifyAndReconcile } from '../src/core/flow';
import { buildIndex } from '../src/core/guard';
import type { ApiResult, ExecResult, ParsedLink, SessionMeta } from '../src/core/types';

const A = 'a'.repeat(36);
const B = 'b'.repeat(36);
const sessions: SessionMeta[] = [
  { id: A, title: '普通会话', pinned: false, updatedAt: 100 },
  { id: B, title: '置顶会话', pinned: true, updatedAt: 200 },
];
const index = buildIndex(sessions);
const link = (id: string): ParsedLink => ({ raw: `https://chat.deepseek.com/a/chat/s/${id}`, kind: 'session', id });

describe('classifyLinks', () => {
  it('classifies an existing unpinned session as delete', () => {
    expect(classifyLinks([link(A)], index, { protectPinned: true })[0])
      .toMatchObject({ action: 'delete', id: A, title: '普通会话', updatedAt: 100, pinned: false });
  });
  it('rejects an unknown id as NOT_FOUND', () => {
    expect(classifyLinks([link('c'.repeat(36))], index, { protectPinned: true })[0])
      .toMatchObject({ action: 'reject', code: 'NOT_FOUND' });
  });
  it('rejects a pinned session as PINNED_PROTECTED by default', () => {
    expect(classifyLinks([link(B)], index, { protectPinned: true })[0])
      .toMatchObject({ action: 'reject', code: 'PINNED_PROTECTED' });
  });
  it('allows a pinned session when protection is off', () => {
    expect(classifyLinks([link(B)], index, { protectPinned: false })[0])
      .toMatchObject({ action: 'delete', id: B });
  });
  it('rejects a share link as NOT_OWNED', () => {
    expect(classifyLinks([{ raw: 'x', kind: 'share', reason: '分享页只读' }], index, { protectPinned: true })[0])
      .toMatchObject({ action: 'reject', code: 'NOT_OWNED' });
  });
  it('skips a done session as RESUME_DONE', () => {
    expect(classifyLinks([link(A)], index, { protectPinned: true, doneIds: new Set([A]) })[0])
      .toMatchObject({ action: 'skip', code: 'RESUME_DONE', id: A });
  });
});

function gateTransport(pages: Array<Record<string, unknown>>) {
  return {
    async get<T>(): Promise<ApiResult<T>> {
      const page = pages.shift();
      if (!page) throw new Error('unexpected page request');
      return { http: 200, code: 0, data: page } as ApiResult<T>;
    },
    async post<T>(): Promise<ApiResult<T>> { return { http: 200, code: 0 } as ApiResult<T>; },
  };
}

describe('assertDeletable', () => {
  it('passes an unchanged, unpinned session', () => {
    expect(() => assertDeletable(A, index, 100, { protectPinned: true })).not.toThrow();
  });
  it('throws when the session is no longer in the gate index', () => {
    expect(() => assertDeletable('c'.repeat(36), index, 100, { protectPinned: true })).toThrow(/已不存在/);
  });
  it('throws when a protected session is pinned', () => {
    expect(() => assertDeletable(B, index, 200, { protectPinned: true })).toThrow(/受保护/);
  });
  it('throws when updatedAt changed since the preview', () => {
    expect(() => assertDeletable(A, index, 101, { protectPinned: true })).toThrow(/已更新/);
  });
});

describe('buildDeleteGate', () => {
  it('stops paging once every gate id is found', async () => {
    const transport = gateTransport([{ chat_sessions: [{ id: A, updated_at: 100, pinned: false }], has_more: true }]);
    const sessions = await buildDeleteGate(transport, [A]);
    expect(sessions.map(s => s.id)).toEqual([A]);
  });
  it('walks every page when a gate id is missing', async () => {
    const transport = gateTransport([
      { chat_sessions: [{ id: A, updated_at: 100, seq_id: 2, pinned: false }], has_more: true, next_cursor: 1 },
      { chat_sessions: [{ id: B, updated_at: 90, seq_id: 1, pinned: false }], has_more: false },
    ]);
    const sessions = await buildDeleteGate(transport, ['c'.repeat(36)]);
    expect(sessions.map(s => s.id)).toEqual([A, B]);
  });
});

function messagesTransport(messages: unknown[]) {
  return {
    async get<T>(path: string): Promise<ApiResult<T>> {
      if (path.includes('history_messages')) {
        return { http: 200, code: 0, data: { chat_messages: messages } } as ApiResult<T>;
      }
      throw new Error('unexpected get: ' + path);
    },
    async post<T>(): Promise<ApiResult<T>> { return { http: 200, code: 0 } as ApiResult<T>; },
  };
}

describe('captureSnapshots', () => {
  it('builds one snapshot per meta from its messages', async () => {
    const transport = messagesTransport([
      { message_id: 1, role: 'user', inserted_at: 1, fragments: [{ type: 'text', content: 'hi' }] },
    ]);
    const snapshots = await captureSnapshots(transport, [sessions[0]]);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ id: A, messageCount: 1 });
  });
  it('throws when a captured snapshot is empty', async () => {
    await expect(captureSnapshots(messagesTransport([]), [sessions[0]])).rejects.toThrow(/快照为空/);
  });
});

describe('streamSnapshots', () => {
  it('hands each snapshot over as soon as it is captured', async () => {
    const transport = messagesTransport([
      { message_id: 1, role: 'user', inserted_at: 1, fragments: [{ type: 'text', content: 'hi' }] },
    ]);
    const seen: Array<[string, number, number]> = [];

    await streamSnapshots(transport, [sessions[0]], (snapshot, index, total) => {
      seen.push([snapshot.id, index, total]);
    });

    expect(seen).toEqual([[A, 0, 1]]);
  });

  it('fails on an empty capture before calling the callback', async () => {
    const seen: string[] = [];
    await expect(streamSnapshots(messagesTransport([]), [sessions[0]], snapshot => {
      seen.push(snapshot.id);
    })).rejects.toThrow(/快照为空/);
    expect(seen).toEqual([]);
  });
});

describe('verifyAndReconcile', () => {
  it('reconciles against a successful verification', async () => {
    const transport = gateTransport([{ chat_sessions: [], has_more: false }]);
    const results: ExecResult[] = [
      { id: A, status: 'deleted', attempts: 1, ms: 1 },
      { id: B, status: 'deleted', attempts: 1, ms: 1 },
    ];
    const { results: out } = await verifyAndReconcile(transport, [A, B], results);
    expect(out.map(r => r.status)).toEqual(['deleted', 'deleted']);
  });
  it('degrades to failed when verification fails', async () => {
    const transport = {
      async get<T>(): Promise<ApiResult<T>> { throw new Error('network down'); },
      async post<T>(): Promise<ApiResult<T>> { return { http: 200, code: 0 } as ApiResult<T>; },
    };
    const results: ExecResult[] = [{ id: A, status: 'deleted', attempts: 1, ms: 1 }];
    const { results: out, verify, verifyError } = await verifyAndReconcile(transport, [A], results);
    expect(verify).toBeUndefined();
    expect(verifyError).toBe('network down');
    expect(out[0]).toMatchObject({ status: 'failed', reason: 'VERIFY_FAILED' });
  });
});
