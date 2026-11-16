import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultAppearance } from '../shared/appearance.ts';
import { defaultHome, finishFocus, focusRemaining, homeSchema, localDay, recordDay, streak } from '../shared/home.ts';
import { emptyCourse, workspaceSchema } from '../shared/workspace.ts';
import { appearanceVariables, contrast } from '../src/features/settings/appearanceStyle.ts';

test('old workspace configuration opens with presentation and home defaults', () => {
  const { navigationPath: previousPath, ...legacyCourse } = emptyCourse('linear-algebra', '线性代数');
  assert.deepEqual(previousPath, ['数学基础']);
  const legacy = { schemaVersion: 1, activeCourseId: legacyCourse.id, courses: [legacyCourse] };
  const valid = workspaceSchema.parse(legacy);
  assert.deepEqual(valid.courses[0].navigationPath, ['数学基础']);
  assert.deepEqual(valid.appearance, defaultAppearance);
  assert.deepEqual(valid.home, defaultHome);
  valid.courses[0].navigationPath = [];
  assert.deepEqual(workspaceSchema.parse(valid).courses[0].navigationPath, []);
  valid.courses[0].navigationPath = ['非法/层级'];
  assert.equal(workspaceSchema.safeParse(valid).success, false);
});

test('home validates habit references and calculates its streak from real local dates', () => {
  const now = new Date(2026, 10, 16, 12);
  const home = structuredClone(defaultHome);
  home.checkIns = recordDay(home.checkIns, '2026-11-14', ['read']);
  home.checkIns = recordDay(home.checkIns, '2026-11-15', ['practice']);
  assert.equal(streak(home, now), 2);
  home.checkIns = recordDay(home.checkIns, localDay(now), ['review']);
  assert.equal(streak(home, now), 3);
  assert.equal(homeSchema.safeParse(home).success, true);
  home.checkIns = recordDay(home.checkIns, localDay(now), ['missing']);
  assert.equal(homeSchema.safeParse(home).success, false);
});

test('focus completion uses the saved deadline and counts each focus session once', () => {
  const home = structuredClone(defaultHome);
  const end = new Date(2026, 10, 16, 12).getTime();
  home.timer = { ...home.timer, deadline: end, label: '复习' };
  assert.equal(focusRemaining(home.timer, end - 35_100), 36);
  assert.equal(finishFocus(home, end - 1), home);
  const completed = finishFocus(home, end + 1000);
  assert.equal(completed.focusHistory['2026-11-16'], 1);
  assert.equal(finishFocus(completed, end + 1000), completed);
  assert.equal(completed.timer.seconds, 0);
  const breakTimer = { ...completed, timer: { ...completed.timer, mode: 'short' as const, deadline: end } };
  assert.deepEqual(finishFocus(breakTimer, end + 1000).focusHistory, completed.focusHistory);
});

test('appearance text and buttons retain contrast on custom light and dark colors', () => {
  for (const background of ['#f6f5f1', '#13151a', '#777777', '#787878', '#ff0000', '#003911']) {
    const variables = appearanceVariables({ ...defaultAppearance, background, accent: background });
    for (const color of [variables['--text'], variables['--muted'], variables['--accent'], variables['--danger']]) {
      for (const surface of ['--canvas', '--surface', '--sidebar', '--input', '--accent-soft'] as const) {
        assert.ok(contrast(color, variables[surface]) >= 4.5, color + ' on ' + variables[surface]);
      }
    }
    assert.ok(contrast(variables['--primary'], variables['--primary-text']) >= 4.5);
  }
});
