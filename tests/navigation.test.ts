import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyCourse } from '../shared/workspace.ts';
import { matchesCourse, readWorkspaceRoute, routeHref } from '../src/services/navigation.ts';

test('course routes round-trip and accept the previous address format', () => {
  assert.deepEqual(readWorkspaceRoute(''), { page: 'home' });
  assert.deepEqual(readWorkspaceRoute('#course'), { page: 'course' });
  assert.deepEqual(readWorkspaceRoute(routeHref({ page: 'course', id: 'cs50x' })), { page: 'course', id: 'cs50x' });
  assert.deepEqual(readWorkspaceRoute('#course/../other'), { page: 'home' });
  assert.deepEqual(readWorkspaceRoute('#course/%E6%95%B0%E5%AD%A6'), { page: 'home' });
});

test('sidebar and command palette match multiple terms across course and group names', () => {
  const course = emptyCourse('cs50x', 'CS50x', 'Harvard 计算机基础');
  assert.equal(matchesCourse(course, '编程 Harvard'), true);
  assert.equal(matchesCourse(course, 'cs50x 方向'), true);
  assert.equal(matchesCourse(course, 'cs50x 数学'), false);
  assert.equal(matchesCourse(course, '  '), true);
});
