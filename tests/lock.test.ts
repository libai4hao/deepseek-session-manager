import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { acquireDirLock, lockPathFor } from '../src/cli/lock';

const DIRS: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsx-lock-'));
  DIRS.push(dir);
  return dir;
}

afterEach(() => {
  while (DIRS.length > 0) {
    const dir = DIRS.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('output directory lock', () => {
  it('writes the owner pid and removes the file on release', () => {
    const dir = tempDir();
    const lock = acquireDirLock(dir, { host: 'test-host' });

    expect(existsSync(lockPathFor(dir))).toBe(true);
    expect(JSON.parse(readFileSync(lockPathFor(dir), 'utf8'))).toMatchObject({
      pid: process.pid,
      host: 'test-host',
    });

    lock.release();
    expect(existsSync(lockPathFor(dir))).toBe(false);
  });

  it('refuses a second run while the first process is alive', () => {
    const dir = tempDir();
    const first = acquireDirLock(dir, { host: 'test-host', isAlive: () => true });

    expect(() => acquireDirLock(dir, { host: 'test-host', isAlive: () => true })).toThrow(/已被另一个 dsx 进程占用/);

    first.release();
  });

  it('takes over a lock left behind by a dead process on this host', () => {
    const dir = tempDir();
    writeFileSync(lockPathFor(dir), JSON.stringify({ pid: 999_999, host: 'test-host', startedAt: '2026-01-01T00:00:00.000Z' }));

    const lock = acquireDirLock(dir, { host: 'test-host', isAlive: () => false });

    expect(JSON.parse(readFileSync(lockPathFor(dir), 'utf8')).pid).toBe(process.pid);
    lock.release();
  });

  it('does not steal a fresh lock owned by another host', () => {
    const dir = tempDir();
    writeFileSync(lockPathFor(dir), JSON.stringify({ pid: 42, host: 'other-host', startedAt: '2026-01-01T00:00:00.000Z' }));

    expect(() => acquireDirLock(dir, { host: 'test-host' })).toThrow(/占用/);
  });

  it('takes over a foreign lock once it is older than the stale window', () => {
    const dir = tempDir();
    writeFileSync(lockPathFor(dir), JSON.stringify({ pid: 42, host: 'other-host', startedAt: '2026-01-01T00:00:00.000Z' }));

    const lock = acquireDirLock(dir, {
      host: 'test-host',
      staleMs: 30 * 60_000,
      now: () => Date.now() + 31 * 60_000,
    });

    expect(JSON.parse(readFileSync(lockPathFor(dir), 'utf8'))).toMatchObject({ pid: process.pid, host: 'test-host' });
    lock.release();
  });

  it('leaves an unreadable but fresh lock alone', () => {
    const dir = tempDir();
    writeFileSync(lockPathFor(dir), 'not json');

    expect(() => acquireDirLock(dir, { host: 'test-host' })).toThrow(/无法解析/);
  });

  it('does not delete a lock that was taken over by someone else', () => {
    const dir = tempDir();
    const lock = acquireDirLock(dir, { host: 'test-host' });
    writeFileSync(lockPathFor(dir), JSON.stringify({ pid: process.pid + 1, host: 'test-host', startedAt: 'x' }));

    lock.release();

    expect(existsSync(lockPathFor(dir))).toBe(true);
  });
});
