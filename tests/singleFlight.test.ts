import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSingleFlight } from '../src/services/singleFlight.ts';
import { appendReview, defaultHome, reviewCapacityNotice, REVIEW_ITEMS_WARN_AT } from '../shared/home.ts';

// Mirrors the card/viewer handler pattern: busy state + notice, one flight at a time.
function makeHandler(operation: () => Promise<boolean>) {
  const state = { busy: false, notice: '', calls: 0 };
  const handler = () => runSingleFlight({
    busy: state.busy,
    setBusy: (busy) => { state.busy = busy; },
    operation: () => { state.calls += 1; return operation(); },
    pending: () => { state.notice = '正在保存…'; },
    success: () => { state.notice = '已记入复习'; },
    failure: () => { state.notice = '未保存，请重试或检查 300 条上限。'; },
    rejected: () => { state.notice = '保存失败，请重试。'; },
  });
  return { state, handler };
}

function deferred() {
  let resolve!: (saved: boolean) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<boolean>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('failed save (false) shows a visible failure notice and releases busy for retry', async () => {
  let attempt = 0;
  const { state, handler } = makeHandler(async () => { attempt += 1; return attempt > 1; });
  await handler();
  assert.equal(state.notice, '未保存，请重试或检查 300 条上限。');
  assert.equal(state.busy, false);
  assert.equal(state.calls, 1);
  await handler();
  assert.equal(state.notice, '已记入复习');
  assert.equal(state.calls, 2);
  assert.equal(state.busy, false);
});

test('rejected save releases busy in finally and surfaces a visible failure', async () => {
  let attempt = 0;
  const { state, handler } = makeHandler(async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('disk offline');
    return true;
  });
  await handler();
  assert.equal(state.busy, false, 'busy must be released even when the operation rejects');
  assert.equal(state.notice, '保存失败，请重试。');
  await handler();
  assert.equal(state.notice, '已记入复习');
  assert.equal(state.calls, 2);
});

test('rejection without a custom handler still releases busy and shows failure', async () => {
  let busy = false;
  let notice = '';
  await runSingleFlight({
    busy,
    setBusy: (next) => { busy = next; },
    operation: async () => { throw new Error('boom'); },
    success: () => { notice = 'ok'; },
    failure: () => { notice = 'failed'; },
  });
  assert.equal(busy, false);
  assert.equal(notice, 'failed');
});

test('duplicate clicks while a save is in flight are suppressed, retry after failure works', async () => {
  const first = deferred();
  const second = deferred();
  const gates = [first, second];
  const { state, handler } = makeHandler(() => gates.shift()!.promise);
  const flight = handler();
  assert.equal(state.busy, true);
  assert.equal(state.notice, '正在保存…');
  await handler();
  await handler();
  assert.equal(state.calls, 1, 'clicks during an in-flight save must not start new writes');
  first.resolve(false);
  await flight;
  assert.equal(state.busy, false);
  assert.equal(state.notice, '未保存，请重试或检查 300 条上限。');
  const retry = handler();
  assert.equal(state.calls, 2);
  second.resolve(true);
  await retry;
  assert.equal(state.notice, '已记入复习');
  assert.equal(state.busy, false);
});

test('success path keeps the success notice and releases busy', async () => {
  const { state, handler } = makeHandler(async () => true);
  await handler();
  assert.equal(state.notice, '已记入复习');
  assert.equal(state.busy, false);
  assert.equal(state.calls, 1);
});

test('capacity notice uses the actual committed count, not the pre-save count', () => {
  const make = (i: number) => ({ id: 'r' + i, kind: 'review' as const, title: 'Example', date: '2026-12-16' });
  const before = { ...defaultHome, reviewItems: Array.from({ length: REVIEW_ITEMS_WARN_AT - 1 }, (_, i) => make(i)) };
  assert.equal(reviewCapacityNotice(before.reviewItems.length), undefined);
  let committedCount = 0;
  const next = appendReview(before, make(REVIEW_ITEMS_WARN_AT - 1));
  committedCount = next.reviewItems?.length ?? 0;
  assert.equal(committedCount, REVIEW_ITEMS_WARN_AT);
  assert.match(reviewCapacityNotice(committedCount)!, /接近上限/);
});