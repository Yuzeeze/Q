import assert from 'node:assert/strict';
import test from 'node:test';
import { readChatStream } from '../src/features/ai/readChatStream.ts';
import { addCustomModels, mergeModels, pickDefaultModel, removeCustomModel, loadCustomModels } from '../src/features/ai/modelPreferences.ts';

test('model preferences preserve provider isolation, existing storage key and model priority', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map([['q.ai.customModels.v1', '{"gemini":["existing"]}']]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: values.get.bind(values), setItem: values.set.bind(values) },
  });
  try {
    const result = addCustomModels('deepseek', 'a,a，deepseek-chat;bad id');
    assert.deepEqual(result.invalid, ['bad id']);
    assert.deepEqual(result.added, ['a', 'deepseek-chat']);
    const models = mergeModels([{ slug: 'a', displayName: 'A' }], result.customModels);
    assert.equal(models.length, 2);
    assert.equal(pickDefaultModel(models), 'deepseek-chat');
    assert.deepEqual(removeCustomModel('deepseek', 'a'), ['deepseek-chat']);
    assert.deepEqual(loadCustomModels('gemini'), ['existing']);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('chat handles split UTF-8, reports cumulative text and closes on completion', async () => {
  const bytes = new TextEncoder().encode('{"delta":"学"}\n{"delta":"习"}\n');
  let closed = false;
  let finish!: () => void;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(bytes.slice(0, 12));
      controller.enqueue(bytes.slice(12));
      finish = () => controller.enqueue(new TextEncoder().encode('{"done":true,"text":"学习！"}\n'));
    },
    cancel() { closed = true; },
  });
  const updates: string[] = [];
  assert.equal(await readChatStream(stream, text => { updates.push(text); finish(); }), '学习！');
  assert.deepEqual(updates, ['学习']);
  assert.equal(closed, true);
});

test('chat propagates server errors, interruption and abort', async () => {
  const read = (text: string) => readChatStream(new Response(text).body!, () => {});
  await assert.rejects(read('{"error":"拒绝","code":"403"}\n'), /拒绝 \(403\)/);
  await assert.rejects(read('{"delta":"partial"}\n'), /回答中断/);
  const aborted = new ReadableStream({ start(c) { c.error(new DOMException('stop', 'AbortError')); } });
  await assert.rejects(readChatStream(aborted, () => {}), { name: 'AbortError' });
});
