import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultStudioState } from '../shared/studio.ts';
import { createStudioWrites } from '../src/features/studio/studioWrites.ts';
import { studioProtection } from '../server/studioProtection.ts';
import { protection } from '../server/chatgpt.ts';
import { readChatStream } from '../src/features/ai/readChatStream.ts';

test('a burst saves only first and latest per course, independent of the other course',async()=>{
  const gate=Promise.withResolvers<void>();
  const writes:string[]=[];
  const queue=createStudioWrites(async state=>{
    writes.push(state.courseId+state.viewport.x);
    await gate.promise;
  });
  const pending=[1,2,3,4].map(x=>queue.enqueue({...defaultStudioState('A'),viewport:{x,y:0}}));
  assert.equal(pending[1],pending[3]);
  const b=queue.enqueue({...defaultStudioState('B'),viewport:{x:7,y:0}});
  assert.deepEqual(writes,['A1','B7']);
  assert.equal(queue.pending('A'),pending[3]);
  gate.resolve();
  await Promise.all([...pending,b,queue.flush()]);
  assert.deepEqual(writes,['A1','B7','A4']);
  assert.equal(queue.busy,false);
});

test('a rejected write is visible and does not deadlock its successor',async()=>{
  let calls=0;
  const queue=createStudioWrites(async()=>{ if(++calls===1)throw Error('denied'); });
  const failed=queue.enqueue(defaultStudioState('A'));
  const recovery=queue.enqueue(defaultStudioState('A'));
  await assert.rejects(failed,/denied/);
  await recovery;
  assert.equal(calls,2);
  assert.equal(queue.busy,false);
});

test('legacy and reusable DPAPI workers read each other, restart and reject corruption',
  {skip:process.platform!=='win32',timeout:45000},async()=>{
  const worker=studioProtection();
  try {
    const text='测试 🧪\n'+ 'x'.repeat(16000);
    assert.equal(await worker.decrypt(Buffer.from(await protection.encrypt(text))),text);
    const ciphertext=await worker.encrypt(text);
    assert.equal(await protection.decrypt(ciphertext),text);
    worker.close();
    assert.equal(await worker.decrypt(Buffer.from(ciphertext)),text);
    await assert.rejects(worker.decrypt(Buffer.from('not a protected file')));
    const large='y'.repeat(1013760);
    assert.equal(await worker.decrypt(Buffer.from(await worker.encrypt(large))),large);
  } finally {worker.close();}
});

test('first complete AI delta arrives before another chunk or timer is required',async()=>{
  let input!:ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  const body=new ReadableStream<Uint8Array<ArrayBuffer>>({start(controller){ input=controller; }});
  const events:string[]=[];
  const result=readChatStream(body,text=>events.push(text));
  input.enqueue(new TextEncoder().encode('{"delta":"首字"}\n'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(events,['首字']);
  input.enqueue(new TextEncoder().encode('{"done":true,"text":"首字与结尾"}\n'));
  assert.equal(await result,'首字与结尾');
});
