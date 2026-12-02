import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { decryptSnapshotFile, resolveDecryptOutput } from '../src/cli/decrypt';
import { encryptSnapshot } from '../src/cli/snapshot-crypto';
import type { Snapshot } from '../src/core/snapshot';

const PASSWORD = 'correct horse battery staple';

const SNAPSHOT: Snapshot = {
  schema: 'dsx.snapshot.v1',
  id: '7d76209a-4092-47be-bfb0-cae33b520507',
  title: '私有标题',
  pinned: false,
  updatedAt: 1_767_225_600,
  capturedAt: '2026-01-01T00:00:00.000Z',
  messageCount: 1,
  messages: [{ messageId: 1, role: 'user', insertedAt: 1_767_225_600, type: 'REQUEST', content: '你好' }],
};

const DIRS: string[] = [];

function encryptedFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsx-decrypt-'));
  DIRS.push(dir);
  const file = join(dir, '20260101_7d76209a.enc.json');
  writeFileSync(file, JSON.stringify(encryptSnapshot(SNAPSHOT, PASSWORD), null, 2), 'utf8');
  return file;
}

afterEach(() => {
  while (DIRS.length > 0) {
    const dir = DIRS.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveDecryptOutput', () => {
  it('drops the .enc suffix and never overwrites the input path', () => {
    expect(resolveDecryptOutput('/a/b.enc.json')).toBe('/a/b.json');
    expect(resolveDecryptOutput('/a/b.json')).toBe('/a/b.json.decrypted.json');
    expect(resolveDecryptOutput('/a/b.enc.json', '/c/d.json')).toBe('/c/d.json');
  });

  it('handles the .ENC.JSON casing Playwright-sized exports sometimes carry', () => {
    expect(resolveDecryptOutput('/a/b.ENC.JSON')).toBe('/a/b.json');
  });
});

describe('decryptSnapshotFile', () => {
  it('writes a readable snapshot next to the encrypted file', () => {
    const input = encryptedFile();

    const outcome = decryptSnapshotFile({ input, password: PASSWORD });

    expect(outcome).toMatchObject({ id: SNAPSHOT.id, messageCount: 1, title: SNAPSHOT.title });
    expect(existsSync(outcome.output)).toBe(true);
    const restored = JSON.parse(readFileSync(outcome.output, 'utf8')) as Snapshot;
    expect(restored).toEqual(SNAPSHOT);
  });

  it('fails closed on a wrong password', () => {
    const input = encryptedFile();

    expect(() => decryptSnapshotFile({ input, password: 'wrong' })).toThrow(/解密失败/);
    expect(existsSync(resolveDecryptOutput(input))).toBe(false);
  });

  it('refuses to clobber an existing output without --force', () => {
    const input = encryptedFile();
    const output = resolveDecryptOutput(input);
    writeFileSync(output, '{}', 'utf8');

    expect(() => decryptSnapshotFile({ input, password: PASSWORD })).toThrow(/已存在/);
    expect(readFileSync(output, 'utf8')).toBe('{}');

    expect(decryptSnapshotFile({ input, password: PASSWORD, force: true }).output).toBe(output);
  });

  it('rejects a file that is not an encrypted snapshot', () => {
    const input = encryptedFile();
    writeFileSync(input, JSON.stringify({ schema: 'dsx.snapshot.v1' }), 'utf8');

    expect(() => decryptSnapshotFile({ input, password: PASSWORD })).toThrow(/加密快照无效/);
  });
});
