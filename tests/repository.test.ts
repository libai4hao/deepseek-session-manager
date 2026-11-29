import { describe, expect, it } from 'vitest';
import { getMessages, listSessions } from '../src/core/repository';
import type { ApiResult, Transport } from '../src/core/types';

function transportFor(pages: Array<Record<string, unknown>>): Transport {
  return {
    async get<T>(): Promise<ApiResult<T>> {
      const page = pages.shift();
      if (!page) throw new Error('unexpected page request');
      return { http: 200, code: 0, data: page } as ApiResult<T>;
    },
    async post<T>(): Promise<ApiResult<T>> { return { http: 200, code: 0 } as ApiResult<T>; },
  };
}

describe('listSessions pagination safety', () => {
  it('does not return a partial list when maxPages is exhausted', async () => {
    const transport = transportFor([
      { chat_sessions: [{ id: 'a', updated_at: 3, seq_id: 3, pinned: false }], has_more: true, next_cursor: 2 },
      { chat_sessions: [{ id: 'b', updated_at: 2, seq_id: 2, pinned: false }], has_more: true, next_cursor: 1 },
    ]);
    await expect(listSessions(transport, { maxPages: 2 })).rejects.toThrow(/最大页数/);
  });

  it('returns all pages when the final page confirms completion', async () => {
    const transport = transportFor([
      { chat_sessions: [{ id: 'a', updated_at: 3, seq_id: 3, pinned: false }], has_more: true, next_cursor: 2 },
      { chat_sessions: [{ id: 'b', updated_at: 2, seq_id: 2, pinned: false }], has_more: false },
    ]);
    const sessions = await listSessions(transport, { maxPages: 2 });
    expect(sessions.map(session => session.id)).toEqual(['a', 'b']);
  });

  it('stops paging early when the wanted id is already found', async () => {
    // Only one page is provided: touching a second page would throw 'unexpected page request'.
    const transport = transportFor([
      { chat_sessions: [{ id: 'a', updated_at: 3, seq_id: 3, pinned: false }], has_more: true, next_cursor: 2 },
    ]);
    const sessions = await listSessions(transport, { maxPages: 5, stopWhenFound: ['a'] });
    expect(sessions.map(session => session.id)).toEqual(['a']);
  });

  it('still walks every page when a wanted id is missing', async () => {
    const transport = transportFor([
      { chat_sessions: [{ id: 'a', updated_at: 3, seq_id: 3, pinned: false }], has_more: true, next_cursor: 2 },
      { chat_sessions: [{ id: 'b', updated_at: 2, seq_id: 2, pinned: false }], has_more: false },
    ]);
    const sessions = await listSessions(transport, { maxPages: 5, stopWhenFound: ['missing-id'] });
    expect(sessions.map(session => session.id)).toEqual(['a', 'b']);
  });

  it('does not let the preview shortcut hide a malformed page envelope', async () => {
    // Wanted id is present, but the page never says has_more: that is still an invalid
    // response and must not be reported as a successful preview.
    const transport = transportFor([
      { chat_sessions: [{ id: 'a', updated_at: 3, seq_id: 3, pinned: false }] },
    ]);
    await expect(listSessions(transport, { stopWhenFound: ['a'] })).rejects.toThrow(/has_more/);
  });

  it('refuses to loop when the server keeps returning the same page', async () => {
    const page = { chat_sessions: [{ id: 'a', updated_at: 3, seq_id: 3, pinned: false }], has_more: true, next_cursor: 3 };
    const transport = transportFor([page, page, page]);
    await expect(listSessions(transport, { maxPages: 10 })).rejects.toThrow(/游标未推进/);
  });

  it('rejects an empty page that still claims more results', async () => {
    const transport = transportFor([{ chat_sessions: [], has_more: true }]);
    await expect(listSessions(transport)).rejects.toThrow(/空页/);
  });

  it('rejects a missing pagination flag or session array', async () => {
    await expect(listSessions(transportFor([{ chat_sessions: [] }]))).rejects.toThrow(/has_more/);
    await expect(listSessions(transportFor([{ has_more: false }]))).rejects.toThrow(/chat_sessions/);
  });

  it('rejects invalid declared cursors instead of silently changing dialect', async () => {
    await expect(listSessions(transportFor([
      { chat_sessions: [{ id: 'a', updated_at: 3, seq_id: 3, pinned: false }], has_more: true, next_cursor: 'bad' },
    ]))).rejects.toThrow(/next_cursor/);
    await expect(listSessions(transportFor([
      { chat_sessions: [{ id: 'a', updated_at: 3, seq_id: false, pinned: false }], has_more: true },
    ]))).rejects.toThrow(/seq_id/);
  });

  it('rejects invalid session metadata instead of failing open', async () => {
    const invalid = [
      { id: '', updated_at: 1, pinned: false },
      { id: 'a', updated_at: 1, pinned: 'true' },
      { id: 'a', updated_at: 1 },
      { id: 'a', updated_at: 1, pinned: null },
      { id: 'a', updated_at: '1', pinned: false },
      { id: 'a', updated_at: 1, pinned: false, seq_id: false },
      { id: 'a', updated_at: 1, pinned: false, seq_id: '' },
    ];

    for (const session of invalid) {
      await expect(listSessions(transportFor([{ chat_sessions: [session], has_more: false }]))).rejects.toThrow();
    }
  });

  it('falls back to the time cursor when seq ids are null', async () => {
    const paths: string[] = [];
    const pages = [
      { chat_sessions: [{ id: 'a', updated_at: 3, seq_id: null, pinned: false }], has_more: true },
      { chat_sessions: [{ id: 'b', updated_at: 2, seq_id: null, pinned: false }], has_more: false },
    ];
    const transport: Transport = {
      async get<T>(path: string): Promise<ApiResult<T>> {
        paths.push(path);
        return { http: 200, code: 0, data: pages.shift() } as ApiResult<T>;
      },
      async post<T>(): Promise<ApiResult<T>> {
        return { http: 200, code: 0 } as ApiResult<T>;
      },
    };

    await listSessions(transport);

    expect(paths[1]).toContain('lte_cursor.pinned=false');
    expect(paths[1]).toContain('lte_cursor.updated_at=3');
    expect(paths[1]).not.toContain('before_seq_id=0');
  });

  it('keeps paging when the inclusive time cursor only repeats the boundary session', async () => {
    const paths: string[] = [];
    const pages = [
      { chat_sessions: [{ id: 'a', updated_at: 3, seq_id: null, pinned: false }], has_more: true },
      {
        chat_sessions: [
          { id: 'a', updated_at: 3, seq_id: null, pinned: false },
          { id: 'b', updated_at: 2, seq_id: null, pinned: false },
        ],
        has_more: false,
      },
    ];
    const transport: Transport = {
      async get<T>(path: string): Promise<ApiResult<T>> {
        paths.push(path);
        return { http: 200, code: 0, data: pages.shift() } as ApiResult<T>;
      },
      async post<T>(): Promise<ApiResult<T>> {
        return { http: 200, code: 0 } as ApiResult<T>;
      },
    };

    const sessions = await listSessions(transport);

    expect(sessions.map(session => session.id)).toEqual(['a', 'b']);
    expect(paths[1]).toContain('lte_cursor.pinned=false');
  });

  it('still refuses a repeated time page that adds nothing new', async () => {
    const page = { chat_sessions: [{ id: 'a', updated_at: 3, seq_id: null, pinned: false }], has_more: true };
    await expect(listSessions(transportFor([page, page, page]), { maxPages: 5 })).rejects.toThrow(/游标未推进/);
  });
});

describe('getMessages validation', () => {
  it('accepts an explicitly empty message array', async () => {
    const transport = transportFor([{ chat_messages: [] }]);
    await expect(getMessages(transport, 'session-1')).resolves.toEqual([]);
  });

  it('rejects missing or malformed message arrays', async () => {
    await expect(getMessages(transportFor([{}]), 'session-1')).rejects.toThrow(/chat_messages/);
    await expect(getMessages(transportFor([{ chat_messages: [null] }]), 'session-1')).rejects.toThrow(/chat_messages/);
    await expect(getMessages(transportFor([{ chat_messages: [{ fragments: 'bad' }] }]), 'session-1')).rejects.toThrow(/fragments/);
    await expect(getMessages(transportFor([{ chat_messages: [{ message_id: 1, role: 'user', inserted_at: 1 }] }]), 'session-1')).rejects.toThrow(/fragments/);
  });

  it('rejects missing or coerced message fields', async () => {
    const valid = { message_id: 1, role: 'user', inserted_at: 1, fragments: [{ type: 'text', content: 'ok' }] };
    const invalid = [
      { ...valid, message_id: '1' },
      { ...valid, role: 1 },
      { ...valid, inserted_at: undefined },
      { ...valid, fragments: [{ type: 1, content: 'ok' }] },
      { ...valid, fragments: [{ type: 'text', content: 1 }] },
    ];

    for (const message of invalid) {
      await expect(getMessages(transportFor([{ chat_messages: [message] }]), 'session-1')).rejects.toThrow();
    }
  });

  it('accepts non-text fragments that carry no content field', async () => {
    const transport = transportFor([
      {
        chat_messages: [
          {
            message_id: 1,
            role: 'assistant',
            inserted_at: 1,
            fragments: [
              { id: 'file-1', type: 'FILE', files: [{ name: 'spec.pdf' }] },
              { type: 'RESPONSE', content: 'hi' },
            ],
          },
        ],
      },
    ]);

    const messages = await getMessages(transport, 'session-1');

    expect(messages[0].fragments[0]).toMatchObject({ type: 'FILE', content: '' });
    expect(messages[0].fragments[0].detail).toMatchObject({ id: 'file-1' });
    expect(messages[0].fragments[1].content).toBe('hi');
  });

  it('rejects a nonzero business code', async () => {
    const transport: Transport = {
      async get<T>(): Promise<ApiResult<T>> {
        return { http: 200, code: 0, bizCode: 1, data: { chat_messages: [] } } as ApiResult<T>;
      },
      async post<T>(): Promise<ApiResult<T>> {
        return { http: 200, code: 0 } as ApiResult<T>;
      },
    };

    await expect(getMessages(transport, 'session-1')).rejects.toThrow(/业务码/);
  });
});
