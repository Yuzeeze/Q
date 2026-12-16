import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendReview, defaultHome } from '../shared/home.ts';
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
