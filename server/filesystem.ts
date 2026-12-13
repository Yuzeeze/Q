import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export class AppError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export async function atomicWrite(target: string, data: string | Uint8Array, mode = 0o600, beforeReplace?: () => Promise<void>) {
  const temporary = join(dirname(target), '.mlw-' + randomUUID() + '.tmp');
  const file = await open(temporary, 'wx', mode);
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    if (beforeReplace) await beforeReplace();
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

const inProcessQueues = new Map<string, Promise<unknown>>();

async function acquireLockFile(lock: string) {
  await mkdir(dirname(lock), { recursive: true });
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      return await open(lock, 'wx', 0o600);
    } catch (error: unknown) {
      if (!hasCode(error, 'EEXIST')) throw error;
      if (attempt === 11) throw new AppError(409, 'store_busy', '数据正在写入，请稍后重试。');
      await delay(25);
    }
  }
  throw new AppError(409, 'store_busy', '数据正在写入，请稍后重试。');
}

export async function withWriteLock<T>(lock: string, action: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? resolve(lock).toLocaleLowerCase('en-US') : resolve(lock);
  const previous = inProcessQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const tail = previous.catch(() => {}).then(() => gate);
  inProcessQueues.set(key, tail);

  await previous.catch(() => {});
  try {
    const file = await acquireLockFile(lock);
    try {
      return await action();
    } finally {
      await file.close();
      await rm(lock, { force: true });
    }
  } finally {
    release();
    if (inProcessQueues.get(key) === tail) inProcessQueues.delete(key);
  }
}
