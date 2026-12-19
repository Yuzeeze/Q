import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { runnerCsp, runnerHtml } from '../server/pluginRunner.ts';
import { bundledPlugins } from '../src/features/plugins/bundled.ts';

const output = await build({
  configFile: false,
  build: {
    write: false,
    lib: { entry: 'src/features/plugins/runPlugin.ts', name: 'sandboxTest', formats: ['iife'] },
  },
});
const result = Array.isArray(output) ? output[0] : output;
if (!('output' in result)) throw new Error('Expected a single build');
const bundle = result.output[0].code;
const browser = await chromium.launch({ channel: 'msedge' });
try {
  const page = await browser.newPage();
  const origin = 'http://127.0.0.1:5173';
  let loads = 0;
  await page.route('**/*', async route => {
    if (route.request().url() === origin + '/plugin-runtime') {
      loads++;
      await delay(3500);
      return route.fulfill({ contentType: 'text/html', headers: { 'Content-Security-Policy': runnerCsp }, body: runnerHtml });
    }
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' });
  });
  await page.goto(origin);
  await page.addScriptTag({ content: bundle });
  const codes = ['today-pulse', 'hydration-break'].map(id => bundledPlugins.find(p => p.id === id)!.code);
  const lengths = await page.evaluate(async codes => {
    const { runPlugin } = (window as unknown as { sandboxTest: typeof import('../src/features/plugins/runPlugin.ts') }).sandboxTest;
    return Promise.all(codes.map(async code => (await runPlugin(code, { settings: {}, state: {} }, null)).view.length));
  }, codes);
  assert.equal(loads, 1);
  assert.ok(lengths.every(length => length > 0));
  console.log('Cold sandbox shared by both cards, view lengths', lengths);
} finally {
  await browser.close();
}
