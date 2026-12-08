import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeSolarSchedule } from '../shared/solarCalc.ts';
import {
  MAX_HOME_HISTORY,
  createHistory,
  isStructurallyEqual,
  pushHistory,
  redoHistory,
  resetHistory,
  undoHistory,
} from '../src/features/home/useHomeHistory.ts';

function assertMinutesNear(actual: number, expectedHour: number, expectedMinute: number, toleranceMin = 5): void {
  const expected = expectedHour * 60 + expectedMinute;
  assert.ok(
    Math.abs(actual - expected) <= toleranceMin,
    `expected ${actual} min to be within ±${toleranceMin} min of ${expected} (${expectedHour}:${String(expectedMinute).padStart(2, '0')})`,
  );
}

test('computeSolarSchedule matches astronomical sunrise/sunset for Chinese cities across seasons', () => {
  const utcPlus8 = 8 * 3600;

  // Nanjing (32.0603°N, 118.7969°E) on Dec 8: ~06:51 / ~17:01
  const nanjingDec = computeSolarSchedule(32.0603, 118.7969, new Date('2026-12-08T12:00:00+08:00'), utcPlus8);
  assert.ok(nanjingDec);
  assertMinutesNear(nanjingDec.sunriseMinute, 6, 51, 5);
  assertMinutesNear(nanjingDec.sunsetMinute, 17, 1, 5);
  assert.match(nanjingDec.sunrise, /^\d{2}:\d{2}$/u);
  assert.match(nanjingDec.sunset, /^\d{2}:\d{2}$/u);

  // Nanjing on Jun 21: ~04:58 / ~19:15
  const nanjingJun = computeSolarSchedule(32.0603, 118.7969, new Date('2026-06-21T12:00:00+08:00'), utcPlus8);
  assert.ok(nanjingJun);
  assertMinutesNear(nanjingJun.sunriseMinute, 4, 58, 5);
  assertMinutesNear(nanjingJun.sunsetMinute, 19, 15, 5);

  // Beijing (39.9042°N, 116.4074°E) on Dec 8: ~07:24 / ~16:50
  const beijingDec = computeSolarSchedule(39.9042, 116.4074, new Date('2026-12-08T12:00:00+08:00'), utcPlus8);
  assert.ok(beijingDec);
  assertMinutesNear(beijingDec.sunriseMinute, 7, 24, 5);
  assertMinutesNear(beijingDec.sunsetMinute, 16, 50, 5);

  // Harbin (45.8038°N, 126.5349°E) on Dec 21: ~07:12 / ~15:54
  const harbinDec = computeSolarSchedule(45.8038, 126.5349, new Date('2026-12-21T12:00:00+08:00'), utcPlus8);
  assert.ok(harbinDec);
  assertMinutesNear(harbinDec.sunriseMinute, 7, 12, 5);
  assertMinutesNear(harbinDec.sunsetMinute, 15, 54, 5);

  // Urumqi (43.8256°N, 87.6168°E) on Dec 21 (UTC+8): ~09:42 / ~18:35
  const urumqiDec = computeSolarSchedule(43.8256, 87.6168, new Date('2026-12-21T12:00:00+08:00'), utcPlus8);
  assert.ok(urumqiDec);
  assertMinutesNear(urumqiDec.sunriseMinute, 9, 42, 5);
  assertMinutesNear(urumqiDec.sunsetMinute, 18, 35, 5);

  // Late UTC instant still uses target timezone calendar day (2026-12-08 22:00 UTC = 2026-12-09 06:00 +08:00)
  const boundary = computeSolarSchedule(32.0603, 118.7969, new Date('2026-12-08T22:00:00Z'), utcPlus8);
  const nextLocal = computeSolarSchedule(32.0603, 118.7969, new Date('2026-12-09T10:00:00+08:00'), utcPlus8);
  assert.deepEqual(boundary, nextLocal);
});

test('computeSolarSchedule returns null safely for polar night/day and invalid inputs', () => {
  // Tromsø (69.6492°N) in winter & summer
  assert.equal(computeSolarSchedule(69.6492, 18.9553, new Date('2026-12-21T12:00:00Z'), 3600), null);
  assert.equal(computeSolarSchedule(69.6492, 18.9553, new Date('2026-06-21T12:00:00Z'), 7200), null);
  // Geographic poles
  assert.equal(computeSolarSchedule(90, 0, new Date('2026-06-21T12:00:00Z'), 0), null);
  assert.equal(computeSolarSchedule(-90, 0, new Date('2026-12-21T12:00:00Z'), 0), null);
  // Invalid bounds
  assert.equal(computeSolarSchedule(91, 0, new Date('2026-12-08T12:00:00Z'), 0), null);
  assert.equal(computeSolarSchedule(0, 181, new Date('2026-12-08T12:00:00Z'), 0), null);
  assert.equal(computeSolarSchedule(32, 118, new Date(Number.NaN), 0), null);
  assert.equal(computeSolarSchedule(32, 118, new Date('2026-12-08T12:00:00Z'), 999999), null);
});

test('home history reducer skips no-op pushes, supports undo/redo/branch-truncate, and caps at 40 snapshots', () => {
  const s0 = [{ id: 'welcome', columns: 12, hidden: false }];
  const s1 = [{ id: 'welcome', columns: 12, hidden: false }, { id: 'focus', columns: 6, hidden: false }];
  const s2 = [{ id: 'welcome', columns: 12, hidden: false }, { id: 'focus', columns: 8, hidden: false }];
  const s3 = [{ id: 'welcome', columns: 12, hidden: false }, { id: 'focus', columns: 4, hidden: false }];

  let h = createHistory(s0);
  assert.deepEqual(h, { past: [], present: s0, future: [] });

  // Undo/redo on empty stacks are identity no-ops
  assert.equal(undoHistory(h), h);
  assert.equal(redoHistory(h), h);

  // Structural clone push does not pollute history or allocate a new state
  const s0Clone = [{ id: 'welcome', columns: 12, hidden: false, height: undefined }];
  assert.equal(isStructurallyEqual(s0, s0Clone), true);
  assert.equal(pushHistory(h, s0Clone), h);

  h = pushHistory(h, s1);
  h = pushHistory(h, s2);
  assert.equal(h.past.length, 2);
  assert.deepEqual(h.present, s2);
  assert.deepEqual(h.future, []);

  // Undo twice then no-op push keeps future intact; real edit truncates future branch
  h = undoHistory(h);
  assert.deepEqual(h.present, s1);
  assert.deepEqual(h.future, [s2]);
  assert.equal(pushHistory(h, [{ id: 'welcome', columns: 12, hidden: false }, { id: 'focus', columns: 6, hidden: false }]), h);
  assert.deepEqual(h.future, [s2]);

  h = redoHistory(h);
  assert.deepEqual(h.present, s2);
  assert.deepEqual(h.future, []);

  h = undoHistory(h);
  h = pushHistory(h, s3);
  assert.deepEqual(h.present, s3);
  assert.deepEqual(h.future, []);
  assert.deepEqual(h.past, [s0, s1]);

  // Reset clears both past and future
  const reset = resetHistory(s0);
  assert.deepEqual(reset, { past: [], present: s0, future: [] });

  // Cap at MAX_HOME_HISTORY (40) snapshots in past
  let capped = createHistory(0);
  for (let i = 1; i <= MAX_HOME_HISTORY + 12; i += 1) {
    capped = pushHistory(capped, i);
  }
  assert.equal(capped.present, MAX_HOME_HISTORY + 12);
  assert.equal(capped.past.length, MAX_HOME_HISTORY);
  assert.equal(capped.past[0], 12);
  assert.equal(capped.past.at(-1), MAX_HOME_HISTORY + 11);
});
