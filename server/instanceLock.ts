import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError, atomicWrite, hasCode } from './filesystem.ts';

export type RuntimeMode = 'web' | 'dev' | 'desktop';

export type InstanceLockInfo = {
  token: string;
  pid: number;
  port: number;
  mode: RuntimeMode;
  appVersion: string;
  schemaVersion: number;
  startedAt: string;
};

export class InstanceLockError extends AppError {
  readonly holder: Partial<InstanceLockInfo> | null;

  constructor(message: string, holder: Partial<InstanceLockInfo> | null) {
    super(409, 'instance_already_running', message);
    this.holder = holder;
  }
}

export type InstanceLockHandle = {
  readonly lockPath: string;
  readonly recoveredStaleLock: boolean;
  readonly backupPath: string | null;
  readonly info: InstanceLockInfo;
  updatePort: (port: number) => Promise<void>;
  release: () => Promise<void>;
};

const MAX_BACKUPS = 15;

export function isProcessAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasCode(error, 'ESRCH');
  }
}

export async function createWorkspaceBackup(dataDirectory: string, reason: string): Promise<string | null> {
  const primary = join(dataDirectory, 'workspace.json');
  const bytes = await readFile(primary).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  });
  if (!bytes) return null;

  const backupsDir = join(dataDirectory, 'backups');
  await mkdir(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeReason = reason.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32) || 'backup';
  const target = join(backupsDir, `workspace-${stamp}-${safeReason}.json`);
  await atomicWrite(target, bytes, 0o600);

  // Prune oldest backups beyond MAX_BACKUPS
  const names = (await readdir(backupsDir).catch(() => []))
    .filter((name) => name.startsWith('workspace-') && name.endsWith('.json'))
    .sort();
  if (names.length > MAX_BACKUPS) {
    const stale = names.slice(0, names.length - MAX_BACKUPS);
    await Promise.all(stale.map((name) => rm(join(backupsDir, name), { force: true }).catch(() => undefined)));
  }
  return target;
}

async function readLockInfo(lockPath: string): Promise<Partial<InstanceLockInfo> | null> {
  const raw = await readFile(lockPath, 'utf8').catch(() => null);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Partial<InstanceLockInfo>) : null;
  } catch {
    return null;
  }
}

async function tryAtomicCreateLock(lockPath: string, payload: string): Promise<boolean> {
  const staging = join(lockPath + '.' + randomUUID() + '.tmp');
  const file = await open(staging, 'wx', 0o600);
  try {
    try {
      await file.writeFile(payload, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(staging, lockPath);
      return true;
    } catch (error) {
      if (hasCode(error, 'EEXIST')) return false;
      if (hasCode(error, 'EXDEV') || hasCode(error, 'ENOTSUP') || hasCode(error, 'EOPNOTSUPP')) {
        const direct = await open(lockPath, 'wx', 0o600).catch((openErr: unknown) => {
          if (hasCode(openErr, 'EEXIST')) return null;
          throw openErr;
        });
        if (!direct) return false;
        try {
          await direct.writeFile(payload, 'utf8');
          await direct.sync();
        } finally {
          await direct.close();
        }
        return true;
      }
      throw error;
    }
  } finally {
    await rm(staging, { force: true }).catch(() => undefined);
  }
}

export async function acquireInstanceLock(
  dataDirectory: string,
  meta: { mode: RuntimeMode; port: number; appVersion: string; schemaVersion: number },
): Promise<InstanceLockHandle> {
  await mkdir(dataDirectory, { recursive: true });
  const lockPath = join(dataDirectory, 'server.lock');
  const info: InstanceLockInfo = {
    token: randomUUID(),
    pid: process.pid,
    port: meta.port,
    mode: meta.mode,
    appVersion: meta.appVersion,
    schemaVersion: meta.schemaVersion,
    startedAt: new Date().toISOString(),
  };

  let recoveredStaleLock = false;
  let backupPath: string | null = null;
  let acquired = await tryAtomicCreateLock(lockPath, JSON.stringify(info, null, 2) + '\n');

  if (!acquired) {
    const existing = await readLockInfo(lockPath);
    if (existing && isProcessAlive(existing.pid)) {
      const portHint = typeof existing.port === 'number' && existing.port > 0 ? `（端口 ${existing.port}）` : '';
      const modeHint = existing.mode ? `[${existing.mode}]` : '';
      throw new InstanceLockError(
        `同一数据目录已有 Q 后端实例正在运行${modeHint} PID=${existing.pid}${portHint}。为防止并发写入覆盖数据，请先关闭已有实例再启动。`,
        existing,
      );
    }
    // Check if the lock file is freshly written (e.g. corrupt/empty within 3s grace)
    const lockStat = await stat(lockPath).catch(() => null);
    if (!existing && lockStat && Date.now() - lockStat.mtimeMs < 3_000) {
      throw new InstanceLockError('另一实例正在启动并锁定数据目录，请稍后重试。', null);
    }
    // Stale lock from an abnormal crash: take a safety backup before taking over
    recoveredStaleLock = true;
    backupPath = await createWorkspaceBackup(dataDirectory, 'stale-recovery');
    await rm(lockPath, { force: true }).catch(() => undefined);
    acquired = await tryAtomicCreateLock(lockPath, JSON.stringify(info, null, 2) + '\n');
    if (!acquired) {
      const winner = await readLockInfo(lockPath);
      throw new InstanceLockError('数据目录已被另一个新启动的实例锁定。', winner);
    }
  }

  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    const current = await readLockInfo(lockPath);
    if (current?.token && current.token !== info.token) return;
    await rm(lockPath, { force: true }).catch(() => undefined);
  };

  const updatePort = async (port: number) => {
    if (released) return;
    info.port = port;
    const current = await readLockInfo(lockPath);
    if (current?.token && current.token !== info.token) return;
    await atomicWrite(lockPath, JSON.stringify(info, null, 2) + '\n', 0o600);
  };

  return { lockPath, recoveredStaleLock, backupPath, info, updatePort, release };
}
