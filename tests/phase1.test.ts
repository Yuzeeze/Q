import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createApp } from '../server/app.ts';
import { createResources } from '../server/resources.ts';
import { createRootStore } from '../server/roots.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'mlw-phase1-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'app-data');
  const allowed = join(root, 'allowed');
  const linkedTarget = join(root, 'linked-target');
  await Promise.all([mkdir(allowed), mkdir(linkedTarget)]);
  return { root, data, allowed, linkedTarget };
}

// Valid 1x1 PNG bytes
const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z8AAAAASUVORK5CYII=',
  'base64',
);

test('followLinks opt-in supports Windows junctions, prevents loops, and keeps links intact on save', async (t) => {
  const { data, allowed, linkedTarget } = await fixture(t);
  await writeFile(join(linkedTarget, 'chapter.md'), '# 矩阵\n原始内容\n');
  await symlink(linkedTarget, join(allowed, 'books'), process.platform === 'win32' ? 'junction' : 'dir');
  // Circular junction back into allowed to verify loop guard
  await symlink(allowed, join(linkedTarget, 'loop-back'), process.platform === 'win32' ? 'junction' : 'dir');
  // Junction pointing at app data dir must still be blocked
  await mkdir(data, { recursive: true });
  await symlink(data, join(allowed, 'app-secret'), process.platform === 'win32' ? 'junction' : 'dir');

  const roots = createRootStore(data);
  const files = createResources(roots, data);
  await roots.grant({ id: 'linked-root', label: '联接库', directory: allowed, writable: true, followLinks: true });

  const listing = await files.list({ rootId: 'linked-root', folder: '', kind: 'all', search: '' });
  assert.deepEqual(listing.files, [{ path: 'books/chapter.md', kind: 'markdown' }]);

  const loaded = await files.note({ rootId: 'linked-root', path: 'books/chapter.md' });
  assert.match(loaded.text, /原始内容/u);

  const saved = await files.saveNote({ rootId: 'linked-root', path: 'books/chapter.md' }, loaded.version, '# 矩阵\n已更新\n');
  assert.match(saved.note.text, /已更新/u);
  assert.equal(await readFile(join(linkedTarget, 'chapter.md'), 'utf8'), '# 矩阵\n已更新\n');
  assert.equal((await lstat(join(allowed, 'books'))).isSymbolicLink(), true);

  await assert.rejects(files.note({ rootId: 'linked-root', path: 'app-secret/workspace.json' }), { code: 'invalid_file' });
  await writeFile(join(data, 'trap.md'), 'secret');
  await assert.rejects(files.note({ rootId: 'linked-root', path: 'app-secret/trap.md' }), { code: 'path_escape' });
});

test('note creation, image asset upload/read, and HTTP Range media streaming work safely', async (t) => {
  const { data, allowed } = await fixture(t);
  const host = '127.0.0.1:4173';
  const trusted = { host, origin: 'http://' + host };
  const app = createApp({ dataDirectory: data, hostForTests: host });
  t.after(() => app.close());

  const grantRes = await app.inject({
    method: 'POST', url: '/api/roots', headers: trusted,
    payload: { id: 'course-dir', label: '课程目录', directory: allowed, writable: true, followLinks: false },
  });
  assert.equal(grantRes.statusCode, 200);

  // Create new note in nested folder
  const created = await app.inject({
    method: 'POST', url: '/api/note', headers: trusted,
    payload: { rootId: 'course-dir', path: 'week1/lec01.md', text: '# Lecture 1\n' },
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.json().text, '# Lecture 1\n');

  // Duplicate note must fail with 409
  const dup = await app.inject({
    method: 'POST', url: '/api/note', headers: trusted,
    payload: { rootId: 'course-dir', path: 'week1/lec01.md', text: 'overwrite' },
  });
  assert.equal(dup.statusCode, 409);

  // Upload valid PNG asset
  const uploaded = await app.inject({
    method: 'POST', url: '/api/note-asset', headers: trusted,
    payload: { rootId: 'course-dir', notePath: 'week1/lec01.md', mimeType: 'image/png', dataBase64: tinyPng.toString('base64') },
  });
  assert.equal(uploaded.statusCode, 200);
  const { relativePath } = uploaded.json() as { relativePath: string };
  assert.match(relativePath, /^assets\/\d{8}-\d{6}-[0-9a-f]{4}\.png$/u);

  // Read back via relative path and bare Obsidian embed syntax
  const bareName = relativePath.split('/').at(-1)!;
  const fetched = await app.inject({
    url: '/api/note-asset?' + new URLSearchParams({ rootId: 'course-dir', notePath: 'week1/lec01.md', ref: '![[' + bareName + ']]' }),
    headers: { host },
  });
  assert.equal(fetched.statusCode, 200);
  assert.equal(fetched.headers['content-type'], 'image/png');
  assert.deepEqual(fetched.rawPayload, tinyPng);

  // Reject fake PNG (SVG payload disguised as image/png)
  const fakePng = await app.inject({
    method: 'POST', url: '/api/note-asset', headers: trusted,
    payload: { rootId: 'course-dir', notePath: 'week1/lec01.md', mimeType: 'image/png', dataBase64: Buffer.from('<svg></svg>').toString('base64') },
  });
  assert.equal(fakePng.statusCode, 415);

  // HTTP Range 206 on demo PDF
  const ranged = await app.inject({
    url: '/api/pdf?' + new URLSearchParams({ rootId: 'demo', path: '教材示例.pdf' }),
    headers: { host, range: 'bytes=0-15' },
  });
  assert.equal(ranged.statusCode, 206);
  assert.equal(ranged.headers['accept-ranges'], 'bytes');
  assert.match(String(ranged.headers['content-range']), /^bytes 0-15\/\d+$/u);
  assert.equal(ranged.rawPayload.length, 16);
  assert.equal(ranged.rawPayload.subarray(0, 5).toString('ascii'), '%PDF-');

  // PATCH pdf-position concurrently without conflict
  await app.inject({ url: '/api/workspace', headers: { host } });
  const patches = await Promise.all([
    app.inject({ method: 'PATCH', url: '/api/workspace/pdf-position', headers: trusted, payload: { rootId: 'demo', path: '教材示例.pdf', page: 2, zoom: 1.25 } }),
    app.inject({ method: 'PATCH', url: '/api/workspace/pdf-position', headers: trusted, payload: { rootId: 'demo', path: '教材示例.pdf', page: 3, zoom: 1.5 } }),
  ]);
  assert.deepEqual(patches.map((r) => r.statusCode), [200, 200]);
});

test('AI store isolates API keys, validates URLs, and streams course chat with traceable anchors', async (t) => {
  const { data } = await fixture(t);
  const mockAi = createServer((req, res) => {
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '特征向量满足 ' } }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '$Av=\\lambda v$。' } }] }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mockAi.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => mockAi.close());
  const mockPort = (mockAi.address() as { port: number }).port;

  const host = '127.0.0.1:4173';
  const trusted = { host, origin: 'http://' + host };
  const app = createApp({ dataDirectory: data, hostForTests: host });
  t.after(() => app.close());

  // Reject non-loopback plain HTTP SSRF target
  const badUrl = await app.inject({
    method: 'POST', url: '/api/ai/providers', headers: trusted,
    payload: { id: 'bad', name: 'Bad', baseUrl: 'http://192.168.1.10/v1', model: 'x', apiKey: 'sk-test' },
  });
  assert.equal(badUrl.statusCode, 400);

  // Save valid loopback mock provider with secret key
  const secretKey = 'sk-super-secret-123456';
  const saved = await app.inject({
    method: 'POST', url: '/api/ai/providers', headers: trusted,
    payload: { id: 'local-mock', name: 'Mock AI', baseUrl: `http://127.0.0.1:${mockPort}/v1`, model: 'mock-1', apiKey: secretKey },
  });
  assert.equal(saved.statusCode, 200);
  const providers = saved.json() as { id: string; hasKey: boolean; keyHint: string }[];
  assert.equal(providers[0].hasKey, true);
  assert.equal(JSON.stringify(providers).includes(secretKey), false);

  // Stream chat with explicit SourceAnchor
  const chatRes = await app.inject({
    method: 'POST', url: '/api/ai/chat', headers: trusted,
    payload: {
      providerId: 'local-mock',
      courseId: 'linear-algebra',
      courseName: '线性代数',
      courseRole: '严谨推导',
      userMessage: '解释特征向量定义',
      skillLabel: '解释这一步',
      skillInstruction: '逐步拆解',
      scope: 'selection',
      contextText: 'Av = lambda v',
      anchor: { kind: 'pdf', rootId: 'demo', path: '教材示例.pdf', title: '教材示例', page: 2, section: '特征值', quote: 'Av = lambda v' },
    },
  });
  assert.equal(chatRes.statusCode, 200);
  assert.match(chatRes.body, /event: delta/u);
  assert.match(chatRes.body, /特征向量满足/u);
  assert.match(chatRes.body, /event: done/u);

  // Persisted course chat keeps SourceAnchor and does not leak key
  const history = await app.inject({ url: '/api/ai/chats?courseId=linear-algebra', headers: { host } });
  assert.equal(history.statusCode, 200);
  const chat = history.json() as { messages: { role: string; content: string; anchor?: { page: number } }[] };
  assert.equal(chat.messages.length, 2);
  assert.equal(chat.messages[1].content, '特征向量满足 $Av=\\lambda v$。');
  assert.equal(chat.messages[1].anchor?.page, 2);
});
