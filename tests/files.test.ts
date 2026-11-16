import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { EditorState } from '@codemirror/state';
import { createApp } from '../server/app.ts';
import { createResources } from '../server/resources.ts';
import { createRootStore } from '../server/roots.ts';
import { applyEditorChanges } from '../src/features/notes/editorText.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'mlw-file-tests-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'app-data');
  const allowed = join(root, 'allowed');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(allowed), mkdir(outside)]);
  const roots = createRootStore(data);
  const files = createResources(roots, data);
  return { data, allowed, outside, roots, files };
}

test('Markdown preserves UTF-8 BOM, mixed formatting and raw Markdown, with saved backup and conflict detection', async (t) => {
  const { data, allowed, roots, files } = await fixture(t);
  const initial = '---\r\ntitle: 笔记\n---\r\n\r\n[[双链]]\r\n![[图示.png]]\n';
  const file = join(allowed, 'example.md');
  const location = { rootId: 'test', path: 'example.md' };
  await writeFile(file, '\uFEFF' + initial);
  await roots.grant({ id: 'test', label: '测试目录', directory: allowed, writable: true });
  const original = await files.note(location);
  assert.equal(original.text, initial);
  assert.ok(original.obsidianUri.startsWith('obsidian://open?path='));
  const changed = initial.replace('笔记', '笔记 A');
  const saved = await files.saveNote(location, original.version, changed);
  assert.equal(await readFile(file, 'utf8'), '\uFEFF' + changed);
  assert.equal(await readFile(join(data, saved.backupFile), 'utf8'), '\uFEFF' + initial);
  await writeFile(file, '\uFEFF' + changed + '由外部应用改动\n');
  await assert.rejects(files.saveNote(location, saved.note.version, '覆盖尝试'), { code: 'note_conflict' });
  assert.equal(await readFile(file, 'utf8'), '\uFEFF' + changed + '由外部应用改动\n');
  assert.equal(await readFile(join(data, saved.backupFile), 'utf8'), '\uFEFF' + initial);
});

test('actual editor changes leave unrelated mixed line endings and frontmatter byte-preserved', () => {
  const original = '---\r\ntitle: 示例\n---\r\n原文\r\n[[双链]]\n';
  const state = EditorState.create({ doc: original });
  const normalized = state.doc.toString();
  const from = normalized.indexOf('原文');
  const transaction = state.update({ changes: { from, to: from + 2, insert: '修改\n多一行' } });
  const result = applyEditorChanges(original, transaction.changes);
  assert.equal(result, '---\r\ntitle: 示例\n---\r\n修改\r\n多一行\r\n[[双链]]\n');
  const second = transaction.state.update({ changes: [{ from: 0, to: 3, insert: '===' }, { from: transaction.state.doc.length, insert: '结尾' }] });
  assert.equal(applyEditorChanges(result, second.changes), result.replace('---', '===') + '结尾');
});

test('authorized root rejects traversal, junctions, hard links and writes to read-only roots', async (t) => {
  const { allowed, outside, roots, files } = await fixture(t);
  const secret = join(outside, 'outside.md');
  await writeFile(secret, 'private');
  await writeFile(join(allowed, 'readme.md'), 'public');
  await symlink(outside, join(allowed, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  await link(secret, join(allowed, 'hard.md'));
  const rootId = 'public';
  await roots.grant({ id: rootId, label: '只读测试目录', directory: allowed, writable: false });
  for (const path of ['../outside/outside.md', 'outside/../readme.md', 'C:/outside.md', 'readme.md:secret', 'hard.md']) {
    await assert.rejects(files.note({ rootId, path }), { code: 'invalid_file' });
  }
  await assert.rejects(files.note({ rootId, path: 'outside/outside.md' }), { code: 'symlink_denied' });
  const listing = await files.list({ rootId, folder: '', kind: 'markdown', search: 'readme' });
  assert.deepEqual(listing.files, [{ path: 'readme.md', kind: 'markdown' }]);
  const note = await files.note({ rootId, path: 'readme.md' });
  await assert.rejects(files.saveNote({ rootId, path: 'readme.md' }, note.version, 'new'), { code: 'read_only_root' });
  await roots.revoke(rootId);
  await assert.rejects(files.note({ rootId, path: 'readme.md' }), { code: 'root_not_granted' });
  assert.equal(await readFile(secret, 'utf8'), 'private');
  assert.equal(await readFile(join(allowed, 'readme.md'), 'utf8'), 'public');
});

test('demo file endpoints return Markdown and valid PDF data, missing file and write origins are checked', async (t) => {
  const { data, allowed } = await fixture(t);
  const host = '127.0.0.1:4173';
  const app = createApp({ dataDirectory: data, hostForTests: host });
  t.after(() => app.close());
  const headers = { host };
  const note = await app.inject({ url: '/api/note?' + new URLSearchParams({ rootId: 'demo', path: '线性代数.md' }), headers });
  assert.equal(note.statusCode, 200);
  assert.match(note.json().text, /\[\[向量空间\]\]/u);
  const pdf = await app.inject({ url: '/api/pdf?' + new URLSearchParams({ rootId: 'demo', path: '教材示例.pdf' }), headers });
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.headers['content-type'], 'application/pdf');
  assert.ok(pdf.rawPayload.subarray(0, 8).equals(Buffer.from('%PDF-1.4')));
  const missing = await app.inject({ url: '/api/pdf?rootId=demo&path=gone.pdf', headers });
  assert.equal(missing.statusCode, 404);
  const url = '/api/roots';
  const payload = { id: 'outside', label: '测试目录', directory: allowed, writable: true };
  assert.equal((await app.inject({ method: 'POST', url, headers: { host, origin: 'https://untrusted.test' }, payload })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url, headers: { host, origin: 'http://' + host }, payload })).statusCode, 200);
  const revoke = await app.inject({
    method: 'DELETE', url, headers: { host, origin: 'http://' + host, 'content-type': 'application/json' }, payload: JSON.stringify('outside'),
  });
  assert.equal(revoke.statusCode, 200);
  assert.equal(revoke.json().length, 1);
});

test('local picker fills scoped paths and Obsidian references without granting directories', async (t) => {
  const { data, allowed, outside, roots } = await fixture(t);
  const vault = await realpath(allowed);
  const outsidePath = await realpath(outside);
  await mkdir(join(vault, '.obsidian'));
  await mkdir(join(vault, '资料'));
  const note = join(vault, '资料', '带 空格的笔记.md');
  const pdf = join(vault, '资料', '资料.pdf');
  const outsideNote = join(outsidePath, 'private.md');
  await Promise.all([writeFile(note, '测试'), writeFile(pdf, '%PDF-1.4'), writeFile(outsideNote, 'private')]);
  await symlink(outsidePath, join(vault, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await roots.grant({ id: 'test', label: '测试目录', directory: vault, writable: false });
  const grantsBefore = await roots.list();
  const host = '127.0.0.1:4173';
  let picked: string | null = note;
  const choices: { kind: string; directory: string }[] = [];
  const app = createApp({ dataDirectory: data, hostForTests: host, chooseLocalPath: async (kind, directory) => {
    choices.push({ kind, directory });
    return picked;
  } });
  t.after(() => app.close());
  const url = '/api/local-picker';
  const headers = { host, origin: 'http://' + host };
  const pick = (kind: string, rootId?: string) => app.inject({ method: 'POST', url, headers, payload: { kind, rootId } });
  const untrusted = await app.inject({ method: 'POST', url, headers: { host, origin: 'https://other.test' }, payload: { kind: 'markdown' } });
  assert.equal(untrusted.statusCode, 403);
  assert.equal((await pick('anything-else')).statusCode, 400);
  assert.equal(choices.length, 0);

  assert.deepEqual((await pick('markdown', 'test')).json().selection,
    { kind: 'document', location: { rootId: 'test', path: '资料/带 空格的笔记.md' } });
  assert.deepEqual(choices[0], { kind: 'markdown', directory: vault });
  assert.deepEqual((await pick('obsidian-note')).json().selection, { kind: 'obsidian', vault: 'allowed', file: '资料/带 空格的笔记.md' });
  picked = pdf;
  assert.deepEqual((await pick('pdf')).json().selection, { kind: 'document', location: { rootId: 'test', path: '资料/资料.pdf' } });
  assert.equal((await pick('markdown')).statusCode, 400);
  assert.deepEqual((await pick('vscode-file')).json().selection, { kind: 'path', path: pdf });
  picked = vault;
  assert.deepEqual((await pick('obsidian-vault')).json().selection, { kind: 'obsidian', vault: 'allowed', file: '' });
  assert.deepEqual((await pick('vscode-folder')).json().selection, { kind: 'path', path: vault });
  picked = outsideNote;
  assert.equal((await pick('markdown')).json().code, 'root_not_granted');
  assert.equal((await pick('obsidian-note')).json().code, 'obsidian_vault_missing');
  picked = join(vault, 'linked', 'private.md');
  assert.equal((await pick('markdown')).json().code, 'symlink_denied');
  picked = outsidePath;
  assert.deepEqual((await pick('root-folder')).json().selection, { kind: 'path', path: outsidePath });
  picked = null;
  assert.deepEqual((await pick('markdown')).json(), { selection: null });
  assert.deepEqual(await roots.list(), grantsBefore);
  assert.equal(await readFile(note, 'utf8'), '测试');
});

test('invalid UTF-8 is readable only as a clear error and remains untouched', async (t) => {
  const { allowed, roots, files } = await fixture(t);
  await roots.grant({ id: 'sample', label: '测试目录', directory: allowed, writable: true });
  const file = join(allowed, 'bad.md');
  const bytes = Buffer.from([0xff, 0xc0, 0x00]);
  await writeFile(file, bytes);
  await assert.rejects(files.note({ rootId: 'sample', path: 'bad.md' }), { code: 'invalid_encoding' });
  assert.deepEqual(await readFile(file), bytes);
});
