import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { AppError, atomicWrite, hasCode } from './filesystem.ts';

const execFileAsync = promisify(execFile);

export type RuntimeMode = 'web' | 'dev' | 'desktop';

export type DataDirectoryLockInfo = {
  token: string;
  pid: number;
  port: number;
  mode: RuntimeMode;
  appVersion: string;
  schemaVersion: number;
  startedAt: string;
  processName?: string;
  processStartedAtMs?: number;
};

export type ProcessIdentity = {
  name: string;
  startedAtMs?: number;
};

/**
 * Returns ProcessIdentity if PID exists, null if PID does not exist,
 * or undefined if OS inspection could not be performed (triggers fail-safe).
 */
export type InspectProcessFn = (pid: number) => Promise<ProcessIdentity | null | undefined>;

export class DataDirectoryLockError extends AppError {
  readonly holder: Partial<DataDirectoryLockInfo> | null;

  constructor(message: string, holder: Partial<DataDirectoryLockInfo> | null) {
    super(409, 'instance_already_running', message);
    this.holder = holder;
  }
}

export type DataDirectoryLockHandle = {
  readonly lockPath: string;
  readonly recoveredStaleLock: boolean;
  readonly staleRecoveryReason: string | null;
  readonly backupPath: string | null;
  readonly info: DataDirectoryLockInfo;
  updatePort: (port: number) => Promise<void>;
  release: () => Promise<void>;
};

export type AcquireDataDirectoryLockOptions = {
  mode: RuntimeMode;
  port: number;
  appVersion: string;
  schemaVersion: number;
  /** Optional port to probe for a pre-Stage-1 legacy web server lacking server.lock support. */
  legacyProbePort?: number;
  /** Injectable OS process inspector for deterministic PID-reuse testing. */
  inspectProcess?: InspectProcessFn;
};

const MAX_BACKUPS = 15;
const PID_REUSE_GRACE_MS = 15_000;
const CORRUPT_LOCK_GRACE_MS = 3_000;
const RECOVER_GATE_STALE_MS = 10_000;

export function normalizeProcessName(name: string | undefined): string {
  if (!name) return '';
  return basename(name.trim()).toLowerCase().replace(/\.exe$/u, '');
}

export function isProcessAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasCode(error, 'ESRCH');
  }
}

export async function inspectOsProcess(pid: number): Promise<ProcessIdentity | null | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const systemRoot = process.env.SystemRoot || 'C:\\Windows';
      const psExe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const cmd = `try { $p = Get-Process -Id ${pid} -ErrorAction Stop; $st = $null; try { $st = [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } catch {}; [PSCustomObject]@{ name = $p.ProcessName; startMs = $st } | ConvertTo-Json -Compress } catch { 'null' }`;
      const { stdout } = await execFileAsync(
        psExe,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', cmd],
        { windowsHide: true, timeout: 4_000 },
      );
      const trimmed = stdout.trim();
      if (!trimmed || trimmed === 'null') return null;
      const parsed = JSON.parse(trimmed) as { name?: unknown; startMs?: unknown };
      if (typeof parsed.name !== 'string' || !parsed.name) return undefined;
      return {
        name: normalizeProcessName(parsed.name),
        ...(typeof parsed.startMs === 'number' && Number.isFinite(parsed.startMs) ? { startedAtMs: parsed.startMs } : {}),
      };
    }

    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'comm=,lstart='], { timeout: 3_000 });
    const line = stdout.trim();
    if (!line) return null;
    const match = line.match(/^(\S+)\s+(.+)$/u);
    if (!match) return { name: normalizeProcessName(line) };
    const startedAtMs = Date.parse(match[2]);
    return {
      name: normalizeProcessName(match[1]),
      ...(Number.isFinite(startedAtMs) ? { startedAtMs } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function checkLockHolderAlive(
  existing: Partial<DataDirectoryLockInfo>,
  inspectProcess: InspectProcessFn = inspectOsProcess,
): Promise<{ alive: boolean; reason: string }> {
  if (!isProcessAlive(existing.pid)) {
    return { alive: false, reason: 'pid_not_found' };
  }
  const pid = existing.pid as number;
  if (pid === process.pid) {
    return { alive: true, reason: 'same_process' };
  }

  const identity = await inspectProcess(pid);
  if (identity === null) {
    return { alive: false, reason: 'pid_exited' };
  }
  if (identity === undefined) {
    // Fail-safe conservatively when OS process metadata cannot be inspected
    return { alive: true, reason: 'inspect_unavailable_fail_safe' };
  }

  const expectedName = normalizeProcessName(existing.processName);
  const actualName = normalizeProcessName(identity.name);
  if (expectedName && actualName && expectedName !== actualName) {
    return { alive: false, reason: `pid_reused_process_mismatch:${expectedName}->${actualName}` };
  }

  const lockStartedMs = typeof existing.startedAt === 'string' ? Date.parse(existing.startedAt) : NaN;
  if (
    typeof identity.startedAtMs === 'number'
    && Number.isFinite(identity.startedAtMs)
    && Number.isFinite(lockStartedMs)
    && identity.startedAtMs > lockStartedMs + PID_REUSE_GRACE_MS
  ) {
    return { alive: false, reason: 'pid_reused_newer_start_time' };
  }

  return { alive: true, reason: 'verified_live' };
}

async function isLoopbackPortOccupied(port: number): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    const server = createNetServer();
    server.once('error', (err: NodeJS.ErrnoException) => {
      resolveProbe(err.code === 'EADDRINUSE' || err.code === 'EACCES');
    });
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolveProbe(false));
    });
  });
}

async function readWorkspaceRevision(dataDirectory: string): Promise<string | null> {
  const raw = await readFile(join(dataDirectory, 'workspace.json'), 'utf8').catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { revision?: unknown };
    return typeof parsed?.revision === 'string' ? parsed.revision : null;
  } catch {
    return null;
  }
}

/**
 * Detects an already-running pre-Stage-1 legacy Q web server (which does not recognize server.lock)
 * serving the exact same dataDirectory on `port`.
 * Uses an instant (<1ms) bind probe so free ports incur near-zero startup latency on Windows.
 */
export async function probeLegacyWebInstance(
  port: number,
  dataDirectory: string,
): Promise<{ detected: boolean; port: number; revision?: string }> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { detected: false, port };
  const occupied = await isLoopbackPortOccupied(port);
  if (!occupied) return { detected: false, port };

  const origin = `http://127.0.0.1:${port}`;
  try {
    const wsRes = await fetch(`${origin}/api/workspace`, {
      signal: AbortSignal.timeout(450),
    });
    if (!wsRes.ok) return { detected: false, port };
    const wsBody = (await wsRes.json()) as { revision?: unknown; workspace?: unknown };
    if (typeof wsBody?.revision !== 'string' || !wsBody.workspace || typeof wsBody.workspace !== 'object') {
      return { detected: false, port };
    }

    // Confirm it lacks Stage 1's /api/runtime/health endpoint (legacy web backend fingerprint)
    const healthRes = await fetch(`${origin}/api/runtime/health`, {
      signal: AbortSignal.timeout(300),
    }).catch(() => null);
    if (healthRes?.ok) {
      // Newer instance: governed by server.lock rather than legacy probe
      return { detected: false, port };
    }

    // Verify it is actually backed by the SAME dataDirectory via workspace.json revision UUID match
    const localRevision = await readWorkspaceRevision(dataDirectory);
    if (localRevision && localRevision === wsBody.revision) {
      return { detected: true, port, revision: wsBody.revision };
    }
    return { detected: false, port };
  } catch {
    return { detected: false, port };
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

async function readLockInfo(lockPath: string): Promise<Partial<DataDirectoryLockInfo> | null> {
  const raw = await readFile(lockPath, 'utf8').catch(() => null);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Partial<DataDirectoryLockInfo>) : null;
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

async function withRecoveryGate<T>(dataDirectory: string, fn: () => Promise<T>): Promise<T> {
  const gatePath = join(dataDirectory, 'server.lock.recover');
  const deadline = Date.now() + 2_500;
  let handle: Awaited<ReturnType<typeof open>> | null = null;

  while (!handle) {
    try {
      handle = await open(gatePath, 'wx', 0o600);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      const gateStat = await stat(gatePath).catch(() => null);
      if (gateStat && Date.now() - gateStat.mtimeMs > RECOVER_GATE_STALE_MS) {
        await rm(gatePath, { force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new DataDirectoryLockError('另一实例正在恢复数据目录锁，请稍后重试。', null);
      }
      await delay(20 + Math.floor(Math.random() * 35));
    }
  }

  try {
    await handle.close();
    return await fn();
  } finally {
    await rm(gatePath, { force: true }).catch(() => undefined);
  }
}

function buildAlreadyRunningError(existing: Partial<DataDirectoryLockInfo>): DataDirectoryLockError {
  const portHint = typeof existing.port === 'number' && existing.port > 0 ? `（端口 ${existing.port}）` : '';
  const modeHint = existing.mode ? `[${existing.mode}]` : '';
  return new DataDirectoryLockError(
    `同一数据目录已有 Q 后端实例正在运行${modeHint} PID=${existing.pid}${portHint}。为防止并发写入覆盖数据，请先关闭已有实例再启动。`,
    existing,
  );
}

export async function acquireDataDirectoryLock(
  dataDirectory: string,
  meta: AcquireDataDirectoryLockOptions,
): Promise<DataDirectoryLockHandle> {
  await mkdir(dataDirectory, { recursive: true });

  // Detect pre-Stage-1 legacy web server lacking server.lock support on the same dataDirectory
  if (typeof meta.legacyProbePort === 'number' && meta.legacyProbePort > 0) {
    const legacy = await probeLegacyWebInstance(meta.legacyProbePort, dataDirectory);
    if (legacy.detected) {
      throw new DataDirectoryLockError(
        `检测到旧版网页端 Q 后端正在端口 ${legacy.port} 运行并使用同一数据目录（旧版不识别 server.lock）。为防止并发写入损坏数据，请先关闭旧版网页端再启动。`,
        { mode: 'web', port: legacy.port, pid: 0 },
      );
    }
  }

  const lockPath = join(dataDirectory, 'server.lock');
  const inspectProcess = meta.inspectProcess ?? inspectOsProcess;
  const info: DataDirectoryLockInfo = {
    token: randomUUID(),
    pid: process.pid,
    port: meta.port,
    mode: meta.mode,
    appVersion: meta.appVersion,
    schemaVersion: meta.schemaVersion,
    startedAt: new Date().toISOString(),
    processName: normalizeProcessName(process.execPath),
    processStartedAtMs: Math.round(Date.now() - process.uptime() * 1000),
  };
  const serialized = JSON.stringify(info, null, 2) + '\n';

  let recoveredStaleLock = false;
  let staleRecoveryReason: string | null = null;
  let backupPath: string | null = null;
  let acquired = await tryAtomicCreateLock(lockPath, serialized);

  if (!acquired) {
    // Fast-path check before taking the recovery gate
    const firstRead = await readLockInfo(lockPath);
    if (firstRead) {
      const check = await checkLockHolderAlive(firstRead, inspectProcess);
      if (check.alive) {
        throw buildAlreadyRunningError(firstRead);
      }
    }

    // Serialize stale-lock verification & takeover via exclusive server.lock.recover gate
    // so concurrent racers can NEVER unlink a newly elected winner's server.lock.
    await withRecoveryGate(dataDirectory, async () => {
      // Try atomic acquire first in case the previous holder released while we waited
      if (await tryAtomicCreateLock(lockPath, serialized)) {
        acquired = true;
        return;
      }

      const existing = await readLockInfo(lockPath);
      if (existing) {
        const check = await checkLockHolderAlive(existing, inspectProcess);
        if (check.alive) {
          throw buildAlreadyRunningError(existing);
        }
        staleRecoveryReason = check.reason;
      } else {
        const lockStat = await stat(lockPath).catch(() => null);
        if (lockStat && Date.now() - lockStat.mtimeMs < CORRUPT_LOCK_GRACE_MS) {
          throw new DataDirectoryLockError('另一实例正在启动并锁定数据目录，请稍后重试。', null);
        }
        staleRecoveryReason = 'corrupt_or_empty_lock';
      }

      recoveredStaleLock = true;
      backupPath = await createWorkspaceBackup(dataDirectory, 'stale-recovery');
      await rm(lockPath, { force: true }).catch(() => undefined);
      acquired = await tryAtomicCreateLock(lockPath, serialized);
      if (!acquired) {
        const winner = await readLockInfo(lockPath);
        throw new DataDirectoryLockError('数据目录已被另一个新启动的实例锁定。', winner);
      }
    });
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

  return { lockPath, recoveredStaleLock, staleRecoveryReason, backupPath, info, updatePort, release };
}
