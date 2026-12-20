import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendReview, defaultHome, homeSchema, REVIEW_ITEMS_LIMIT, REVIEW_ITEMS_WARN_AT, reviewCapacityNotice } from '../shared/home.ts';
import { headingAt } from '../src/features/notes/heading.ts';

test('review capacity preserves oldest entries and rejects the 301st record', () => {
  const make = (i:number) => ({id:'r'+i,kind:'review' as const,title:'Example',date:'2026-12-16'});
  const full = appendReview({...defaultHome,reviewItems:Array.from({length:299},(_,i)=>make(i))},make(299));
  assert.throws(()=>appendReview(full,make(300)), /上限/);
  assert.deepEqual(full.reviewItems?.[0],make(0));
  assert.deepEqual(full.reviewItems?.at(-1),make(299));
});

test('Markdown anchor follows the cursor section and skips fenced headings',()=>{
  const text='前言\n# 第一章\n## 第二节 ##\n~~~md\n# 示例\n~~~\n题目\n# 第三章';
  assert.equal(headingAt(text,0),undefined);
  assert.equal(headingAt(text,text.indexOf('第一章')),'第一章');
  assert.equal(headingAt(text,text.indexOf('题目')),'第二节');
  assert.equal(headingAt(text,text.length),'第三章');
});

test('capacity notice warns before the 300 cap and points at the Ctrl+K cleanup entry', () => {
  assert.equal(reviewCapacityNotice(0), undefined);
  assert.equal(reviewCapacityNotice(REVIEW_ITEMS_WARN_AT - 1), undefined);
  assert.match(reviewCapacityNotice(REVIEW_ITEMS_WARN_AT)!, /接近上限/);
  assert.match(reviewCapacityNotice(REVIEW_ITEMS_WARN_AT)!, /Ctrl\+K/);
  assert.match(reviewCapacityNotice(REVIEW_ITEMS_LIMIT)!, /已满/);
  assert.equal(REVIEW_ITEMS_LIMIT, 300);
});

test('web/free review records stay valid without an anchor and keep title + course for Ctrl+K search', () => {
  const record = { id: 'rev_web-1', kind: 'mistake' as const, title: '网页视频错题', date: '2026-12-20', courseId: 'course-1' };
  const home = appendReview(defaultHome, record);
  assert.deepEqual(home.reviewItems, [record]);
  const parsed = homeSchema.safeParse(home);
  assert.equal(parsed.success, true);
});

test('anchor schema still rejects fabricated web/free jumps and keeps pdf/markdown anchors', () => {
  const base = { id: 'rev_a1', kind: 'review' as const, title: '锚点记录', date: '2026-12-20' };
  for (const kind of ['web', 'free', 'card'] as const) {
    const fake = homeSchema.safeParse({ ...defaultHome, reviewItems: [{ ...base, anchor: {
      kind, location: { rootId: 'root', path: 'x.md' }, title: '伪造锚点',
    } }] });
    assert.equal(fake.success, false, `anchor kind ${kind} must stay rejected`);
  }
  const pdf = homeSchema.safeParse({ ...defaultHome, reviewItems: [{ ...base, anchor: {
    kind: 'pdf', location: { rootId: 'root', path: 'notes.pdf' }, title: '讲义', page: 7,
  } }] });
  assert.equal(pdf.success, true);
  const markdown = homeSchema.safeParse({ ...defaultHome, reviewItems: [{ ...base, anchor: {
    kind: 'markdown', location: { rootId: 'root', path: 'notes.md' }, title: '笔记', heading: '小结',
  } }] });
  assert.equal(markdown.success, true);
});

test('stored workspace schema keeps the 300-item cap for old-client compatibility', () => {
  const make = (i: number) => ({ id: 'r' + i, kind: 'review' as const, title: 'Example', date: '2026-12-16' });
  const atCap = homeSchema.safeParse({ ...defaultHome, reviewItems: Array.from({ length: 300 }, (_, i) => make(i)) });
  assert.equal(atCap.success, true);
  const overCap = homeSchema.safeParse({ ...defaultHome, reviewItems: Array.from({ length: 301 }, (_, i) => make(i)) });
  assert.equal(overCap.success, false);
});
