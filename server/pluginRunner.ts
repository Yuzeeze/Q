import { createHash } from 'node:crypto';

// The sandbox receives only structured messages. User code is executed in a disposable worker.
const bridge = String.raw`
let parentOrigin = '';
const isLoopback = (o) => typeof o === 'string' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(o);
addEventListener('message', (event) => {
  if (parent === window || event.source !== parent) return;
  const message = event.data;
  if (message?.type === 'hello') {
    if (!isLoopback(event.origin)) return;
    parentOrigin = event.origin;
    parent.postMessage({ type: 'mlw-ready' }, parentOrigin);
    return;
  }
  if (!parentOrigin || event.origin !== parentOrigin) return;
  if (message?.type !== 'run' || typeof message.id !== 'string'
    || typeof message.code !== 'string' || message.code.length > 48000) return;

  let worker;
  let url;
  let timer;
  let finished = false;
  function reply(result) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    worker?.terminate();
    if (url) URL.revokeObjectURL(url);
    parent.postMessage({ type: 'mlw-result', id: message.id, ...result }, parentOrigin);
  }

  try {
    const source = "'use strict';\nconst run = async (input) => {\n" + message.code
      + "\n};\nself.onmessage = async (event) => self.postMessage(await run(event.data));";
    url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    worker = new Worker(url);
    worker.onerror = (event) => { event.preventDefault(); reply({ error: '插件执行失败。请检查导入的代码。' }); };
    worker.onmessageerror = () => reply({ error: '插件返回了无法传输的数据。' });
    worker.onmessage = (event) => {
      try {
        let nodes = 0;
        let chars = 0;
        const MAX_NODES = 4000;
        const MAX_CHARS = 120000;
        const MAX_DEPTH = 14;
        const check = (value, depth) => {
          if (depth > MAX_DEPTH || ++nodes > MAX_NODES) throw new Error('size');
          if (value === null || value === undefined) return;
          const kind = typeof value;
          if (kind === 'string') {
            chars += value.length + 2;
            if (chars > MAX_CHARS) throw new Error('size');
            return;
          }
          if (kind === 'number') {
            if (!Number.isFinite(value)) return;
            chars += 16;
            if (chars > MAX_CHARS) throw new Error('size');
            return;
          }
          if (kind === 'boolean') {
            chars += 5;
            if (chars > MAX_CHARS) throw new Error('size');
            return;
          }
          if (kind !== 'object') throw new Error('type');
          if (Array.isArray(value)) {
            if (value.length > MAX_NODES) throw new Error('size');
            for (let i = 0; i < value.length; i++) check(value[i], depth + 1);
            return;
          }
          const proto = Object.getPrototypeOf(value);
          if (proto !== Object.prototype && proto !== null) throw new Error('type');
          const keys = Object.keys(value);
          if (keys.length > MAX_NODES) throw new Error('size');
          for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new Error('key');
            chars += key.length + 4;
            if (chars > MAX_CHARS) throw new Error('size');
            check(value[key], depth + 1);
          }
        };
        check(event.data, 0);
        const serialized = JSON.stringify(event.data);
        if (!serialized || serialized.length > MAX_CHARS) throw new Error('size');
        reply({ result: JSON.parse(serialized) });
      } catch {
        reply({ error: '插件返回的数据无效或过大。' });
      }
    };
    timer = setTimeout(() => reply({ error: '插件执行超时，运行已终止。' }), 2000);
    worker.postMessage(message.input);
  } catch {
    reply({ error: '无法启动隔离插件。' });
  }
});
`;
const digest = createHash('sha256').update(bridge).digest('base64');

export const runnerCsp = "default-src 'none'; script-src 'sha256-" + digest
  + "'; worker-src blob:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; sandbox allow-scripts";
export const runnerHtml = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>插件沙箱</title><script>' + bridge + '</script></html>';
