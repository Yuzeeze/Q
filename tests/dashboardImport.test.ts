import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dashboardEntryLimit } from '../shared/homeWidgets.ts';
import {
  parseAnnotationEntries,
  parseDashboardImport,
  parseDuoweiEntries,
  parseWechatEntries,
  webAddress,
} from '../shared/dashboardImport.ts';

test('parses .duowei schedules, rejects invalid shapes, and enforces date/path safety', () => {
  const entries = parseDuoweiEntries({
    fields: [
      { id: 'title', name: '任务' },
      { id: 'date', name: '截止日期' },
      { id: 'state', name: '状态', options: [{ id: 'closed', name: '已完成' }] },
      { id: 'notes', name: '备注' },
    ],
    records: [
      {
        id: 'row-1',
        values: { title: '复习矩阵', date: '2026-11-18', state: 'closed', notes: '重点看第 3 章' },
        notePath: '复习\\矩阵.md',
      },
      {
        id: 'row-2',
        values: { title: '非法日期与路径', date: '2026-02-30', state: 'open' },
        notePath: '../secret.md',
      },
      {
        id: 'row-3',
        values: { title: '' },
      },
    ],
  });

  assert.deepEqual(entries, [
    {
      id: 'row-1',
      title: '复习矩阵',
      body: '重点看第 3 章',
      at: '2026-11-18',
      status: '已完成',
      path: '复习/矩阵.md',
    },
    {
      id: 'row-2',
      title: '非法日期与路径',
      body: undefined,
      at: undefined,
      status: 'open',
      path: undefined,
    },
  ]);

  assert.throws(() => parseDuoweiEntries({ fields: [] }), /duowei/u);
});

test('parses Mobile Ink index.json, question-bank.json, and raw annotation JSON', () => {
  const indexEntries = parseAnnotationEntries({
    records: {
      rec1: {
        userNote: '特征向量不唯一',
        ocrText: 'Ax = λx',
        updatedAt: '2026-12-01T10:00:00Z',
        savedExcerpts: [{ sourcePath: '笔记/线代.md', title: '摘录' }],
      },
    },
  });
  assert.equal(indexEntries.length, 1);
  assert.equal(indexEntries[0].id, 'rec1');
  assert.equal(indexEntries[0].status, '批注');
  assert.equal(indexEntries[0].path, '笔记/线代.md');

  const questionEntries = parseAnnotationEntries({
    questions: {
      q1: {
        stem: '说明特征值',
        answer: '示例答案',
        review: { dueAt: 1_800_000_000_000, mastered: false },
        sources: [{ path: '../private.md' }],
      },
      q2: {
        stem: '说明正交矩阵',
        answer: 'Q^T Q = I',
        review: { dueAt: 1_800_000_100_000, mastered: true },
        sources: [{ path: '数学/正交.md' }],
      },
    },
  });
  assert.equal(questionEntries[0].status, '待复习');
  assert.equal(questionEntries[0].path, undefined);
  assert.equal(questionEntries[1].status, '已掌握');
  assert.equal(questionEntries[1].path, '数学/正交.md');

  const rawAnnotations = parseAnnotationEntries({
    sourcePath: '阅读/论文.md',
    annotations: [
      { id: 'a1', selectedText: '重要定理', note: '需证明', createdAt: '2026-12-02T08:00:00Z' },
    ],
  });
  assert.equal(rawAnnotations[0].status, '原文批注');
  assert.equal(rawAnnotations[0].path, '阅读/论文.md');

  assert.throws(() => parseAnnotationEntries({}), /Mobile Ink|批注中心/u);
});

test('parses WeChat2Ob message logs and WeChat .duowei inbox tables', () => {
  const msgEntries = parseWechatEntries({
    key: 'receipt1',
    message: {
      title: '今日学习',
      transcript: '语音转写内容',
      receivedAt: '2026-11-16T13:00:00Z',
      kind: '语音',
    },
    receipts: {
      'notes:a': { path: '收件箱/今天.md' },
    },
  });
  assert.deepEqual(msgEntries, [
    {
      id: 'receipt1',
      title: '今日学习',
      body: '语音转写内容',
      at: '2026-11-16T13:00:00.000Z',
      status: '语音',
      path: '收件箱/今天.md',
    },
  ]);

  const tableWechat = parseWechatEntries({
    fields: [
      { id: 'msg', name: '消息' },
      { id: 'ts', name: '时间', type: 'date' },
    ],
    records: [
      { id: 'w1', values: { msg: '转发文章摘要', ts: '2026-12-05' }, notePath: '收件箱/文章.md' },
    ],
  });
  assert.equal(tableWechat[0].title, '转发文章摘要');
  assert.equal(tableWechat[0].at, '2026-12-05');

  assert.throws(() => parseWechatEntries({ bogus: [] }), /WeChat2Ob/u);
});

test('parseDashboardImport handles multiple sources, descending sort, 120-entry cap, and malformed JSON', () => {
  assert.throws(
    () => parseDashboardImport('duowei', [{ name: 'bad.json', text: '{broken' }]),
    /bad\.json 的 JSON 格式无效/u,
  );
  assert.throws(
    () => parseDashboardImport('duowei', [{ name: 'arr.json', text: '[]' }]),
    /arr\.json 的 JSON 结构无效/u,
  );

  const manyRecords = Array.from({ length: dashboardEntryLimit + 30 }, (_, i) => ({
    id: `item-${i}`,
    values: {
      title: `任务 ${i}`,
      date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`,
    },
  }));

  const result = parseDashboardImport('duowei', [
    {
      name: 'a.duowei',
      text: JSON.stringify({
        fields: [{ id: 'title', name: '任务' }, { id: 'date', name: '日期' }],
        records: manyRecords,
      }),
    },
    {
      name: 'b.duowei',
      text: JSON.stringify({
        fields: [{ id: 'title', name: '任务' }, { id: 'date', name: '日期' }],
        records: [{ id: 'latest', values: { title: '最新任务', date: '2026-12-31' } }],
      }),
    },
  ]);

  assert.equal(result.total, dashboardEntryLimit + 31);
  assert.equal(result.entries.length, dashboardEntryLimit);
  assert.equal(result.entries[0].title, '最新任务');
  assert.equal(new Set(result.entries.map((e) => e.id)).size, dashboardEntryLimit);
});

test('webAddress enforces safe http/https URLs without credentials or control characters', () => {
  assert.equal(webAddress('https://example.com/feed.xml'), 'https://example.com/feed.xml');
  assert.equal(webAddress('/article/1', 'https://example.com/blog/'), 'https://example.com/article/1');
  assert.equal(webAddress('https://medium.com/@author/post'), 'https://medium.com/@author/post');

  assert.equal(webAddress('javascript:alert(1)'), undefined);
  assert.equal(webAddress('data:text/html,<script>'), undefined);
  assert.equal(webAddress('file:///etc/passwd'), undefined);
  assert.equal(webAddress('https://user:pass@example.com/'), undefined);
  assert.equal(webAddress('https://@example.com/'), undefined);
  assert.equal(webAddress('//@example.com/', 'https://example.com/'), undefined);
  assert.equal(webAddress('https:\\\\@example.com/'), undefined);
  assert.equal(webAddress('https://example.com/\nfoo'), undefined);
  assert.equal(webAddress(`https://example.com/${'a'.repeat(1600)}`), undefined);
});
