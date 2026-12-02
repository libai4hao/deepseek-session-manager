import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { decryptSnapshot, validateEncryptedSnapshot } from './snapshot-crypto';

/**
 * Encrypted backups must be readable without writing a program: `dsx snapshot decrypt`
 * is the only sanctioned way back from `*.enc.json`.
 */
export interface DecryptOptions {
  input: string;
  output?: string;
  force?: boolean;
  password: string;
}

export interface DecryptOutcome {
  output: string;
  id: string;
  messageCount: number;
  title: string;
}

export function resolveDecryptOutput(input: string, output?: string): string {
  if (output) return output;
  const derived = input.replace(/\.enc\.json$/i, '.json');
  return derived === input ? `${input}.decrypted.json` : derived;
}

export function decryptSnapshotFile(options: DecryptOptions): DecryptOutcome {
  const password = options.password;
  if (!password) throw new Error('解密需要口令：请设置环境变量 DSX_SNAPSHOT_PASSWORD 后重试。');
  if (!existsSync(options.input)) throw new Error(`找不到加密快照：${options.input}`);

  const output = resolveDecryptOutput(options.input, options.output);
  if (output === options.input) throw new Error('输出文件不能与输入文件相同');
  if (existsSync(output) && !options.force) {
    throw new Error(`输出文件已存在：${output}（确认覆盖请加 --force）`);
  }

  let envelope;
  try {
    envelope = validateEncryptedSnapshot(JSON.parse(readFileSync(options.input, 'utf8')));
  } catch (error) {
    throw new Error(`加密快照无效：${error instanceof Error ? error.message : String(error)}`);
  }

  let snapshot;
  try {
    snapshot = decryptSnapshot(envelope, password);
  } catch {
    // Wrong password and tampered ciphertext are indistinguishable by design (GCM tag).
    throw new Error('解密失败：口令错误，或文件内容被改动');
  }

  writeFileSync(output, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  return { output, id: snapshot.id, messageCount: snapshot.messageCount, title: snapshot.title };
}
