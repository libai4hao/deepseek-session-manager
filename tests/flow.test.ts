import { describe, expect, it } from 'vitest';
import { classifyLinks } from '../src/core/flow';
import { buildIndex } from '../src/core/guard';
import type { ParsedLink, SessionMeta } from '../src/core/types';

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
