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

function spawnReleasableHolder(dataDir: string, mode: 'desktop' | 'web') {
  const script = `
    import { createInterface } from 'node:readline';
    import { acquireDataDirectoryLock } from ${JSON.stringify(lockModuleUrl)};
    const rl = createInterface({ input: process.stdin });
    const pendingLines = [];
    const waiters = [];
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (waiters.length) waiters.shift()(trimmed);
      else pendingLines.push(trimmed);
    });
    const nextCommand = () => pendingLines.length
      ? Promise.resolve(pendingLines.shift())
      : new Promise((resolve) => waiters.push(resolve));
    const lock = await acquireDataDirectoryLock(${JSON.stringify(dataDir)}, {
      mode: ${JSON.stringify(mode)},
      port: 55100 + Math.floor(Math.random() * 1000),
      appVersion: '0.1.0',
      schemaVersion: 1,
    });
    console.log('ACQUIRED:' + JSON.stringify({ pid: process.pid, token: lock.info.token }));
    const command = await nextCommand();
    rl.close();
    await lock.release();
    process.exit(command === 'RELEASE' ? 0 : 1);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let buffer = '';
  let resolveAcquired!: (payload: { pid: number; token: string }) => void;
  let rejectAcquired!: (err: Error) => void;
  const acquired = new Promise<{ pid: number; token: string }>((resolve, reject) => {
    resolveAcquired = resolve;
    rejectAcquired = reject;
  });
  child.once('error', (err) => rejectAcquired(err));
  child.once('exit', (code) => rejectAcquired(new Error(`holder exited before release: code=${code}, out=${stdout}, err=${stderr}`)));
  child.stderr.on('data', (d) => { stderr += String(d); });
  child.stdout.on('data', (d) => {
    const chunk = String(d);
    stdout += chunk;
    buffer += chunk;
    for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line.startsWith('ACQUIRED:')) {
        resolveAcquired(JSON.parse(line.slice('ACQUIRED:'.length)) as { pid: number; token: string });
      }
    }
  });
  return { child, acquired };
}

test('new desktop and new web processes mutually exclude on the same data directory', { timeout: 20_000 }, async () => {
  await withTempDir(async (dir) => {
    await createStore(dir).load();

    const tracked: { child: ReturnType<typeof spawn>; closed: Promise<number | null> }[] = [];
    const track = (child: ReturnType<typeof spawn>) => {
      const closed = new Promise<number | null>((resolveClosed) => {
        child.once('close', (code) => resolveClosed(code));
        child.once('error', () => resolveClosed(null));
      });
      tracked.push({ child, closed });
      return closed;
    };
    const rejectionFrom = (out: string) => {
      const line = out.split(/\r?\n/).find((l) => l.startsWith('REJECTED:'));
      assert.ok(line, `expected REJECTED line, out=${out}`);
      return JSON.parse(line.slice('REJECTED:'.length)) as { pid: number; code: string; holderPid: number | null };
    };

    try {
      // 1) Desktop holds lock -> Web challenger rejected while holder still holds
      const desktopHolder = spawnReleasableHolder(dir, 'desktop');
      const desktopClosed = track(desktopHolder.child);
      const desktopPayload = await desktopHolder.acquired;

      const webChallenger = spawnLockWorker(dir, 'web', 100);
      const webClosed = track(webChallenger);
      let webOut = '';
      webChallenger.stdout.on('data', (d) => { webOut += String(d); });
      assert.equal(await webClosed, 2, `expected web challenger exit 2, out=${webOut}`);
      assert.equal(rejectionFrom(webOut).holderPid, desktopPayload.pid);

      // Holder must still own the on-disk lock after the challenger exited
      const heldByDesktop = JSON.parse(await readFile(join(dir, 'server.lock'), 'utf8')) as { pid: number };
      assert.equal(heldByDesktop.pid, desktopPayload.pid);

      desktopHolder.child.stdin!.write('RELEASE\n');
      assert.equal(await desktopClosed, 0);
      await assert.rejects(readFile(join(dir, 'server.lock')), { code: 'ENOENT' });

      // 2) Web holds lock -> Desktop challenger rejected while holder still holds
      const webHolder = spawnReleasableHolder(dir, 'web');
      const webHolderClosed = track(webHolder.child);
      const webPayload = await webHolder.acquired;

      const desktopChallenger = spawnLockWorker(dir, 'desktop', 100);
      const desktopChallengerClosed = track(desktopChallenger);
      let desktopChallengerOut = '';
      desktopChallenger.stdout.on('data', (d) => { desktopChallengerOut += String(d); });
      assert.equal(await desktopChallengerClosed, 2, `expected desktop challenger exit 2, out=${desktopChallengerOut}`);
      assert.equal(rejectionFrom(desktopChallengerOut).holderPid, webPayload.pid);

      const heldByWeb = JSON.parse(await readFile(join(dir, 'server.lock'), 'utf8')) as { pid: number };
      assert.equal(heldByWeb.pid, webPayload.pid);

      webHolder.child.stdin!.write('RELEASE\n');
      assert.equal(await webHolderClosed, 0);
      await assert.rejects(readFile(join(dir, 'server.lock')), { code: 'ENOENT' });
    } finally {
      await Promise.all(tracked.map(({ child, closed }) => {
        if (child.exitCode !== null || child.signalCode !== null) return closed;
        child.kill();
        return closed;
      }));
    }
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
    const spawnBarrierRacer = (mode: 'desktop' | 'web') => {
      const script = `
        import { createInterface } from 'node:readline';
        import { acquireDataDirectoryLock, DataDirectoryLockError } from ${JSON.stringify(lockModuleUrl)};
        const rl = createInterface({ input: process.stdin });
        const pendingLines = [];
        const waiters = [];
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (waiters.length) waiters.shift()(trimmed);
          else pendingLines.push(trimmed);
        });
        const nextCommand = () => pendingLines.length
          ? Promise.resolve(pendingLines.shift())
          : new Promise((resolve) => waiters.push(resolve));

        console.log('READY');
        const go = await nextCommand();
        if (go !== 'GO') { rl.close(); process.exit(1); }

        try {
          const lock = await acquireDataDirectoryLock(${JSON.stringify(dir)}, {
            mode: ${JSON.stringify(mode)},
            port: 55100 + Math.floor(Math.random() * 1000),
            appVersion: '0.1.0',
            schemaVersion: 1,
          });
          console.log('ACQUIRED:' + JSON.stringify({ pid: process.pid, token: lock.info.token, recovered: lock.recoveredStaleLock, reason: lock.staleRecoveryReason }));
          const rel = await nextCommand();
          rl.close();
          await lock.release();
          process.exit(rel === 'RELEASE' ? 0 : 1);
        } catch (err) {
          rl.close();
          if (err instanceof DataDirectoryLockError) {
            console.log('REJECTED:' + JSON.stringify({ pid: process.pid, code: err.code, holderPid: err.holder?.pid ?? null }));
            process.exit(2);
          }
          console.error(err);
          process.exit(1);
        }
      `;
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let buffer = '';
      let resolveReady!: () => void;
      let rejectReady!: (err: Error) => void;
      let outcomeSettled = false;
      let resolveDecided!: (value: { kind: 'acquired' | 'rejected' | 'error'; line: string; stdout: string; stderr: string; code: number | null }) => void;
      const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      const decided = new Promise<{ kind: 'acquired' | 'rejected' | 'error'; line: string; stdout: string; stderr: string; code: number | null }>((resolve) => {
        resolveDecided = resolve;
      });
      const exited = new Promise<number | null>((resolve) => {
        child.once('error', (err) => {
          rejectReady(err);
          if (!outcomeSettled) {
            outcomeSettled = true;
            resolveDecided({ kind: 'error', line: '', stdout, stderr: stderr + String(err), code: null });
          }
          resolve(null);
        });
        child.once('exit', (code) => {
          if (!outcomeSettled) {
            outcomeSettled = true;
            const rejLine = stdout.split(/\r?\n/).find((l) => l.startsWith('REJECTED:')) ?? '';
            const acqLine = stdout.split(/\r?\n/).find((l) => l.startsWith('ACQUIRED:')) ?? '';
            if (rejLine) resolveDecided({ kind: 'rejected', line: rejLine, stdout, stderr, code });
            else if (acqLine) resolveDecided({ kind: 'acquired', line: acqLine, stdout, stderr, code });
            else resolveDecided({ kind: 'error', line: '', stdout, stderr, code });
          }
          resolve(code);
        });
      });
      child.stderr.on('data', (d) => { stderr += String(d); });
      child.stdout.on('data', (d) => {
        const chunk = String(d);
        stdout += chunk;
        buffer += chunk;
        for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line === 'READY') {
            resolveReady();
          } else if (line.startsWith('ACQUIRED:') && !outcomeSettled) {
            outcomeSettled = true;
            resolveDecided({ kind: 'acquired', line, stdout, stderr, code: null });
          }
        }
      });
      return { child, ready, decided, exited };
    };

    const racers = Array.from({ length: RACER_COUNT }, (_, idx) =>
      spawnBarrierRacer(idx % 2 === 0 ? 'desktop' : 'web'),
    );

    try {
      // Phase 1: READY — wait until all 6 processes finished booting
      await Promise.all(racers.map((r) => r.ready));
      // Phase 2: GO — fire all 6 racers simultaneously
      for (const r of racers) r.child.stdin.write('GO\n');
      // Phase 3: Race outcomes — winner holds lock while all 5 challengers finish racing & exit(2)
      const outcomes = await Promise.all(racers.map((r) => r.decided));
      const winnerIdx = outcomes.findIndex((o) => o.kind === 'acquired');
      const winners = outcomes.filter((o) => o.kind === 'acquired');
      const rejected = outcomes.filter((o) => o.kind === 'rejected' && o.code === 2);
      const unexpected = outcomes.filter((o) => o.kind === 'error');

      assert.deepEqual(unexpected, [], `unexpected racer failures: ${JSON.stringify(unexpected)}`);
      assert.equal(winners.length, 1, `expected exactly 1 simultaneous winner, got ${winners.length}: ${JSON.stringify(outcomes)}`);
      assert.equal(rejected.length, RACER_COUNT - 1, `expected ${RACER_COUNT - 1} rejections`);

      // Verify server.lock on disk belongs to the single winner while it is still holding the lock
      const winnerPayload = JSON.parse(winners[0].line.slice('ACQUIRED:'.length)) as { pid: number; token: string };
      const diskLock = JSON.parse(await readFile(join(dir, 'server.lock'), 'utf8')) as { pid: number; token: string };
      assert.equal(diskLock.pid, winnerPayload.pid);
      assert.equal(diskLock.token, winnerPayload.token);

      const backups = await readdir(join(dir, 'backups'));
      assert.ok(backups.some((name) => name.includes('stale-recovery')));

      // Phase 4: RELEASE — allow winner to release lock cleanly and verify removal
      racers[winnerIdx].child.stdin.write('RELEASE\n');
      assert.equal(await racers[winnerIdx].exited, 0);
      await assert.rejects(readFile(join(dir, 'server.lock')), { code: 'ENOENT' });
    } finally {
      await Promise.all(racers.map(({ child, exited }) => {
        if (child.exitCode !== null || child.signalCode !== null) return exited.catch(() => undefined);
        child.kill();
        return exited.catch(() => undefined);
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

test('new desktop/web detects legacy web server lacking server.lock on same data directory, without false positives', { timeout: 20_000 }, async () => {
  await withTempDir(async (dir) => {
    const store = createStore(dir);
    const snap = await store.load();

    // Simulate legacy Q web server: serves GET /api/workspace (same data dir), NO server.lock, NO /api/runtime/health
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
