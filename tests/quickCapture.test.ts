import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyQuickCapture } from '../shared/applyQuickCapture.ts';
import { emptyCourse, workspaceSchema } from '../shared/workspace.ts';
import {
  QUICK_CAPTURE_MAX_FOCUS_LABEL,
  QUICK_CAPTURE_MAX_FOCUS_MINUTES,
  QUICK_CAPTURE_MAX_MISTAKE_TEXT,
  QUICK_CAPTURE_MAX_NOTE_TEXT,
  QUICK_CAPTURE_MAX_REVIEW_TOPIC,
  QUICK_CAPTURE_MAX_TASK_TITLE,
  QUICK_CAPTURE_MIN_FOCUS_MINUTES,
  parseQuickCapture,
  resolveRelativeDate,
} from '../shared/quickCapture.ts';
import type { QuickCaptureCourse } from '../shared/quickCapture.ts';
import {
  curatedQuotes,
  pickDailyQuote,
  pickNextRandomQuote,
} from '../shared/curatedQuotes.ts';

const COURSES: readonly QuickCaptureCourse[] = [
  { id: 'linear-algebra', name: '线性代数' },
  { id: 'calculus', name: '微积分' },
  { id: 'cs50x', name: 'CS50x 计算机科学导论' },
  { id: 'cs61a', name: 'CS61A 程序结构' },
  { id: 'algo-en', name: 'Data Structures' },
];

// 2026-12-08 is a Tuesday (day = 2)
const NOW = new Date(2026, 11, 8, 15, 30, 0);

test('does not hijack normal search queries without a command prefix + whitespace', () => {
  for (const query of [
    '',
    '   ',
    '编程',
    '线性代数',
    'test',
    'teaching',
    'notes',
    'review',
    'math',
    'fox',
    'focus',
    't',
    'n',
    'r',
    'm',
    'f',
    'x 线性代数 任务',
    'T 线性代数 任务',
    'R 语言',
    'F 分布',
    'C 方向',
  ]) {
    assert.equal(parseQuickCapture(query, COURSES, NOW), null, `expected null for ${JSON.stringify(query)}`);
  }
});

test('resolves Chinese relative dates, weekdays, next-week weekdays, and strict ISO dates', () => {
  assert.equal(resolveRelativeDate('@今天', NOW), '2026-12-08');
  assert.equal(resolveRelativeDate('today', NOW), '2026-12-08');
  assert.equal(resolveRelativeDate('@明天', NOW), '2026-12-09');
  assert.equal(resolveRelativeDate('@tomorrow', NOW), '2026-12-09');
  assert.equal(resolveRelativeDate('@后天', NOW), '2026-12-10');
  assert.equal(resolveRelativeDate('@大后天', NOW), '2026-12-11');
  assert.equal(resolveRelativeDate('@下周', NOW), '2026-12-15');

  // From Tuesday 2026-12-08:
  assert.equal(resolveRelativeDate('@周三', NOW), '2026-12-09');
  assert.equal(resolveRelativeDate('@周五', NOW), '2026-12-11');
  assert.equal(resolveRelativeDate('@周六', NOW), '2026-12-12');
  assert.equal(resolveRelativeDate('@周日', NOW), '2026-12-13');
  assert.equal(resolveRelativeDate('@周天', NOW), '2026-12-13');
  assert.equal(resolveRelativeDate('@周一', NOW), '2026-12-14');
  // Same weekday wraps +7 days
  assert.equal(resolveRelativeDate('@周二', NOW), '2026-12-15');
  assert.equal(resolveRelativeDate('@星期四', NOW), '2026-12-10');
  // Next calendar week (Mon 2026-12-14 .. Sun 2026-12-20)
  assert.equal(resolveRelativeDate('@下周一', NOW), '2026-12-14');
  assert.equal(resolveRelativeDate('@下周五', NOW), '2026-12-18');
  assert.equal(resolveRelativeDate('@下周日', NOW), '2026-12-20');

  // ISO dates including leap-year validation
  assert.equal(resolveRelativeDate('@2026-12-31', NOW), '2026-12-31');
  assert.equal(resolveRelativeDate('@2024-02-29', NOW), '2024-02-29');
  assert.equal(resolveRelativeDate('@2025-02-29', NOW), null);
  assert.equal(resolveRelativeDate('@2026-02-30', NOW), null);
  assert.equal(resolveRelativeDate('@2026-13-01', NOW), null);
  assert.equal(resolveRelativeDate('@2026-1-5', NOW), null);
  assert.equal(resolveRelativeDate('@notadate', NOW), null);
  assert.equal(resolveRelativeDate('@今天', new Date(Number.NaN)), null);
});

test('parses task intent with fuzzy course match, quoted/multi-word course, and date extraction', () => {
  const exact = parseQuickCapture('t 线性代数 完成第三章习题 @明天', COURSES, NOW);
  assert.equal(exact?.kind, 'task');
  assert.equal(exact.ready, true);
  assert.equal(exact.course?.id, 'linear-algebra');
  assert.equal(exact.missingCourse, false);
  assert.equal(exact.title, '完成第三章习题');
  assert.equal(exact.dueAt, '2026-12-09');

  // Case-insensitive id/prefix match
  const prefix = parseQuickCapture('t cs50 pset4 内存调试 @2026-12-20', COURSES, NOW);
  assert.equal(prefix?.kind, 'task');
  assert.equal(prefix.ready, true);
  assert.equal(prefix.course?.id, 'cs50x');
  assert.equal(prefix.title, 'pset4 内存调试');
  assert.equal(prefix.dueAt, '2026-12-20');

  // Chinese subsequence match (线代 -> 线性代数)
  const subseq = parseQuickCapture('t 线代 复习特征值 @周五', COURSES, NOW);
  assert.equal(subseq?.kind, 'task');
  assert.equal(subseq.ready, true);
  assert.equal(subseq.course?.id, 'linear-algebra');
  assert.equal(subseq.dueAt, '2026-12-11');

  // Multi-word course name matched directly & via quotes
  const multiWord = parseQuickCapture('t Data Structures Implement heap @后天', COURSES, NOW);
  assert.equal(multiWord?.kind, 'task');
  assert.equal(multiWord.ready, true);
  assert.equal(multiWord.course?.id, 'algo-en');
  assert.equal(multiWord.title, 'Implement heap');
  assert.equal(multiWord.dueAt, '2026-12-10');

  const quoted = parseQuickCapture('t "CS61A 程序结构" 完成 Hog 项目', COURSES, NOW);
  assert.equal(quoted?.kind, 'task');
  assert.equal(quoted.ready, true);
  assert.equal(quoted.course?.id, 'cs61a');
  assert.equal(quoted.title, '完成 Hog 项目');
  assert.equal(quoted.dueAt, '');

  // Email addresses inside task titles are NOT treated as @date tokens
  const email = parseQuickCapture('t 微积分 发邮件给 ta@school.edu 问作业', COURSES, NOW);
  assert.equal(email?.kind, 'task');
  assert.equal(email.ready, true);
  assert.equal(email.title, '发邮件给 ta@school.edu 问作业');
  assert.equal(email.dueAt, '');

  // Invalid ISO calendar date produces clear error without throwing
  const badDate = parseQuickCapture('t 微积分 交作业 @2026-02-30', COURSES, NOW);
  assert.equal(badDate?.kind, 'task');
  assert.equal(badDate.ready, false);
  assert.equal(badDate.invalidDateToken, '@2026-02-30');
  assert.equal(badDate.dueAt, '');
});

test('returns missingCourse and candidate list when course is empty, unmatched, or ambiguous', () => {
  const empty = parseQuickCapture('t ', COURSES, NOW);
  assert.equal(empty?.kind, 'task');
  assert.equal(empty.ready, false);
  assert.equal(empty.missingCourse, true);
  assert.equal(empty.ambiguousCourse, false);
  assert.equal(empty.candidates.length, COURSES.length);

  const ambiguous = parseQuickCapture('t cs 写作业', COURSES, NOW);
  assert.equal(ambiguous?.kind, 'task');
  assert.equal(ambiguous.ready, false);
  assert.equal(ambiguous.missingCourse, true);
  assert.equal(ambiguous.ambiguousCourse, true);
  assert.deepEqual(ambiguous.candidates.map((c) => c.id), ['cs50x', 'cs61a']);

  const missing = parseQuickCapture('t 量子力学 做题', COURSES, NOW);
  assert.equal(missing?.kind, 'task');
  assert.equal(missing.ready, false);
  assert.equal(missing.missingCourse, true);
  assert.equal(missing.ambiguousCourse, false);
  assert.deepEqual(missing.candidates, []);
});

test('parses note, review, mistake, and focus intents and enforces bounds', () => {
  const note = parseQuickCapture(`n 微积分 第一行\n第二行 ${'字'.repeat(2100)}`, COURSES, NOW);
  assert.equal(note?.kind, 'note');
  assert.equal(note.ready, true);
  assert.equal(note.course?.id, 'calculus');
  assert.ok(note.text.includes('\n'));
  assert.equal(note.text.length, QUICK_CAPTURE_MAX_NOTE_TEXT);
  assert.equal(note.truncated, true);

  const longTask = parseQuickCapture(`t 微积分 ${'题'.repeat(180)}`, COURSES, NOW);
  assert.equal(longTask?.kind, 'task');
  assert.equal(longTask.title.length, QUICK_CAPTURE_MAX_TASK_TITLE);
  assert.equal(longTask.truncated, true);

  const review = parseQuickCapture(`r 正交矩阵性质 / ${'a'.repeat(250)}`, COURSES, NOW);
  assert.equal(review?.kind, 'review');
  assert.equal(review.ready, true);
  assert.equal(review.topic.length, QUICK_CAPTURE_MAX_REVIEW_TOPIC);
  assert.equal(review.truncated, true);

  const emptyReview = parseQuickCapture('r   ', COURSES, NOW);
  assert.equal(emptyReview?.kind, 'review');
  assert.equal(emptyReview.ready, false);

  const mistake = parseQuickCapture(`m 忘记检查分母为零 ${'x'.repeat(260)}`, COURSES, NOW);
  assert.equal(mistake?.kind, 'mistake');
  assert.equal(mistake.ready, true);
  assert.equal(mistake.text.length, QUICK_CAPTURE_MAX_MISTAKE_TEXT);
  assert.equal(mistake.truncated, true);

  const focusNormal = parseQuickCapture('f 45 线性代数证明', COURSES, NOW);
  assert.equal(focusNormal?.kind, 'focus');
  assert.equal(focusNormal.ready, true);
  assert.equal(focusNormal.minutes, 45);
  assert.equal(focusNormal.clamped, false);
  assert.equal(focusNormal.label, '线性代数证明');

  const focusSuffix = parseQuickCapture('f 30分钟', COURSES, NOW);
  assert.equal(focusSuffix?.kind, 'focus');
  assert.equal(focusSuffix.ready, true);
  assert.equal(focusSuffix.minutes, 30);
  assert.equal(focusSuffix.label, '');

  const focusLow = parseQuickCapture('f 0 速记', COURSES, NOW);
  assert.equal(focusLow?.kind, 'focus');
  assert.equal(focusLow.ready, true);
  assert.equal(focusLow.minutes, QUICK_CAPTURE_MIN_FOCUS_MINUTES);
  assert.equal(focusLow.clamped, true);

  const focusHigh = parseQuickCapture(`f 500 ${'长'.repeat(150)}`, COURSES, NOW);
  assert.equal(focusHigh?.kind, 'focus');
  assert.equal(focusHigh.ready, true);
  assert.equal(focusHigh.minutes, QUICK_CAPTURE_MAX_FOCUS_MINUTES);
  assert.equal(focusHigh.clamped, true);
  assert.equal(focusHigh.label.length, QUICK_CAPTURE_MAX_FOCUS_LABEL);
  assert.equal(focusHigh.truncated, true);

  const focusInvalid = parseQuickCapture('f abc 专注', COURSES, NOW);
  assert.equal(focusInvalid?.kind, 'focus');
  assert.equal(focusInvalid.ready, false);
});

test('curatedQuotes has 36+ authentic entries and pick helpers behave deterministically', () => {
  assert.ok(curatedQuotes.length >= 36);
  const uniqueTexts = new Set(curatedQuotes.map((q) => q.text));
  assert.equal(uniqueTexts.size, curatedQuotes.length);
  for (const item of curatedQuotes) {
    assert.ok(item.text.trim().length >= 6);
    assert.ok(item.author.trim().length >= 2);
  }

  assert.equal(pickDailyQuote([], '2026-12-08'), null);
  const d1 = pickDailyQuote(curatedQuotes, '2026-12-08');
  const d1Repeat = pickDailyQuote(curatedQuotes, '2026-12-08');
  const d2 = pickDailyQuote(curatedQuotes, '2026-12-09');
  assert.deepEqual(d1, d1Repeat);
  assert.ok(d1 && d2 && d1.index !== d2.index);

  // Consecutive cycle of length curatedQuotes.length visits every single quote once.
  const visited = new Set<number>();
  for (let i = 0; i < curatedQuotes.length; i += 1) {
    const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    const picked = pickDailyQuote(curatedQuotes, day);
    assert.ok(picked);
    visited.add(picked.index);
  }
  assert.equal(visited.size, curatedQuotes.length);

  // Non-ISO key fallback hashes cleanly without throwing.
  const customKey = pickDailyQuote(curatedQuotes, 'semester-2026-fall');
  assert.ok(customKey && customKey.index >= 0 && customKey.index < curatedQuotes.length);

  // pickNextRandomQuote guarantees different index when length > 1, including boundary rand outputs.
  assert.equal(pickNextRandomQuote([], 0), null);
  assert.deepEqual(pickNextRandomQuote(['only'], 0), { quote: 'only', index: 0 });
  const sample = ['a', 'b', 'c', 'd'];
  for (let current = 0; current < sample.length; current += 1) {
    for (const r of [-1, 0, 0.25, 0.5, 0.999999, 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const next = pickNextRandomQuote(sample, current, () => r);
      assert.ok(next);
      assert.notEqual(next.index, current);
      assert.equal(next.quote, sample[next.index]);
    }
  }
  const outOfRange = pickNextRandomQuote(sample, -1, () => 0.5);
  assert.ok(outOfRange && outOfRange.index >= 0 && outOfRange.index < sample.length);
});
test('quick capture commits validated records and only undoes unchanged entries', () => {
  const course = emptyCourse('linear-algebra', '线性代数');
  const workspace = workspaceSchema.parse({ schemaVersion: 1, activeCourseId: course.id, courses: [course] });
  const date = new Date(2026, 11, 9, 15, 30);
  const run = (query: string, id: string) => {
    const intent = parseQuickCapture(query, workspace.courses, date);
    assert.ok(intent?.ready);
    return applyQuickCapture(workspace, intent, date, id);
  };
  const task = run('t 线性代数 复习矩阵 @明天', 'task-1');
  const saved = workspaceSchema.parse(task.workspace);
  assert.equal(saved.courses[0].tasks[0].dueAt, '2026-12-10');
  assert.equal(task.undo(saved).courses[0].tasks.length, 0);
  saved.courses[0].tasks[0].status = 'done';
  assert.equal(task.undo(saved), saved);
  const note = run('n 线性代数 补复盘', 'review-1');
  assert.equal(note.workspace.courses[0].study.review, '- 15:30 补复盘');
  assert.equal(note.undo(note.workspace).courses[0].study.review, '');
  assert.equal(run('m 忘了转置', 'mistake-1').workspace.home.reviewItems?.[0].title, '忘了转置');
  assert.equal(run('f 15 读课件', 'focus-1').workspace.home.timer.durationSeconds, 900);
});
