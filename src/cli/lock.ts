import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

/**
 * One writer per output directory.
 *
 * `progress.json` is written with a pid-suffixed temp file + rename, which is atomic for a
 * single process but not across processes: two runs would each hold their own in-memory
 * ledger and the later rename would erase the other's "deleted" verdicts, so `--resume`
 * would delete again. An exclusive lock file keeps that from happening at all.
 */
export interface LockInfo {
  pid: number;
  host: string;
  startedAt: string;
}

export interface LockHandle {
  path: string;
  info: LockInfo;
  release(): void;
}

export interface LockOptions {
  /** Age after which a lock from an unknown/dead host is considered abandoned. */
  staleMs?: number;
  now?: () => number;
  host?: string;
  isAlive?: (pid: number) => boolean;
}

const DEFAULT_STALE_MS = 30 * 60_000;

export function lockPathFor(dir: string): string {
  return join(dir, '.dsx.lock');
}

function defaultIsAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the pid exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLockInfo(path: string): LockInfo | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockInfo>;
    if (typeof parsed.pid !== 'number' || !Number.isFinite(parsed.pid)) return undefined;
    return {
      pid: parsed.pid,
      host: typeof parsed.host === 'string' ? parsed.host : '',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
    };
  } catch {
    return undefined;
  }
}

function ageMs(path: string, nowMs: number): number {
  try {
    return nowMs - statSync(path).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function describe(info: LockInfo | undefined, path: string): string {
  if (!info) return `锁文件无法解析（${path}）`;
  return `pid ${info.pid}@${info.host || '未知主机'}，开始于 ${info.startedAt || '未知时间'}`;
}

function isStale(path: string, info: LockInfo | undefined, options: LockOptions, nowMs: number): boolean {
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const age = ageMs(path, nowMs);

  // Unreadable or foreign-host locks can only be judged by age: never steal a fresh one.
  if (!info) return age > staleMs;
  if (info.host !== (options.host ?? hostname())) return age > staleMs;

  const isAlive = options.isAlive ?? defaultIsAlive;
  return !isAlive(info.pid);
}

function tryCreate(path: string, info: LockInfo): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeSync(fd, `${JSON.stringify(info)}\n`);
  } finally {
    closeSync(fd);
  }
  return true;
}

function releaseLock(path: string, info: LockInfo): void {
  const current = readLockInfo(path);
  // Only drop a lock we still own: after a stale takeover the file belongs to someone else.
  if (!current || current.pid !== info.pid || current.host !== info.host) return;
  try {
    unlinkSync(path);
  } catch { /* best effort: a leftover lock is cleaned up by the staleness rule */ }
}

export function acquireDirLock(dir: string, options: LockOptions = {}): LockHandle {
  mkdirSync(dir, { recursive: true });

  const path = lockPathFor(dir);
  const nowMs = (options.now ?? Date.now)();
  const info: LockInfo = {
    pid: process.pid,
    host: options.host ?? hostname(),
    startedAt: new Date(nowMs).toISOString(),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (tryCreate(path, info)) return { path, info, release: () => releaseLock(path, info) };

    const existing = readLockInfo(path);
    if (!isStale(path, existing, options, nowMs)) {
      throw new Error(
        `输出目录已被另一个 dsx 进程占用（${describe(existing, path)}）。` +
          `等它结束后重试；确认没有进程在跑时可以手动删除 ${path}。`,
      );
    }

    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  throw new Error(`无法获取输出目录锁：${path}（可能刚被另一个进程抢占，请重试）`);
}
