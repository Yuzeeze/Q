import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { externalAction, resourceSchema } from '../shared/actions.ts';
import { snapshotSchema, workspaceSchema } from '../shared/workspace.ts';
import { createApp } from '../server/app.ts';
import { atomicWrite, withWriteLock } from '../server/filesystem.ts';
import { createStore } from '../server/store.ts';
import { applyCourseTreeAction } from '../src/features/courses/courseExplorer.ts';

async function temporaryDirectory(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'mlw-tests-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('v1 reader AI preferences survive load, edit and save without accepting arbitrary fields', async t => {
  const directory = await temporaryDirectory(t);
  const store = createStore(directory);
  const snapshot = await store.load();
  const { workspace } = snapshot;
  assert.equal(Object.hasOwn(workspace, 'ai'), false);
  workspace.ai = {
    webTargets: [{ id: 'site', name: 'Example', url: 'https://example.org/' }],
    defaultWebTargetId: 'site',
    skills: [{ id: 'quiz', label: '自测', instruction: '出题' }],
    defaultScope: 'outline-plus-selection', defaultProviderId: null,
  };
  workspace.courses[0].aiRole = '课程助教';
  await writeFile(join(directory, 'workspace.json'), JSON.stringify(snapshot));
  const loaded = await store.load();
  loaded.workspace.courses[0].name = '新课程名';
  await store.save(loaded.workspace, loaded.revision);
  const saved = (await store.load()).workspace;
  assert.deepEqual(saved.ai, workspace.ai);
  assert.equal(saved.courses[0].aiRole, '课程助教');
  assert.equal(workspaceSchema.safeParse({ ...saved, ai: { ...saved.ai, apiKey: 'invalid' } }).success, false);
  assert.equal(workspaceSchema.safeParse({ ...saved, courses: saved.courses.map(c => ({ ...c, aiRole: 42 })) }).success, false);
});

test('first load seeds five distinct courses and reload retains active course and isolated layout', async (t) => {
  const directory = await temporaryDirectory(t);
  const store = createStore(directory);
  const start = await store.load();
  const next = structuredClone(start.workspace);
  assert.equal(next.courses.length, 5);
  const linear = next.courses.find((course) => course.id === 'linear-algebra')!;
  const cs50 = next.courses.find((course) => course.id === 'cs50x')!;
  assert.equal(linear.widgets.some((widget) => widget.type === 'quickLinks'
    && widget.config.items.some((item) => item.title.includes('VS Code'))), false);
  assert.equal(cs50.widgets.some((widget) => widget.type === 'quickLinks'
    && widget.config.items.some((item) => item.title.includes('VS Code'))), true);
  linear.widgets[0].layout.y = 8;
  linear.widgets[0].enabled = false;
  next.activeCourseId = cs50.id;
  const saved = await store.save(next, start.revision);
  assert.deepEqual(await createStore(directory).load(), saved);
  assert.deepEqual(saved.workspace.courses.find((course) => course.id === cs50.id), cs50);
  const backup = snapshotSchema.parse(JSON.parse(await readFile(join(directory, 'workspace.json.bak'), 'utf8')));
  assert.deepEqual(backup, start);
  await assert.rejects(store.save(start.workspace, start.revision), { code: 'stale_revision' });
  assert.deepEqual(await store.load(), saved);
});

test('invalid and unsupported configuration is rejected, valid import restores into a clean store', async (t) => {
  const directory = await temporaryDirectory(t);
  const anotherDirectory = await temporaryDirectory(t);
  const store = createStore(directory);
  const initial = await store.load();
  const bad = structuredClone(initial.workspace);
  bad.courses.push(bad.courses[0]);
  await assert.rejects(store.save(bad, initial.revision), { code: 'invalid_workspace' });
  assert.equal(workspaceSchema.safeParse({ ...initial.workspace, schemaVersion: 999 }).success, false);
  assert.deepEqual(await store.load(), initial);
  const fresh = createStore(anotherDirectory);
  const old = await fresh.load();
  const restored = await fresh.save(workspaceSchema.parse(JSON.parse(JSON.stringify(initial.workspace))), old.revision);
  assert.deepEqual(restored.workspace, initial.workspace);
});

test('corrupt primary and missing primary with a backup never seed over existing data', async (t) => {
  const directory = await temporaryDirectory(t);
  const store = createStore(directory);
  const primary = join(directory, 'workspace.json');
  const initial = await store.load();
  await store.save(initial.workspace, initial.revision);
  await writeFile(primary, '{"bad":');
  await assert.rejects(createStore(directory).load(), { code: 'corrupt_workspace' });
  assert.equal(await readFile(primary, 'utf8'), '{"bad":');
  await rm(primary);
  await assert.rejects(createStore(directory).load(), { code: 'missing_workspace' });
  await assert.rejects(readFile(primary), { code: 'ENOENT' });
});

test('stale write locks are recovered while live locks still reject concurrent writes', async (t) => {
  const fresh = async () => {
    const directory = await temporaryDirectory(t);
    return { store: createStore(directory), lock: join(directory, 'workspace.lock') };
  };

  const dead = await fresh();
  await writeFile(dead.lock, JSON.stringify({ pid: 999_999_999, at: Date.now() }));
  assert.equal((await dead.store.load()).workspace.courses.length, 5);
  await assert.rejects(readFile(dead.lock), { code: 'ENOENT' });

  const oldLive = await fresh();
  const oldHolder = JSON.stringify({ pid: process.pid, at: Date.now() - 60_000 });
  await writeFile(oldLive.lock, oldHolder);
  await assert.rejects(oldLive.store.load(), { code: 'store_busy' });
  assert.equal(await readFile(oldLive.lock, 'utf8'), oldHolder);

  const legacy = await fresh();
  await writeFile(legacy.lock, '');
  const past = new Date(Date.now() - 60_000);
  await utimes(legacy.lock, past, past);
  assert.equal((await legacy.store.load()).workspace.courses.length, 5);

  const live = await fresh();
  await writeFile(live.lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  await assert.rejects(live.store.load(), { code: 'store_busy' });

  const acquiring = await fresh();
  await writeFile(acquiring.lock, '');
  await assert.rejects(acquiring.store.load(), { code: 'store_busy' });

  const held = await fresh();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const first = withWriteLock(held.lock, async () => {
    await gate;
    return 'done';
  });
  let acquired = false;
  for (let i = 0; i < 200 && !acquired; i += 1) {
    const contents = await readFile(held.lock, 'utf8').catch(() => '');
    acquired = contents.includes(`"pid":${process.pid}`);
    if (!acquired) await setTimeout(5);
  }
  assert.ok(acquired);
  await assert.rejects(withWriteLock(held.lock, async () => 'intruder'), { code: 'store_busy' });
  release();
  assert.equal(await first, 'done');
  await assert.rejects(readFile(held.lock), { code: 'ENOENT' });
});

test('concurrent processes recovering the same stale write lock allow only one writer', async (t) => {
  const directory = await temporaryDirectory(t);
  const workerScript = `
    import { createInterface } from 'node:readline';
    import { pathToFileURL } from 'node:url';
    const { withWriteLock } = await import(pathToFileURL(process.env.FS_MODULE).href);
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

    process.stdout.write('READY\\n');
    const go = await nextCommand();
    if (go !== 'GO') throw new Error('expected GO, got ' + go);

    try {
      await withWriteLock(process.env.LOCK_PATH, async () => {
        process.stdout.write('ENTERED\\n');
        const release = await nextCommand();
        if (release !== 'RELEASE') throw new Error('expected RELEASE, got ' + release);
      });
    } catch (error) {
      process.stdout.write((error?.code || 'ERR') + '\\n');
    } finally {
      rl.close();
    }
  `;
  const fsModule = join(process.cwd(), 'server', 'filesystem.ts');
  const RACER_COUNT = 4;
  for (let round = 0; round < 3; round += 1) {
    const lock = join(directory, `race-${round}.lock`);
    await writeFile(lock, JSON.stringify({ pid: 999_999, at: Date.now() - 60_000 }));
    const racers = Array.from({ length: RACER_COUNT }, () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript], {
        env: { ...process.env, FS_MODULE: fsModule, LOCK_PATH: lock },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let err = '';
      let buffer = '';
      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      let resolveOutcome!: (value: string) => void;
      let rejectOutcome!: (error: Error) => void;
      let outcomeSettled = false;
      const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      const outcome = new Promise<string>((resolve, reject) => { resolveOutcome = resolve; rejectOutcome = reject; });
      const exited = new Promise<number | null>((resolve, reject) => {
        child.once('error', (error) => {
          rejectReady(error);
          if (!outcomeSettled) { outcomeSettled = true; rejectOutcome(error); }
          reject(error);
        });
        child.once('exit', (code) => {
          if (!outcomeSettled) {
            outcomeSettled = true;
            rejectOutcome(new Error(err || `racer exited before outcome with code ${code}`));
          }
          resolve(code);
        });
      });
      child.stderr.on('data', (chunk) => { err += String(chunk); });
      child.stdout.on('data', (chunk) => {
        buffer += String(chunk);
        for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line === 'READY') {
            resolveReady();
          } else if (line && !outcomeSettled) {
            outcomeSettled = true;
            resolveOutcome(line);
          }
        }
      });
      return { child, ready, outcome, exited };
    });

    try {
      // Phase 1: READY — wait until all racers finished module boot
      await Promise.all(racers.map((r) => r.ready));
      // Phase 2: GO — release all racers simultaneously
      for (const r of racers) r.child.stdin.write('GO\n');
      // Phase 3: Race outcome — winner holds lock while all losers finish racing
      const outcomes = await Promise.all(racers.map((r) => r.outcome));
      const winners = racers.filter((_, index) => outcomes[index] === 'ENTERED');
      const losers = racers.filter((_, index) => outcomes[index] !== 'ENTERED');
      assert.equal(winners.length, 1, 'round ' + round + ': ' + outcomes.join(','));
      assert.equal(outcomes.filter((value) => value === 'store_busy').length, RACER_COUNT - 1, 'round ' + round + ': ' + outcomes.join(','));
      // Confirm all losers cleanly exited while the winner still holds the lock
      const loserCodes = await Promise.all(losers.map((r) => r.exited));
      assert.deepEqual(loserCodes, Array(RACER_COUNT - 1).fill(0));
      assert.ok(await readFile(lock, 'utf8'), 'winner must still hold lock until RELEASE');
      // Phase 4: RELEASE — let the sole winner leave the critical section and remove lock
      winners[0].child.stdin.write('RELEASE\n');
      assert.equal(await winners[0].exited, 0);
      await assert.rejects(readFile(lock), { code: 'ENOENT' });
    } finally {
      await Promise.all(racers.map(({ child, exited }) => {
        if (child.exitCode !== null || child.signalCode !== null) return exited.catch(() => undefined);
        child.kill();
        return exited.catch(() => undefined);
      }));
    }
  }
});

test('atomic replacement checks the file again after a transient rename failure', async (t) => {
  const directory = await temporaryDirectory(t);
  const target = join(directory, 'document.md');
  await writeFile(target, 'opened text');
  const rename = t.mock.method(fs, 'rename', async () => {
    await writeFile(target, 'external edit');
    throw Object.assign(new Error('temporarily busy'), { code: 'EBUSY' });
  });
  syncBuiltinESMExports();
  let checks = 0;
  try {
    await assert.rejects(atomicWrite(target, 'draft text', undefined, async () => {
      checks += 1;
      if (await readFile(target, 'utf8') !== 'opened text') throw new Error('file changed');
    }), /file changed/u);
    assert.equal(checks, 2);
    assert.equal(rename.mock.callCount(), 1);
    assert.equal(await readFile(target, 'utf8'), 'external edit');
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
});

test('API rejects untrusted Host/Origin and stale concurrent edits', async (t) => {
  const directory = await temporaryDirectory(t);
  const host = '127.0.0.1:4173';
  const app = createApp({ dataDirectory: directory, hostForTests: host });
  t.after(() => app.close());
  const headers = { host };
  assert.equal((await app.inject({ url: '/api/workspace', headers: { host: 'unknown.test' } })).statusCode, 403);
  const result = await app.inject({ url: '/api/workspace', headers });
  assert.equal(result.statusCode, 200);
  const current = snapshotSchema.parse(result.json());
  const method = 'PUT';
  const url = '/api/workspace';
  const payload = { revision: current.revision, workspace: { ...current.workspace, activeCourseId: 'calculus' } };
  assert.equal((await app.inject({ method, url, headers, payload })).statusCode, 403);
  assert.equal((await app.inject({ method, url, headers: { host, origin: 'https://untrusted.test' }, payload })).statusCode, 403);
  const trusted = { host, origin: 'http://' + host };
  assert.equal((await app.inject({ method, url, headers: { ...trusted, 'content-type': 'text/plain' }, payload: '{}' })).statusCode, 415);
  const simultaneous = await Promise.all([
    app.inject({ method, url, headers: trusted, payload }),
    app.inject({ method, url, headers: trusted, payload }),
  ]);
  assert.deepEqual(simultaneous.map((response) => response.statusCode).sort(), [200, 409]);
});

test('shortcut validation and URI encoding for real actions', () => {
  const base = { id: 'id', title: '打开', icon: '' };
  for (const url of ['javascript:alert(1)', 'file:///C:/test.md', 'https://alice:secret@example.org/', 'data:text/html,test']) {
    assert.equal(resourceSchema.safeParse({ ...base, kind: 'web', url }).success, false);
  }
  const web = resourceSchema.parse({ ...base, kind: 'web', url: 'https://example.org/chapter' });
  assert.deepEqual(externalAction(web), { href: 'https://example.org/chapter', copy: 'https://example.org/chapter', newTab: true });
  const vscode = resourceSchema.parse({ ...base, kind: 'vscode', path: 'C:\\课程 A\\示例 #1.c' });
  assert.equal(externalAction(vscode)?.href, 'vscode://file/C:/%E8%AF%BE%E7%A8%8B%20A/%E7%A4%BA%E4%BE%8B%20%231.c');
  const obsidian = resourceSchema.parse({ ...base, kind: 'obsidian', vault: 'Test & Notes', file: 'A/B.md' });
  assert.equal(externalAction(obsidian)?.href, 'obsidian://open?vault=Test%20%26%20Notes&file=A%2FB.md');
  const spaced = resourceSchema.parse({ ...obsidian, vault: 'Test & Notes\u00a0' });
  assert.equal(externalAction(spaced)?.href, 'obsidian://open?vault=Test%20%26%20Notes%C2%A0&file=A%2FB.md');
  const authorized = ['C:\\Study\\Test & Notes\u00a0'];
  const repaired = externalAction(obsidian, authorized)!;
  assert.equal(new URL(repaired.href).searchParams.get('path'), 'C:\\Study\\Test & Notes\u00a0\\A\\B.md');
  assert.equal(repaired.copy, repaired.href);
  const vaultOnly = resourceSchema.parse({ ...base, kind: 'obsidian', vault: 'Test & Notes', file: '' });
  assert.equal(new URL(externalAction(vaultOnly, authorized)!.href).searchParams.get('vault'), 'Test & Notes\u00a0');
  assert.equal(externalAction(obsidian, [...authorized, 'C:\\Other\\Test & Notes'])?.href, externalAction(obsidian)?.href);
  assert.equal(resourceSchema.safeParse({ ...base, kind: 'vscode', path: 'C:\\a\\..\\b' }).success, false);
});

test('sidebar moves courses and whole folders without altering other course data', async (t) => {
  const { workspace } = await createStore(await temporaryDirectory(t)).load();
  const { courses } = workspace;
  const moved = applyCourseTreeAction(workspace, { type: 'move', items: [{ kind: 'course', key: 'cs61a' }], target: '编程入门/C 方向' });
  assert.deepEqual(moved.courses.find(({ id }) => id === 'cs61a')?.navigationPath, ['编程入门', 'C 方向']);
  assert.equal(moved.courses.find(({ id }) => id === 'calculus'), courses.find(({ id }) => id === 'calculus'));
  const group = { kind: 'folder', key: '编程入门' } as const;
  assert.throws(() => applyCourseTreeAction(moved, { type: 'move', items: [group], target: '编程入门/C 方向' }), /子文件夹/);
  const level1 = applyCourseTreeAction(moved, { type: 'create-folder', parent: '', name: '第一层' });
  const level2 = applyCourseTreeAction(level1, { type: 'create-folder', parent: '第一层', name: '第二层' });
  assert.throws(() => applyCourseTreeAction(level2, { type: 'move', items: [group], target: '第一层/第二层' }), /超过三级/);
  const folder = applyCourseTreeAction(moved, { type: 'move', items: [{ kind: 'folder', key: '编程入门/C 方向' }], target: '' });
  for (const id of ['c', 'cs50x', 'cs61a']) {
    assert.deepEqual(folder.courses.find((course) => course.id === id)?.navigationPath, ['C 方向']);
  }
  assert.ok(folder.courseExplorer?.folders.some((path) => path.join('/') === '编程入门'), 'The empty source parent survives.');
});

test('sidebar keeps folder and course state across rename, duplicate, trash, restore and purge', async (t) => {
  const store = createStore(await temporaryDirectory(t));
  const { workspace, revision } = await store.load();
  const pending = applyCourseTreeAction(workspace, { type: 'create-folder', parent: '编程入门/C 方向', name: '空文件夹' });
  const folder = { kind: 'folder', key: '编程入门/C 方向' } as const;
  const course = { kind: 'course', key: 'cs50x' } as const;
  const bookmarked = applyCourseTreeAction(pending, { type: 'bookmark', item: folder });
  const renamed = applyCourseTreeAction(bookmarked, { type: 'rename', item: folder, name: 'C 语言路线' });
  assert.ok(renamed.courseExplorer?.folders.some((path) => path.join('/') === '编程入门/C 语言路线/空文件夹'));
  assert.deepEqual(renamed.courseExplorer?.bookmarks, ['folder:编程入门/C 语言路线']);
  const copy = applyCourseTreeAction(renamed, { type: 'duplicate', items: [course] });
  assert.equal(copy.courses.length, workspace.courses.length + 1);
  assert.equal(copy.courses.at(-1)?.name, 'CS50x 副本');
  const saved = await store.save(copy, revision);
  const removed = applyCourseTreeAction(saved.workspace, { type: 'trash', items: [{ ...folder, key: '编程入门/C 语言路线' }, course] });
  const [record] = removed.courseExplorer!.trash;
  assert.equal(record.title, 'C 语言路线');
  assert.ok(record.courses.includes(course.key));
  assert.equal(removed.courses.find(({ id }) => id === course.key)?.archived, true);
  const restored = applyCourseTreeAction(removed, { type: 'restore', id: record.id });
  assert.deepEqual(restored.courses, saved.workspace.courses);
  assert.deepEqual(restored.courseExplorer?.folders.map((path) => path.join('/')).sort(), saved.workspace.courseExplorer?.folders.map((path) => path.join('/')).sort());
  const purged = applyCourseTreeAction(removed, { type: 'purge', id: record.id });
  assert.ok(purged.courses.every(({ id }) => !record.courses.includes(id)));
  assert.deepEqual(purged.courseExplorer?.bookmarks, []);
  await store.save(purged, saved.revision);
});
