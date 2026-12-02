import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readStorageState } from '../src/cli/state';

const TEMP_DIRS: string[] = [];

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function writeState(payload: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsx-state-'));
  TEMP_DIRS.push(dir);
  const file = join(dir, 'auth.json');
  writeFileSync(file, JSON.stringify(payload), 'utf8');
  return file;
}

describe('readStorageState', () => {
  it('reads the bearer token from localStorage.userToken', () => {
    const file = writeState({
      cookies: [
        { name: 'ds_session', value: 'abc', domain: '.deepseek.com' },
        { name: 'other', value: 'zzz', domain: '.example.com' },
      ],
      origins: [
        {
          origin: 'https://chat.deepseek.com',
          localStorage: [{ name: 'userToken', value: JSON.stringify({ value: 'tok_123' }) }],
        },
      ],
    });

    const state = readStorageState(file);

    expect(state.token).toBe('tok_123');
    expect(state.cookieHeader).toBe('ds_session=abc');
  });

  it('tolerates a raw string token', () => {
    const file = writeState({
      origins: [{ origin: 'https://chat.deepseek.com', localStorage: [{ name: 'userToken', value: '"raw-token"' }] }],
    });

    expect(readStorageState(file).token).toBe('raw-token');
  });

  it('does not trust lookalike domains or fallback tokens from unrelated origins', () => {
    const file = writeState({
      cookies: [{ name: 'bad', value: 'x', domain: '.deepseek.com.evil.example' }],
      origins: [
        { origin: 'https://deepseek.com.evil.example', localStorage: [{ name: 'userToken', value: '"evil"' }] },
        { origin: 'https://example.com', localStorage: [{ name: 'userToken', value: '"other"' }] },
      ],
    });
    const state = readStorageState(file);
    expect(state.token).toBeUndefined();
    expect(state.cookieHeader).toBeUndefined();
  });

  it('forwards only cookies a browser would send to chat.deepseek.com', () => {
    const file = writeState({
      cookies: [
        { name: 'parent', value: 'p', domain: '.deepseek.com' },
        { name: 'host', value: 'h', domain: 'chat.deepseek.com' },
        { name: 'api_only', value: 'a', domain: 'api.deepseek.com' },
        { name: 'platform_only', value: 's', domain: 'platform.deepseek.com' },
        { name: 'apex_only', value: 'x', domain: 'deepseek.com' },
        { name: 'other', value: 'o', domain: '.example.com' },
      ],
      origins: [
        { origin: 'https://platform.deepseek.com', localStorage: [{ name: 'userToken', value: '"platform-token"' }] },
        { origin: 'https://chat.deepseek.com', localStorage: [{ name: 'userToken', value: '"chat-token"' }] },
      ],
    });

    const state = readStorageState(file);

    expect(state.token).toBe('chat-token');
    expect(state.cookieHeader).toBe('parent=p; host=h');
  });

  it('returns no token when the state has none', () => {
    const file = writeState({ cookies: [], origins: [] });
    expect(readStorageState(file).token).toBeUndefined();
    expect(readStorageState(file).cookieHeader).toBeUndefined();
  });

  it('drops cookies whose path never reaches the delete endpoint', () => {
    const file = writeState({
      cookies: [
        { name: 'root', value: 'r', domain: '.deepseek.com', path: '/' },
        { name: 'account', value: 'a', domain: '.deepseek.com', path: '/account' },
        { name: 'api', value: 'b', domain: '.deepseek.com', path: '/api' },
        { name: 'chat_page', value: 'c', domain: 'chat.deepseek.com', path: '/a/chat' },
      ],
    });

    expect(readStorageState(file).cookieHeader).toBe('root=r; api=b');
  });

  it('drops expired cookies but keeps session cookies', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const file = writeState({
      cookies: [
        { name: 'dead', value: 'd', domain: '.deepseek.com', expires: nowSeconds - 60 },
        { name: 'live', value: 'l', domain: '.deepseek.com', expires: nowSeconds + 3600 },
        { name: 'session', value: 's', domain: '.deepseek.com', expires: -1 },
        { name: 'no_expiry', value: 'n', domain: '.deepseek.com' },
      ],
    });

    expect(readStorageState(file).cookieHeader).toBe('live=l; session=s; no_expiry=n');
  });
});
