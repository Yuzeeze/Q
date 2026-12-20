import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createDemo } from '../server/demo.ts';
import type { Workspace } from '../shared/workspace.ts';
import { createPdfPositionQueue, mergePdfPositions } from '../src/services/pdfPositionQueue.ts';

function cloneWorkspace(): Workspace {
  return structuredClone(createDemo());
}

test('mergePdfPositions updates target documents incrementally while preserving unrelated documents and workspace edits', () => {
  const base = cloneWorkspace();
  base.pdfPositions = [
    { rootId: 'r1', path: 'a.pdf', page: 2 },
    { rootId: 'r1', path: 'c.pdf', page: 10 },
  ];
  const merged = mergePdfPositions(base, [
    { rootId: 'r1', path: 'a.pdf', page: 7 },
    { rootId: 'r2', path: 'b.pdf', page: 3 },
  ]);
  assert.deepEqual(merged.pdfPositions, [
    { rootId: 'r1', path: 'c.pdf', page: 10 },
    { rootId: 'r1', path: 'a.pdf', page: 7 },
    { rootId: 'r2', path: 'b.pdf', page: 3 },
  ]);
  // Idempotent no-op returns exact same reference so no redundant HTTP PUT occurs
  assert.equal(mergePdfPositions(merged, [{ rootId: 'r1', path: 'a.pdf', page: 7 }]), merged);
});

test('coalesces rapid turns per document and merges multiple documents into a single commit without losing either', async () => {
  let latest = cloneWorkspace();
  latest.pdfPositions = [{ rootId: 'demo', path: 'existing.pdf', page: 4 }];
  const commits: Workspace['pdfPositions'][] = [];

  const queue = createPdfPositionQueue({
    debounceMs: 30,
    commitBatch: async (update) => {
      latest = update(latest);
      commits.push(structuredClone(latest.pdfPositions));
      return true;
    },
  });

  const p1 = queue.schedule('demo', 'a.pdf', 2);
  const p2 = queue.schedule('demo', 'a.pdf', 3);
  const p3 = queue.schedule('demo', 'b.pdf', 9);
  const p4 = queue.schedule('demo', 'a.pdf', 5);

  assert.deepEqual(await Promise.all([p1, p2, p3, p4]), [true, true, true, true]);
  assert.equal(commits.length, 1, 'rapid multi-document turns within debounce window should batch into one commit');
  assert.deepEqual(latest.pdfPositions, [
    { rootId: 'demo', path: 'existing.pdf', page: 4 },
    { rootId: 'demo', path: 'a.pdf', page: 5 },
    { rootId: 'demo', path: 'b.pdf', page: 9 },
  ]);
  assert.equal(queue.hasPending, false);
});

test('save generation guard prevents an older in-flight commit from clearing newer progress for the same or another PDF', async () => {
  let latest = cloneWorkspace();
  let releaseFirst!: () => void;
  let callCount = 0;

  const queue = createPdfPositionQueue({
    debounceMs: 20,
    commitBatch: async (update) => {
      callCount += 1;
      const currentCall = callCount;
      if (currentCall === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      // Simulate concurrent unrelated workspace mutation (e.g. a task added while PDF save was in flight)
      if (currentCall === 2) {
        latest = { ...latest, activeCourseId: 'cs50x' };
      }
      latest = update(latest);
      return true;
    },
  });

  const firstSave = queue.schedule('demo', 'bookA.pdf', 5, { immediate: true });
  await delay(10);
  assert.equal(callCount, 1);

  // While save #1 (bookA p5) is still in flight, advance bookA to p12 and open bookB at p4
  const newerA = queue.schedule('demo', 'bookA.pdf', 12);
  const newerB = queue.schedule('demo', 'bookB.pdf', 4);

  // Finish save #1
  releaseFirst();
  assert.equal(await firstSave, true);

  // Save #2 must automatically persist bookA p12 and bookB p4 without dropping either
  assert.deepEqual(await Promise.all([newerA, newerB]), [true, true]);
  assert.equal(callCount, 2);
  assert.equal(latest.activeCourseId, 'cs50x', 'concurrent workspace update must be preserved');
  assert.deepEqual(latest.pdfPositions, [
    { rootId: 'demo', path: 'bookA.pdf', page: 12 },
    { rootId: 'demo', path: 'bookB.pdf', page: 4 },
  ]);
  assert.equal(queue.hasPending, false);
});

test('failure retains pending positions, rejects flushForClose to block silent exit, and succeeds on retry', async () => {
  let latest = cloneWorkspace();
  let allowSave = false;

  const queue = createPdfPositionQueue({
    debounceMs: 25,
    commitBatch: async (update) => {
      if (!allowSave) return false;
      latest = update(latest);
      return true;
    },
  });

  const firstAttempt = queue.schedule('demo', 'textbook.pdf', 42, { immediate: true });
  assert.equal(await firstAttempt, false);
  assert.equal(queue.failed, true);
  assert.equal(queue.hasPending, true);
  assert.deepEqual(queue.snapshotPending().map(({ path, page }) => ({ path, page })), [
    { path: 'textbook.pdf', page: 42 },
  ]);

  // Normal shutdown (q-before-close) MUST reject while save is failing
  await assert.rejects(() => queue.flushForClose(), /PDF 阅读位置尚未保存完成/u);
  assert.equal(queue.hasPending, true);

  // Once backend recovers, retry flushes retained progress cleanly
  allowSave = true;
  await queue.flushForClose();
  assert.equal(queue.failed, false);
  assert.equal(queue.hasPending, false);
  assert.deepEqual(latest.pdfPositions, [{ rootId: 'demo', path: 'textbook.pdf', page: 42 }]);
});

test('flushForClose cancels pending debounce timer and writes immediately before shutdown; StrictMode dispose+revive stays functional', async () => {
  let latest = cloneWorkspace();
  let commitCount = 0;

  const queue = createPdfPositionQueue({
    debounceMs: 60_000,
    commitBatch: async (update) => {
      commitCount += 1;
      latest = update(latest);
      return true;
    },
  });

  // Simulate React StrictMode mount -> cleanup -> remount
  queue.dispose();
  queue.revive();

  void queue.schedule('demo', 'notes.pdf', 18);
  assert.equal(commitCount, 0, 'should still be waiting on debounce timer');
  await queue.flushForClose();
  assert.equal(commitCount, 1, 'flushForClose must bypass debounce timer and persist immediately');
  assert.deepEqual(latest.pdfPositions, [{ rootId: 'demo', path: 'notes.pdf', page: 18 }]);
});
