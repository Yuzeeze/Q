import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';
import {
  buildTemplatePrompt,
  DEFAULT_STUDIO_TEMPLATES,
  defaultStudioState,
  sanitizeCourseKey,
} from '../shared/studio.ts';

test('studio prompt builder includes quote, context and template instruction cleanly', () => {
  const prompt = buildTemplatePrompt(
    DEFAULT_STUDIO_TEMPLATES[2],
    {
      surface: 'markdown',
      title: '线性代数',
      quote: '\\(Ax = b\\)',
      contextSnippet: '设 A 为可逆矩阵，方程 Ax = b 有唯一解。',
    },
  );
  assert.ok(prompt.includes('【选中片段】'));
  assert.ok(prompt.includes('\\(Ax = b\\)'));
  assert.ok(prompt.includes('【所在段落/上下文】'));
  assert.ok(prompt.includes('解释选中部分为什么成立'));
  assert.equal(sanitizeCourseKey('linear/algebra?1'), 'linear_algebra_1');
});

test('studio endpoints encrypt cards & highlights with Windows DPAPI and reject invalid course IDs', { skip: process.platform !== 'win32' }, async (t) => {
  const host = '127.0.0.1:4552';
  const directory = await mkdtemp(join(tmpdir(), 'q-studio-'));
  const app = createApp({ dataDirectory: directory, hostForTests: host });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const post = (url: string, payload: object) => app.inject({
    method: 'POST',
    url: '/api/studio/' + url,
    headers: { host, origin: 'http://' + host },
    payload,
  });

  // Invalid courseId traversal rejected
  assert.equal((await post('load', { courseId: '../escape' })).statusCode, 400);

  // First load returns default state with built-in templates
  const initial = (await post('load', { courseId: 'linear-algebra' })).json();
  assert.equal(initial.courseId, 'linear-algebra');
  assert.ok(initial.templates.length >= 6);
  assert.deepEqual(initial.cards, []);

  // Save a state with a QA card and a sticky note card
  const state = defaultStudioState('linear-algebra');
  state.viewport = { x: -40, y: 20 };
  state.cards.push({
    id: 'card-1',
    kind: 'qa',
    provider: 'chatgpt',
    model: 'gpt-6-luna',
    templateId: 'tpl-why',
    title: '为什么成立 · 特征值',
    color: '#2F6798',
    source: {
      surface: 'markdown',
      rootId: 'demo',
      path: '线性代数.md',
      title: '线性代数',
      quote: '秘密摘录内容',
      contextSnippet: '上下文段落',
    },
    messages: [
      { role: 'user', content: '解释为什么成立' },
      { role: 'assistant', content: '因为 \\(A^4 = I\\)。' },
    ],
    frame: { x: 40, y: 30, w: 420, h: 360, z: 2, collapsed: false, open: true },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const saved = await post('save', { state });
  assert.equal(saved.statusCode, 200);

  // Encrypted file must NOT contain plaintext quotes or answers
  const rawDisk = await readFile(join(directory, 'ai', 'studio', 'linear-algebra.protected'));
  assert.equal(rawDisk.includes('秘密摘录内容'), false);
  assert.equal(rawDisk.includes('线性代数.md'), false);

  // Round-trip load returns exact state
  const reloaded = (await post('load', { courseId: 'linear-algebra' })).json();
  assert.deepEqual(reloaded, state);
});
