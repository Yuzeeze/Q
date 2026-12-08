import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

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

const TRANSIENT_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

// Windows 上进程退出、杀毒或索引服务会短暂持有文件句柄，瞬时占用错误重试即可恢复。
async function retryTransient<T>(action: () => Promise<T>, beforeAttempt?: () => Promise<void>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    if (beforeAttempt) await beforeAttempt();
    try {
      return await action();
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? (error as NodeJS.ErrnoException).code : undefined;
      if (attempt >= 6 || !code || !TRANSIENT_CODES.has(code)) throw error;
      await setTimeout(50 * (attempt + 1));
    }
  }
}

export async function atomicWrite(target: string, data: string | Uint8Array, mode = 0o600, beforeReplace?: () => Promise<void>) {
  const temporary = join(dirname(target), '.mlw-' + randomUUID() + '.tmp');
  const file = await retryTransient(() => open(temporary, 'wx', mode));
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await retryTransient(() => rename(temporary, target), beforeReplace);
  } finally {
    await rm(temporary, { force: true });
  }
}

const LOCK_GRACE_MS = 5_000;

async function lockIsStale(lock: string): Promise<boolean> {
  const contents = await readFile(lock, 'utf8').catch(() => null);
  if (contents === null) return false;
  try {
    const holder = JSON.parse(contents) as { pid?: unknown } | null;
    if (typeof holder?.pid === 'number' && Number.isInteger(holder.pid) && holder.pid > 0 && holder.pid <= 0x7fffffff) {
      try {
        process.kill(holder.pid, 0);
        return false;
      } catch (error) {
        return hasCode(error, 'ESRCH');
      }
    }
  } catch {
    // 旧版本或写入中途的锁没有持有者信息，按文件修改时间判断。
  }
  const info = await stat(lock).catch(() => null);
  return info !== null && Date.now() - info.mtimeMs > LOCK_GRACE_MS;
}

async function acquireLockFile(target: string, token: string): Promise<boolean> {
  const payload = JSON.stringify({ pid: process.pid, token, at: Date.now() });
  const staging = join(dirname(target), '.mlw-lock-' + randomUUID() + '.tmp');
  const file = await retryTransient(() => open(staging, 'wx', 0o600));
  try {
    try {
      await file.writeFile(payload);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      // link 是原子的，且目标文件一出现就带有完整持有者信息，避免 0 字节窗口与跨进程误删。
      await retryTransient(() => link(staging, target));
      return true;
    } catch (error) {
      if (hasCode(error, 'EEXIST')) return false;
      if (hasCode(error, 'EXDEV') || hasCode(error, 'ENOTSUP') || hasCode(error, 'EOPNOTSUPP')) {
        const direct = await retryTransient(() => open(target, 'wx', 0o600)).catch((openError: unknown) => {
          if (hasCode(openError, 'EEXIST')) return null;
          throw openError;
        });
        if (!direct) return false;
        try {
          await direct.writeFile(payload);
          await direct.sync();
        } finally {
          await direct.close();
        }
        return true;
      }
      throw error;
    }
  } finally {
    await rm(staging, { force: true });
  }
}

async function releaseLockFile(target: string, token: string): Promise<void> {
  const contents = await readFile(target, 'utf8').catch(() => null);
  if (contents === null) return;
  try {
    const holder = JSON.parse(contents) as { token?: unknown } | null;
    if (holder?.token !== token) return;
  } catch {
    return;
  }
  await retryTransient(() => rm(target, { force: true })).catch(() => undefined);
}

export async function withWriteLock<T>(lock: string, action: () => Promise<T>): Promise<T> {
  await mkdir(dirname(lock), { recursive: true });
  const token = randomUUID();
  let acquired = await acquireLockFile(lock, token);

  if (!acquired) {
    if (!(await lockIsStale(lock))) {
      throw new AppError(409, 'store_busy', '数据正在写入，请稍后重试。');
    }
    // 使用独立的恢复互斥锁串行化失效锁回收，防止多进程同时判旧后误删对方刚建好的活锁。
    const recover = lock + '.recover';
    const recoverToken = randomUUID();
    let recovering = await acquireLockFile(recover, recoverToken);
    if (!recovering && await lockIsStale(recover)) {
      const aside = join(dirname(lock), '.mlw-stale-recover-' + randomUUID() + '.lock');
      if (await rename(recover, aside).then(() => true, () => false)) {
        await rm(aside, { force: true });
      }
      recovering = await acquireLockFile(recover, recoverToken);
    }
    if (!recovering) {
      throw new AppError(409, 'store_busy', '数据正在写入，请稍后重试。');
    }
    try {
      // 在恢复互斥锁内再次确认旧锁确实已失效，并先抢占新锁后再释放恢复锁。
      if (await lockIsStale(lock)) {
        await retryTransient(() => rm(lock, { force: true }));
      }
      acquired = await acquireLockFile(lock, token);
    } finally {
      await releaseLockFile(recover, recoverToken);
    }
  }

  if (!acquired) {
    throw new AppError(409, 'store_busy', '数据正在写入，请稍后重试。');
  }

  try {
    return await action();
  } finally {
    await releaseLockFile(lock, token);
  }
}
