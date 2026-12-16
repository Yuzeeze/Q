import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';
import { normalizeDragBox, mapBoxToCanvasPixels } from '../src/features/pdf/crop.ts';
import { clampSplitWidth } from '../src/features/ai/splitBounds.ts';
import { chatSchema } from '../shared/ai.ts';

test('PDF crop math handles reverse drag, clamping, zoom, HiDPI and rejects tiny clicks', () => {
  // Reverse drag (bottom-right -> top-left) extending past stage bounds
  const rev = normalizeDragBox(300, 400, -20, 50, 600, 800);
  assert.deepEqual(rev, { x: 0, y: 50, w: 300, h: 350 });

  // HiDPI 2x canvas mapping (stage 600x800 CSS px -> canvas 1200x1600 backing px)
  const mapped = mapBoxToCanvasPixels({ x: 150, y: 200, w: 300, h: 400 }, 600, 800, 1200, 1600);
  assert.ok(mapped);
  assert.equal(mapped.sx, 300);
  assert.equal(mapped.sy, 400);
  assert.equal(mapped.sw, 600);
  assert.equal(mapped.sh, 800);
  assert.deepEqual(mapped.norm, { x: 0.25, y: 0.25, w: 0.5, h: 0.5 });

  // Tiny accidental drag (< 8px) is rejected
  assert.equal(mapBoxToCanvasPixels({ x: 10, y: 10, w: 4, h: 40 }, 600, 800, 1200, 1600), null);
});

test('split pane width clamping enforces min and max bounds', () => {
  assert.equal(clampSplitWidth(100, 300, 600), 300);
  assert.equal(clampSplitWidth(900, 300, 600), 600);
  assert.equal(clampSplitWidth(420.6, 300, 600), 421);
  assert.equal(clampSplitWidth(200, 320, 280), 320);
});

test('chatSchema strictly rejects local anchor metadata so paths never leak to AI', () => {
  const valid = chatSchema.safeParse({
    provider: 'chatgpt',
    model: 'gpt-6-luna',
    input: [{ role: 'user', content: '解释这一步' }],
  });
  assert.equal(valid.success, true);

  const leaked = chatSchema.safeParse({
    provider: 'chatgpt',
    model: 'gpt-6-luna',
    input: [{ role: 'user', content: '解释这一步' }],
    anchors: { '0': [{ kind: 'pdf', rootId: 'vault', path: 'secret.pdf', title: 'Secret' }] },
  });
  assert.equal(leaked.success, false);
});

test('course-level encrypted AI history supports summaries, course/source filtering, search, rename, and in-place update', { skip: process.platform !== 'win32' }, async (t) => {
  const host = '127.0.0.1:4551';
  const directory = await mkdtemp(join(tmpdir(), 'q-ai-course-'));
  const app = createApp({ dataDirectory: directory, hostForTests: host });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const post = (url: string, payload: object) => app.inject({
    method: 'POST',
    url: '/api/ai/' + url,
    headers: { host, origin: 'http://' + host },
    payload,
  });

  // Save key -> status returns non-plaintext accountId fingerprint
  await post('key', { provider: 'gemini', key: 'secret-gemini-key-12345' });
  const status1 = (await post('status', { provider: 'gemini' })).json();
  assert.equal(status1.status, 'connected');
  assert.match(status1.accountId, /^[0-9a-f]{16}$/);
  assert.ok(!status1.accountId.includes('secret'));

  // Save a legacy snapshot (without courseId/accountId/anchors)
  const legacyRes = await post('history', {
    action: 'save',
    chat: {
      provider: 'gemini',
      model: 'test-model',
      title: '旧版对话',
      input: [{ role: 'user', content: '旧问题' }, { role: 'assistant', content: '旧回答' }],
    },
  });
  assert.equal(legacyRes.statusCode, 200);
  const legacyId = legacyRes.json().id;

  // Save a course-scoped anchored conversation
  const anchor = {
    kind: 'pdf' as const,
    rootId: 'demo-root',
    path: 'linalg/ch2.pdf',
    title: '线性代数教材',
    page: 3,
    excerpt: '特征值分解定理',
    rect: { x: 0.1, y: 0.2, w: 0.5, h: 0.15 },
  };
  const courseRes = await post('history', {
    action: 'save',
    chat: {
      provider: 'gemini',
      model: 'test-model',
      title: '特征值推导',
      courseId: 'linear-algebra',
      courseName: '线性代数',
      accountId: status1.accountId,
      updatedAt: Date.now(),
      anchors: { '0': [anchor] },
      input: [{ role: 'user', content: '为什么特征向量线性无关？' }, { role: 'assistant', content: '因为不同特征值…' }],
    },
  });
  assert.equal(courseRes.statusCode, 200);
  const threadId = courseRes.json().id;

  // Update same thread in place with turn 2 (must not duplicate file)
  const updateRes = await post('history', {
    action: 'save',
    id: threadId,
    chat: {
      provider: 'gemini',
      model: 'test-model',
      title: '特征值推导',
      courseId: 'linear-algebra',
      courseName: '线性代数',
      accountId: status1.accountId,
      updatedAt: Date.now() + 1000,
      anchors: { '0': [anchor] },
      input: [
        { role: 'user', content: '为什么特征向量线性无关？' },
        { role: 'assistant', content: '因为不同特征值…' },
        { role: 'user', content: '举个 2x2 例子' },
        { role: 'assistant', content: '取对角矩阵即可。' },
      ],
    },
  });
  assert.equal(updateRes.statusCode, 200);
  assert.equal(updateRes.json().id, threadId);

  // Summaries: all vs course vs source vs query
  const all = (await post('history', { action: 'summaries', provider: 'gemini' })).json();
  assert.equal(all.length, 2);
  assert.equal(all.find((s: { id: string }) => s.id === legacyId)?.legacy, true);
  assert.equal(all.find((s: { id: string }) => s.id === threadId)?.turnCount, 2);

  // Encrypted index file must not contain plaintext titles or paths
  const rawIndex = await readFile(join(directory, 'ai', 'history', 'gemini', 'index.protected'));
  assert.equal(rawIndex.includes('特征值推导'), false);
  assert.equal(rawIndex.includes('linalg/ch2.pdf'), false);

  const byCourse = (await post('history', { action: 'summaries', provider: 'gemini', courseId: 'linear-algebra' })).json();
  assert.equal(byCourse.length, 1);
  assert.equal(byCourse[0].id, threadId);

  const bySource = (await post('history', { action: 'summaries', provider: 'gemini', source: { rootId: 'demo-root', path: 'linalg/ch2.pdf' } })).json();
  assert.equal(bySource.length, 1);
  assert.equal(bySource[0].id, threadId);

  const byQuery = (await post('history', { action: 'summaries', provider: 'gemini', query: '特征值分解' })).json();
  assert.equal(byQuery.length, 1);
  assert.equal(byQuery[0].id, threadId);

  // Rename thread
  const renameRes = await post('history', { action: 'rename', provider: 'gemini', id: threadId, title: '特征值与对角化精讲' });
  assert.equal(renameRes.statusCode, 200);
  const afterRename = (await post('history', { action: 'summaries', provider: 'gemini', query: '对角化精讲' })).json();
  assert.equal(afterRename.length, 1);
  assert.equal(afterRename[0].title, '特征值与对角化精讲');
});
