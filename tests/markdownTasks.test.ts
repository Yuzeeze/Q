import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appendMarkdownTask,
  parseMarkdownTasks,
  updateMarkdownTaskStatus,
  updateMarkdownTaskTitle,
} from '../shared/markdownTasks.ts';

test('parses all task statuses, bullet styles, indentation, and inline due dates while skipping frontmatter and code fences', () => {
  const doc = [
    '\uFEFF---',
    'title: 任务清单',
    '- [ ] frontmatter-ignored',
    '---',
    '',
    '```markdown',
    '- [ ] inside-backtick-fence',
    '~~~',
    '- [/] still-inside-backtick-fence',
    '```',
    '',
    '~~~txt',
    '- [x] inside-tilde-fence',
    '~~~',
    '',
    '```ts',
    'const s = "```";',
    '- [ ] backtick-in-info-never-opens',
    '```',
    '',
    '- [ ] 预习第三章矩阵分解 📅 2026-12-10',
    '  * [/] 整理特征值例题 @2026-12-12',
    '\t+ [x] 完成课后练习 2026-12-08',
    '- [X] 大写完成标记',
    '- [ ] 无效日期保留文本 @2026-02-30',
    '- [ ]',
    '- [x]missing-space-not-a-task',
  ].join('\n');

  const tasks = parseMarkdownTasks(doc, 'notes/tasks.md');
  assert.deepEqual(
    tasks.map(({ id, path, line, title, status, dueAt }) => ({ id, path, line, title, status, dueAt })),
    [
      {
        id: 'notes/tasks.md#L21',
        path: 'notes/tasks.md',
        line: 21,
        title: '预习第三章矩阵分解',
        status: 'todo',
        dueAt: '2026-12-10',
      },
      {
        id: 'notes/tasks.md#L22',
        path: 'notes/tasks.md',
        line: 22,
        title: '整理特征值例题',
        status: 'doing',
        dueAt: '2026-12-12',
      },
      {
        id: 'notes/tasks.md#L23',
        path: 'notes/tasks.md',
        line: 23,
        title: '完成课后练习',
        status: 'done',
        dueAt: '2026-12-08',
      },
      {
        id: 'notes/tasks.md#L24',
        path: 'notes/tasks.md',
        line: 24,
        title: '大写完成标记',
        status: 'done',
        dueAt: undefined,
      },
      {
        id: 'notes/tasks.md#L25',
        path: 'notes/tasks.md',
        line: 25,
        title: '无效日期保留文本 @2026-02-30',
        status: 'todo',
        dueAt: undefined,
      },
    ],
  );
});

test('does not mistake a leading thematic break without closing delimiter for frontmatter', () => {
  const doc = [
    '---',
    '',
    '- [ ] thematic break above does not swallow tasks',
  ].join('\n');

  const tasks = parseMarkdownTasks(doc, 'a.md');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].line, 3);
  assert.equal(tasks[0].title, 'thematic break above does not swallow tasks');
});

test('updateMarkdownTaskStatus preserves UTF-8 BOM and mixed CRLF/LF byte-for-byte on every other line', () => {
  const original =
    '\uFEFF---\r\ntitle: 混排\n---\r\n\r\n- [ ] 第一项\r\n  * [/] 第二项\n\t+ [X] 第三项\r\n结尾无换行';

  const parsed = parseMarkdownTasks(original, 'mix.md');
  assert.equal(parsed.length, 3);

  // todo -> doing on line 5 (\r\n)
  const step1 = updateMarkdownTaskStatus(original, parsed[0].line, parsed[0].rawLine, 'doing');
  assert.equal(step1.ok, true);
  if (!step1.ok) throw new Error('expected ok');
  assert.equal(
    step1.content,
    '\uFEFF---\r\ntitle: 混排\n---\r\n\r\n- [/] 第一项\r\n  * [/] 第二项\n\t+ [X] 第三项\r\n结尾无换行',
  );

  // doing -> done on line 6 (\n)
  const parsed2 = parseMarkdownTasks(step1.content, 'mix.md');
  const step2 = updateMarkdownTaskStatus(step1.content, parsed2[1].line, parsed2[1].rawLine, 'done');
  assert.equal(step2.ok, true);
  if (!step2.ok) throw new Error('expected ok');
  assert.equal(
    step2.content,
    '\uFEFF---\r\ntitle: 混排\n---\r\n\r\n- [/] 第一项\r\n  * [x] 第二项\n\t+ [X] 第三项\r\n结尾无换行',
  );

  // done [X] -> todo [ ] on line 7 (\r\n), keeping trailing no-newline byte-identical
  const parsed3 = parseMarkdownTasks(step2.content, 'mix.md');
  const step3 = updateMarkdownTaskStatus(step2.content, parsed3[2].line, parsed3[2].rawLine, 'todo');
  assert.equal(step3.ok, true);
  if (!step3.ok) throw new Error('expected ok');
  assert.equal(
    step3.content,
    '\uFEFF---\r\ntitle: 混排\n---\r\n\r\n- [/] 第一项\r\n  * [x] 第二项\n\t+ [ ] 第三项\r\n结尾无换行',
  );
});

test('enforces stale-line and invalid-target guards for status and title updates', () => {
  const doc = '\uFEFF```md\n- [ ] code-task\n```\n- [ ] 原始任务\r\n正文';
  const [task] = parseMarkdownTasks(doc, 'guard.md');

  // Stale expectedRawLine
  assert.deepEqual(
    updateMarkdownTaskStatus(doc, task.line, '- [ ] 被外部修改', 'done'),
    { ok: false, reason: 'stale' },
  );
  // Out-of-bounds line (file truncated since read)
  assert.deepEqual(
    updateMarkdownTaskStatus(doc, 99, task.rawLine, 'done'),
    { ok: false, reason: 'stale' },
  );
  // Invalid line number
  assert.deepEqual(
    updateMarkdownTaskStatus(doc, 0, task.rawLine, 'done'),
    { ok: false, reason: 'invalid' },
  );
  // Line inside fenced code block
  assert.deepEqual(
    updateMarkdownTaskStatus(doc, 2, '- [ ] code-task', 'done'),
    { ok: false, reason: 'invalid' },
  );
  // Non-task line
  assert.deepEqual(
    updateMarkdownTaskStatus(doc, 5, '正文', 'done'),
    { ok: false, reason: 'invalid' },
  );

  // Title rename stale & invalid checks
  assert.deepEqual(
    updateMarkdownTaskTitle(doc, task.line, '- [ ] stale', '新标题'),
    { ok: false, reason: 'stale' },
  );
  assert.deepEqual(
    updateMarkdownTaskTitle(doc, task.line, task.rawLine, '   \n  '),
    { ok: false, reason: 'invalid' },
  );

  // Valid inline rename preserves BOM, line endings, indentation, bullet, and checkbox
  const mixedDoc = '\uFEFF前文\n  * [/]   旧标题\r\n后文\n';
  const [mixedTask] = parseMarkdownTasks(mixedDoc, 'rename.md');
  const renamed = updateMarkdownTaskTitle(mixedDoc, mixedTask.line, mixedTask.rawLine, '新标题\n去换行');
  assert.equal(renamed.ok, true);
  if (!renamed.ok) throw new Error('expected ok');
  assert.equal(renamed.content, '\uFEFF前文\n  * [/] 新标题 去换行\r\n后文\n');

  // Inline rename preserves existing due-date token unless nextTitle specifies a new valid date
  const dueDoc = '\uFEFF- [ ] 旧任务 📅 2026-12-10\r\n- [/] 另一个 @2026-12-12\n';
  const [dueA, dueB] = parseMarkdownTasks(dueDoc, 'due.md');
  const renamedKeepDue = updateMarkdownTaskTitle(dueDoc, dueA.line, dueA.rawLine, '重命名任务');
  assert.equal(renamedKeepDue.ok, true);
  if (!renamedKeepDue.ok) throw new Error('expected ok');
  assert.equal(renamedKeepDue.content, '\uFEFF- [ ] 重命名任务 📅 2026-12-10\r\n- [/] 另一个 @2026-12-12\n');

  const renamedReplaceDue = updateMarkdownTaskTitle(
    renamedKeepDue.content,
    dueB.line,
    dueB.rawLine,
    '改期任务 @2026-12-20',
  );
  assert.equal(renamedReplaceDue.ok, true);
  if (!renamedReplaceDue.ok) throw new Error('expected ok');
  assert.equal(renamedReplaceDue.content, '\uFEFF- [ ] 重命名任务 📅 2026-12-10\r\n- [/] 改期任务 @2026-12-20\n');
});

test('appendMarkdownTask uses dominant line ending and preserves BOM and trailing newline hygiene', () => {
  // Empty document
  const emptyRes = appendMarkdownTask('', '第一条任务');
  assert.deepEqual(emptyRes, { ok: true, content: '- [ ] 第一条任务\n' });

  // BOM-only document
  const bomOnly = appendMarkdownTask('\uFEFF', 'BOM 任务', 'doing', '2026-12-20');
  assert.deepEqual(bomOnly, { ok: true, content: '\uFEFF- [/] BOM 任务 📅 2026-12-20\n' });

  // CRLF-dominant document with trailing CRLF
  const crlfDoc = '\uFEFF# 清单\r\n- [ ] A\r\n- [x] B\r\n';
  const crlfRes = appendMarkdownTask(crlfDoc, 'C', 'done');
  assert.deepEqual(crlfRes, { ok: true, content: '\uFEFF# 清单\r\n- [ ] A\r\n- [x] B\r\n- [x] C\r\n' });

  // LF-dominant mixed document without trailing newline
  const lfNoTrailing = '# 清单\n- [ ] A\r\n- [ ] B\n末尾无换行';
  const lfRes = appendMarkdownTask(lfNoTrailing, '新任务', 'todo', '2026-12-25');
  assert.deepEqual(lfRes, {
    ok: true,
    content: '# 清单\n- [ ] A\r\n- [ ] B\n末尾无换行\n- [ ] 新任务 📅 2026-12-25',
  });

  // Invalid title / invalid due date rejected cleanly
  assert.deepEqual(appendMarkdownTask(crlfDoc, '   '), { ok: false, reason: 'invalid' });
  assert.deepEqual(appendMarkdownTask(crlfDoc, '合法', 'todo', '2026-02-30'), { ok: false, reason: 'invalid' });
});
