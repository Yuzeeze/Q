import assert from 'node:assert/strict';
import test from 'node:test';
import { readChatStream } from '../src/features/ai/readChatStream.ts';
import {
  addCustomModels,
  loadCustomModels,
  loadReasoningChoices,
  loadSelectedModel,
  loadSelectedProvider,
  mergeModels,
  pickDefaultModel,
  removeCustomModel,
  resolvePreferredModel,
  saveReasoningChoice,
  saveSelectedModel,
  saveSelectedProvider,
} from '../src/features/ai/modelPreferences.ts';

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

test('model config persists provider, selected model per provider, and reasoning effort', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    },
  });
  try {
    assert.equal(loadSelectedProvider(), 'chatgpt');
    saveSelectedProvider('deepseek');
    assert.equal(loadSelectedProvider(), 'deepseek');

    saveSelectedModel('deepseek', 'deepseek-reasoner');
    saveSelectedModel('chatgpt', 'gpt-6-luna');
    assert.equal(loadSelectedModel('deepseek'), 'deepseek-reasoner');
    assert.equal(loadSelectedModel('chatgpt'), 'gpt-6-luna');
    assert.equal(loadSelectedModel('gemini'), '');

    const list = [
      { slug: 'deepseek-chat', displayName: 'DeepSeek Chat' },
      { slug: 'deepseek-reasoner', displayName: 'DeepSeek Reasoner' },
    ];
    assert.equal(resolvePreferredModel(list, loadSelectedModel('deepseek')), 'deepseek-reasoner');
    assert.equal(resolvePreferredModel(list, loadSelectedModel('deepseek'), 'deepseek-chat'), 'deepseek-chat');
    assert.equal(resolvePreferredModel(list, 'missing-model'), 'deepseek-chat');

    saveSelectedModel('deepseek', '');
    assert.equal(loadSelectedModel('deepseek'), '');
    assert.equal(loadSelectedModel('chatgpt'), 'gpt-6-luna');

    assert.deepEqual(loadReasoningChoices(), {});
    assert.deepEqual(saveReasoningChoice('gpt-6-luna', 'high'), { 'gpt-6-luna': 'high' });
    assert.deepEqual(loadReasoningChoices(), { 'gpt-6-luna': 'high' });
    // Clearing or passing an invalid effort removes the saved override for that model
    assert.deepEqual(saveReasoningChoice('gpt-6-luna', ''), {});
    assert.deepEqual(loadReasoningChoices(), {});

    // Corrupted or invalid entries are safely ignored
    values.set('q.ai.modelConfig.v1', '{"provider":"invalid","models":{"deepseek":"bad id","gemini":"gemini-2.5-pro"},"reasoningEfforts":{"gpt-6-luna":"bogus","gpt-5":"medium"}}');
    assert.equal(loadSelectedProvider(), 'chatgpt');
    assert.equal(loadSelectedModel('deepseek'), '');
    assert.equal(loadSelectedModel('gemini'), 'gemini-2.5-pro');
    assert.deepEqual(loadReasoningChoices(), { 'gpt-5': 'medium' });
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
