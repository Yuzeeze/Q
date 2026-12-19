import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  acquireDataDirectoryLock,
  DataDirectoryLockError,
  isProcessAlive,
  probeLegacyWebInstance,
} from '../server/dataDirectoryLock.ts';
import { createStore } from '../server/store.ts';

const lockModuleUrl = pathToFileURL(resolve('server', 'dataDirectoryLock.ts')).href;

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'mlw-lock-s11-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function spawnLockWorker(dataDir: string, mode: 'desktop' | 'web', holdMs: number) {
  const script = `
    import { acquireDataDirectoryLock, DataDirectoryLockError } from ${JSON.stringify(lockModuleUrl)};
    import { setTimeout as delay } from 'node:timers/promises';
    try {
      const lock = await acquireDataDirectoryLock(${JSON.stringify(dataDir)}, {
        mode: ${JSON.stringify(mode)},
        port: 55100 + Math.floor(Math.random() * 1000),
        appVersion: '0.1.0',
        schemaVersion: 1,
      });
      console.log('ACQUIRED:' + JSON.stringify({ pid: process.pid, token: lock.info.token, recovered: lock.recoveredStaleLock, reason: lock.staleRecoveryReason }));
      await delay(${holdMs});
      await lock.release();
      process.exit(0);
    } catch (err) {
      if (err instanceof DataDirectoryLockError) {
        console.log('REJECTED:' + JSON.stringify({ pid: process.pid, code: err.code, holderPid: err.holder?.pid ?? null }));
        process.exit(2);
      }
      console.error(err);
      process.exit(1);
    }
  `;
  return spawn(process.execPath, ['--input-type=module', '-e', script], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('new desktop and new web processes mutually exclude on the same data directory', { timeout: 20_000 }, async () => {
  await withTempDir(async (dir) => {
    await createStore(dir).load();

    // 1) Desktop holds lock -> Web process rejected with exit code 2
    const desktopHolder = spawnLockWorker(dir, 'desktop', 2500);
    let desktopOut = '';
    desktopHolder.stdout.on('data', (d) => { desktopOut += String(d); });
    const acquiredReady = new Promise<void>((resolveReady, rejectReady) => {
      desktopHolder.stdout.on('data', () => {
        if (desktopOut.includes('ACQUIRED:')) resolveReady();
      });
      desktopHolder.once('exit', (code) => rejectReady(new Error(`holder exited early: ${code}`)));
    });
    await acquiredReady;

    const webChallenger = spawnLockWorker(dir, 'web', 100);
    let webOut = '';
    webChallenger.stdout.on('data', (d) => { webOut += String(d); });
    const [webCode] = await once(webChallenger, 'exit');
    assert.equal(webCode, 2, `expected web challenger exit 2, got ${webCode}, out=${webOut}`);
    assert.match(webOut, /REJECTED:/u);

    desktopHolder.kill();
    await once(desktopHolder, 'exit');

    // Clean up any killed lock so reverse test starts fresh
    await rm(join(dir, 'server.lock'), { force: true });

    // 2) Web holds lock -> Desktop process rejected with exit code 2
    const webHolder = spawnLockWorker(dir, 'web', 2500);
    let webHolderOut = '';
    webHolder.stdout.on('data', (d) => { webHolderOut += String(d); });
    await new Promise<void>((resolveReady, rejectReady) => {
      webHolder.stdout.on('data', () => {
        if (webHolderOut.includes('ACQUIRED:')) resolveReady();
      });
      webHolder.once('exit', (code) => rejectReady(new Error(`web holder exited early: ${code}`)));
    });

    const desktopChallenger = spawnLockWorker(dir, 'desktop', 100);
    let desktopChallengerOut = '';
    desktopChallenger.stdout.on('data', (d) => { desktopChallengerOut += String(d); });
    const [desktopCode] = await once(desktopChallenger, 'exit');
    assert.equal(desktopCode, 2);
    assert.match(desktopChallengerOut, /REJECTED:/u);

    webHolder.kill();
    await once(webHolder, 'exit');
  });
});

test('force-killing a live lock holder leaves stale lock that next instance recovers safely with workspace backup', { timeout: 20_000 }, async () => {
  await withTempDir(async (dir) => {
    await createStore(dir).load();

    const victim = spawnLockWorker(dir, 'desktop', 30_000);
    let victimOut = '';
    victim.stdout.on('data', (d) => { victimOut += String(d); });
    await new Promise<void>((resolveReady, rejectReady) => {
      victim.stdout.on('data', () => {
        if (victimOut.includes('ACQUIRED:')) resolveReady();
      });
      victim.once('exit', (code) => rejectReady(new Error(`victim exited early: ${code}`)));
    });

    const victimPid = victim.pid!;
    assert.equal(isProcessAlive(victimPid), true);

    // Force-kill (abrupt crash simulation: release() never runs!)
    victim.kill('SIGKILL');
    await once(victim, 'exit');
    // Brief settle for OS process table cleanup
    for (let i = 0; i < 20 && isProcessAlive(victimPid); i++) {
      await delay(50);
    }
    assert.equal(isProcessAlive(victimPid), false);

    // Confirm orphaned server.lock still exists on disk
    const orphaned = JSON.parse(await readFile(join(dir, 'server.lock'), 'utf8')) as { pid: number };
    assert.equal(orphaned.pid, victimPid);

    // Next instance MUST recover cleanly and take a pre-recovery workspace backup
    const recovered = await acquireDataDirectoryLock(dir, {
      mode: 'desktop',
      port: 55199,
      appVersion: '0.1.0',
      schemaVersion: 1,
    });
    try {
      assert.equal(recovered.recoveredStaleLock, true);
      assert.equal(recovered.staleRecoveryReason, 'pid_not_found');
      assert.ok(recovered.backupPath);
      const backups = await readdir(join(dir, 'backups'));
      assert.ok(backups.some((name) => name.includes('stale-recovery') && name.endsWith('.json')));
    } finally {
      await recovered.release();
    }
  });
});

test('6 concurrent processes racing to recover a stale lock yield exactly 1 winner and 5 clean rejections', { timeout: 25_000 }, async () => {
  await withTempDir(async (dir) => {
    await createStore(dir).load();

    // Seed a stale lock pointing to a non-existent PID
    await writeFile(join(dir, 'server.lock'), JSON.stringify({
      token: 'stale-race-token',
      pid: 99999998,
      port: 5173,
      mode: 'desktop',
      appVersion: '0.1.0',
      schemaVersion: 1,
      startedAt: new Date(Date.now() - 120_000).toISOString(),
      processName: 'electron',
    }), 'utf8');

    const RACER_COUNT = 6;
    const children = Array.from({ length: RACER_COUNT }, (_, idx) =>
      spawnLockWorker(dir, idx % 2 === 0 ? 'desktop' : 'web', 6000),
    );
    const results = children.map((child) => {
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += String(d); });
      child.stderr.on('data', (d) => { stderr += String(d); });
      const decided = new Promise<{ kind: 'acquired' | 'rejected' | 'error'; stdout: string; stderr: string; code: number | null }>((resolveDecided) => {
        child.stdout.on('data', () => {
          if (stdout.includes('ACQUIRED:')) {
            resolveDecided({ kind: 'acquired', stdout, stderr, code: null });
          }
        });
        child.once('exit', (code) => {
          if (stdout.includes('REJECTED:')) {
            resolveDecided({ kind: 'rejected', stdout, stderr, code });
          } else if (stdout.includes('ACQUIRED:')) {
            resolveDecided({ kind: 'acquired', stdout, stderr, code });
          } else {
            resolveDecided({ kind: 'error', stdout, stderr, code });
          }
        });
      });
      return { child, decided };
    });

    try {
      const outcomes = await Promise.all(results.map((r) => r.decided));
      const winners = outcomes.filter((o) => o.kind === 'acquired');
      const rejected = outcomes.filter((o) => o.kind === 'rejected' && o.code === 2);
      const unexpected = outcomes.filter((o) => o.kind === 'error');

      assert.deepEqual(unexpected, [], `unexpected racer failures: ${JSON.stringify(unexpected)}`);
      assert.equal(winners.length, 1, `expected exactly 1 simultaneous winner, got ${winners.length}: ${JSON.stringify(outcomes)}`);
      assert.equal(rejected.length, RACER_COUNT - 1, `expected ${RACER_COUNT - 1} rejections`);

      // Verify server.lock on disk belongs to the single winner
      const winnerPayload = JSON.parse(winners[0].stdout.trim().split('ACQUIRED:')[1]) as { pid: number; token: string };
      const diskLock = JSON.parse(await readFile(join(dir, 'server.lock'), 'utf8')) as { pid: number; token: string };
      assert.equal(diskLock.pid, winnerPayload.pid);
      assert.equal(diskLock.token, winnerPayload.token);

      const backups = await readdir(join(dir, 'backups'));
      assert.ok(backups.some((name) => name.includes('stale-recovery')));
    } finally {
      await Promise.all(children.map((c) => {
        if (c.exitCode !== null || c.signalCode !== null) return Promise.resolve();
        const exited = once(c, 'exit').catch(() => undefined);
        c.kill();
        return exited;
      }));
    }
  });
});

test('PID reuse detection recovers lock when OS reassigns stale PID to a different executable or newer process, while failing safe if inspection fails', { timeout: 25_000 }, async () => {
  await withTempDir(async (dir) => {
    await createStore(dir).load();

    // 1) REAL OS process of a DIFFERENT executable (cmd/ping on Windows, sleep on POSIX)
    const decoy = process.platform === 'win32'
      ? spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'PING.EXE'), ['-n', '20', '127.0.0.1'], { windowsHide: true, stdio: 'ignore' })
      : spawn('sleep', ['20'], { stdio: 'ignore' });
    try {
      const decoyPid = decoy.pid!;
      assert.equal(isProcessAlive(decoyPid), true);

      // Write server.lock claiming that LIVE PID belongs to 'electron'
      await writeFile(join(dir, 'server.lock'), JSON.stringify({
        token: 'reused-pid-token-1',
        pid: decoyPid,
        port: 55111,
        mode: 'desktop',
        appVersion: '0.1.0',
        schemaVersion: 1,
        startedAt: new Date(Date.now() - 120_000).toISOString(),
        processName: 'electron',
      }), 'utf8');

      // Acquire using REAL OS inspection (no mock!) -> MUST detect PID reuse and recover!
      const recovered = await acquireDataDirectoryLock(dir, {
        mode: 'desktop',
        port: 55112,
        appVersion: '0.1.0',
        schemaVersion: 1,
      });
      assert.equal(recovered.recoveredStaleLock, true);
      assert.match(recovered.staleRecoveryReason ?? '', /^pid_reused_process_mismatch:/u);
      await recovered.release();
    } finally {
      decoy.kill();
      await once(decoy, 'exit').catch(() => undefined);
    }

    // 2) REAL OS process of SAME executable ('node') started AFTER the lock timestamp
    const newerNode = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { windowsHide: true, stdio: 'ignore' });
    try {
      const newerPid = newerNode.pid!;
      await delay(150);
      assert.equal(isProcessAlive(newerPid), true);

      // Lock claims it was written 10 minutes ago by 'node', but newerPid was just born now!
      await writeFile(join(dir, 'server.lock'), JSON.stringify({
        token: 'reused-pid-token-2',
        pid: newerPid,
        port: 55113,
        mode: 'web',
        appVersion: '0.1.0',
        schemaVersion: 1,
        startedAt: new Date(Date.now() - 600_000).toISOString(),
        processName: 'node',
      }), 'utf8');

      const recoveredNewer = await acquireDataDirectoryLock(dir, {
        mode: 'desktop',
        port: 55114,
        appVersion: '0.1.0',
        schemaVersion: 1,
      });
      assert.equal(recoveredNewer.recoveredStaleLock, true);
      assert.equal(recoveredNewer.staleRecoveryReason, 'pid_reused_newer_start_time');
      await recoveredNewer.release();

      // 3) Fail-safe test: when OS inspection is unavailable (returns undefined), NEVER break a live PID lock
      await writeFile(join(dir, 'server.lock'), JSON.stringify({
        token: 'failsafe-token',
        pid: newerPid,
        port: 55115,
        mode: 'web',
        appVersion: '0.1.0',
        schemaVersion: 1,
        startedAt: new Date(Date.now() - 600_000).toISOString(),
        processName: 'node',
      }), 'utf8');

      await assert.rejects(
        () => acquireDataDirectoryLock(dir, {
          mode: 'desktop',
          port: 55116,
          appVersion: '0.1.0',
          schemaVersion: 1,
          inspectProcess: async () => undefined,
        }),
        (err: unknown) => err instanceof DataDirectoryLockError && err.holder?.pid === newerPid,
      );
    } finally {
      newerNode.kill();
      await once(newerNode, 'exit').catch(() => undefined);
    }
  });
});

test('new desktop/web detects pre-Stage-1 legacy web server lacking server.lock on same data directory, without false positives', { timeout: 20_000 }, async () => {
  await withTempDir(async (dir) => {
    const store = createStore(dir);
    const snap = await store.load();

    // Simulate pre-Stage-1 legacy Q web server: serves GET /api/workspace (same data dir), NO server.lock, NO /api/runtime/health
    const legacyServer = createServer((req, res) => {
      if (req.url === '/api/workspace') {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify(snap));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ message: 'Not Found' }));
    });
    await new Promise<void>((r) => legacyServer.listen(0, '127.0.0.1', r));
    const legacyPort = (legacyServer.address() as { port: number }).port;

    try {
      // 1) Legacy probe detects same-data legacy Q backend
      const probe = await probeLegacyWebInstance(legacyPort, dir);
      assert.equal(probe.detected, true);
      assert.equal(probe.revision, snap.revision);

      // 2) acquireDataDirectoryLock MUST refuse startup when legacyProbePort points to legacy Q backend on same data dir
      await assert.rejects(
        () => acquireDataDirectoryLock(dir, {
          mode: 'desktop',
          port: 0,
          appVersion: '0.1.0',
          schemaVersion: 1,
          legacyProbePort: legacyPort,
        }),
        (err: unknown) => err instanceof DataDirectoryLockError && err.message.includes('旧版网页端'),
      );

      // 3) Different dataDirectory MUST NOT falsely trigger legacy conflict
      await withTempDir(async (otherDir) => {
        await createStore(otherDir).load();
        const otherLock = await acquireDataDirectoryLock(otherDir, {
          mode: 'desktop',
          port: 0,
          appVersion: '0.1.0',
          schemaVersion: 1,
          legacyProbePort: legacyPort,
        });
        await otherLock.release();
      });

      // 4) Unrelated non-Q server on probed port MUST NOT falsely block startup
      const unrelatedServer = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html', Connection: 'close' });
        res.end('<h1>Another Vite App</h1>');
      });
      await new Promise<void>((r) => unrelatedServer.listen(0, '127.0.0.1', r));
      const unrelatedPort = (unrelatedServer.address() as { port: number }).port;
      try {
        const lock = await acquireDataDirectoryLock(dir, {
          mode: 'desktop',
          port: 0,
          appVersion: '0.1.0',
          schemaVersion: 1,
          legacyProbePort: unrelatedPort,
        });
        await lock.release();
      } finally {
        unrelatedServer.closeAllConnections?.();
        await new Promise<void>((r) => unrelatedServer.close(() => r()));
      }

      // 5) Reverse direction proof: if an unpatched legacy process bypasses server.lock and attempts
      //    a concurrent save with an older revision, store's optimistic revision check rejects it (409)
      //    and preserves both workspace.json and workspace.json.bak intact.
      const savedNew = await store.save({ ...snap.workspace, activeCourseId: 'cs50x' }, snap.revision);
      await assert.rejects(
        () => store.save({ ...snap.workspace, activeCourseId: 'calculus' }, snap.revision),
        (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === 'stale_revision',
      );
      const onDisk = await store.load();
      assert.equal(onDisk.revision, savedNew.revision);
      assert.equal(onDisk.workspace.activeCourseId, 'cs50x');
    } finally {
      legacyServer.closeAllConnections?.();
      await new Promise<void>((r) => legacyServer.close(() => r()));
    }
  });
});
