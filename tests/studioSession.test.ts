import assert from 'node:assert/strict';
import test from 'node:test';
import { createStudioSession } from '../src/features/studio/studioSession.ts';

test('course switch retires old responses, awaits flush, then changes identity before aborting streams', async () => {
  const session = createStudioSession('A');
  const oldRun = session.capture();
  const flushing = Promise.withResolvers<void>();
  const events: string[] = [];
  let oldResponseWrites = 0;

  const transition = session.switchTo('B', {
    flush: async (courseKey) => {
      events.push(`flush:start:${courseKey}`);
      await flushing.promise;
      events.push(`flush:end:${courseKey}`);
    },
    abort: () => {
      events.push(`abort:${session.courseKey}`);
      assert.equal(session.accepts(oldRun), false);
    },
  });

  await Promise.resolve();
  assert.equal(session.courseKey, 'A', 'the old course remains authoritative while flushing');
  assert.equal(session.accepts(oldRun), false, 'old responses are blocked for the whole flush');
  if (session.accepts(oldRun)) oldResponseWrites++;

  flushing.resolve();
  if (session.accepts(oldRun)) oldResponseWrites++;
  assert.equal(await transition, 'switched');
  assert.deepEqual(events, ['flush:start:A', 'flush:end:A', 'abort:B']);
  assert.equal(session.courseKey, 'B');
  assert.equal(oldResponseWrites, 0);
  assert.equal(session.accepts(oldRun), false);
  assert.equal(session.accepts(session.capture()), true);
});

test('flush failure does not commit the new course or clear unsent transient state', async () => {
  const session = createStudioSession('A');
  const oldRun = session.capture();
  const transient = { draft: '未发送草稿', image: 'data:image/png;base64,tmp', cards: ['card-A'] };
  const events: string[] = [];

  await assert.rejects(session.switchTo('B', {
    flush: async (courseKey) => {
      events.push(`flush:${courseKey}`);
      throw new Error('disk denied');
    },
    abort: () => events.push(`abort:${session.courseKey}`),
  }), /disk denied/);

  assert.equal(session.courseKey, 'A');
  assert.deepEqual(events, ['flush:A', 'abort:A']);
  assert.deepEqual(transient, { draft: '未发送草稿', image: 'data:image/png;base64,tmp', cards: ['card-A'] });
  assert.equal(session.accepts(oldRun), false, 'failed switches must not revive retired closures');
  assert.equal(session.accepts(session.capture()), true, 'the retained course gets a fresh valid token');
});

test('a failed course switch can retry the same target without reviving the retired token', async () => {
  const session = createStudioSession('A');
  const originalA = session.capture();
  let flushes = 0;
  const handlers = {
    flush: async () => {
      flushes++;
      if (flushes === 1) throw new Error('temporary disk failure');
    },
    abort: () => {},
  };

  await assert.rejects(session.switchTo('B', handlers), /temporary disk failure/);
  assert.equal(await session.switchTo('B', handlers), 'switched');
  assert.equal(flushes, 2);
  assert.equal(session.courseKey, 'B');
  assert.equal(session.accepts(originalA), false);
  assert.equal(session.accepts(session.capture()), true);
});

test('rapid A to B to A supersedes the pending switch without an ABA closure revival', async () => {
  const session = createStudioSession('A');
  const originalA = session.capture();
  const flushing = Promise.withResolvers<void>();
  const staleAborts: string[] = [];
  const pendingB = session.switchTo('B', {
    flush: () => flushing.promise,
    abort: () => staleAborts.push(session.courseKey),
  });
  await Promise.resolve();

  const resumed = await session.switchTo('A', {
    flush: async () => { throw new Error('resuming the current course must not flush as a new course'); },
    abort: () => staleAborts.push(`resume:${session.courseKey}`),
  });
  assert.equal(resumed, 'resumed');
  assert.equal(session.courseKey, 'A');
  assert.equal(session.accepts(originalA), false);

  flushing.resolve();
  assert.equal(await pendingB, 'superseded');
  assert.deepEqual(staleAborts, ['resume:A']);
  assert.equal(session.courseKey, 'A');
  assert.equal(session.accepts(originalA), false);
  assert.equal(session.accepts(session.capture()), true);
});

test('dispose cancels pending commit and StrictMode revival issues a fresh token', async () => {
  const session = createStudioSession('A');
  const originalA = session.capture();
  const flushing = Promise.withResolvers<void>();
  let aborts = 0;
  const pendingB = session.switchTo('B', {
    flush: () => flushing.promise,
    abort: () => { aborts++; },
  });
  await Promise.resolve();

  session.dispose();
  assert.equal(session.accepts(originalA), false);
  flushing.resolve();
  assert.equal(await pendingB, 'superseded');
  assert.equal(aborts, 0, 'a disposed component must not receive late transition cleanup');
  assert.equal(session.courseKey, 'A');

  session.revive();
  assert.equal(session.courseKey, 'A');
  assert.equal(session.accepts(originalA), false);
  assert.equal(session.accepts(session.capture()), true);
});

test('committed A to B to A also rejects tokens from both older sessions', async () => {
  const session = createStudioSession('A');
  const originalA = session.capture();
  const events: string[] = [];
  const handlers = {
    flush: async (courseKey: string) => { events.push(`flush:${courseKey}`); },
    abort: () => { events.push(`abort:${session.courseKey}`); },
  };

  assert.equal(await session.switchTo('B', handlers), 'switched');
  const oldB = session.capture();
  assert.equal(await session.switchTo('A', handlers), 'switched');
  assert.deepEqual(events, ['flush:A', 'abort:B', 'flush:B', 'abort:A']);
  assert.equal(session.accepts(originalA), false);
  assert.equal(session.accepts(oldB), false);
  assert.equal(session.accepts(session.capture()), true);
});
