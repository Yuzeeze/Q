import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewAnchorFor, studioDocKey } from '../src/features/studio/studioDocuments.ts';

test('review anchors keep bounded local document references and exclude unrelated sources', () => {
  const pdf = {
    surface: 'pdf' as const, rootId: 'root', path: 'notes.pdf', page: 7,
    title: '题'.repeat(200), quote: '解'.repeat(250), contextSnippet: 'not included',
  };
  assert.deepEqual(reviewAnchorFor(pdf), {
    kind: 'pdf', location: { rootId: 'root', path: 'notes.pdf' }, page: 7,
    title: '题'.repeat(160), excerpt: '解'.repeat(220),
  });
  assert.equal(reviewAnchorFor({ ...pdf, path: undefined }), undefined);
  for (const surface of ['web', 'card', 'free'] as const) {
    assert.equal(reviewAnchorFor({ ...pdf, surface }), undefined);
  }
  assert.deepEqual(reviewAnchorFor({ ...pdf, surface: 'markdown', page: undefined, heading: '小结', quote: '' }), {
    kind: 'markdown', location: { rootId: 'root', path: 'notes.pdf' }, title: '题'.repeat(160), heading: '小结',
  });
  assert.equal(studioDocKey({ ...pdf, kind: 'pdf' }), 'pdf:root/notes.pdf');
  assert.equal(studioDocKey({ kind: 'web', resourceId: 'lesson', title: '课', url: 'https://example.org' }), 'web:lesson');
});
