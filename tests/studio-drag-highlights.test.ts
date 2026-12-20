import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import { createApp } from '../server/app.ts';
import { defaultStudioState, type StudioCard } from '../shared/studio.ts';

const TEST_TIMEOUT = { timeout: 90_000 };

function makeCard(id: string, content: string): StudioCard {
  return {
    id,
    title: id === 'parent' ? '父卡片' : id === 'child-1' ? '子卡 1' : id === 'child-2' ? '子卡 2' : '拖动卡',
    kind: 'qa',
    provider: 'chatgpt',
    model: '',
    templateId: 'tpl-custom',
    color: '#0F766E',
    frame: { x: 28, y: 24, w: 460, h: 480, z: 3, open: true, collapsed: false },
    messages: [{ role: 'assistant', content }],
    createdAt: 1,
    updatedAt: 1,
    source: { surface: 'free', title: '拖拽测试', quote: '', contextSnippet: '' },
  };
}

async function twoFrames(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

async function dragBar(page: Page, cardId: string, dx: number, dy: number): Promise<void> {
  const bar = page.locator(`.studio-qa-window[data-studio-card="${cardId}"] .studio-window-bar`);
  const box = await bar.boundingBox();
  assert.ok(box);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const hitTitleBar = await page.evaluate(({ x, y, id }) => {
    const el = document.elementFromPoint(x, y);
    return !!el?.closest(`.studio-qa-window[data-studio-card="${id}"] .studio-window-bar .studio-title-text`);
  }, { x: cx, y: cy, id: cardId });
  assert.equal(hitTitleBar, true, `拖拽起点 (${cx}, ${cy}) 必须命中卡片 ${cardId} 的标题栏`);
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + dx, cy + dy, { steps: 12 });
  await page.mouse.up();
  await twoFrames(page);
}

test('拖拽其他卡片与父卡片自身时高亮 DOM 身份不变，子卡删除后高亮仍更新', TEST_TIMEOUT, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'q-studio-drag-'));
  const app = createApp({ dataDirectory: join(dir, 'data'), staticDirectory: resolve('dist'), deferBackgroundInit: true });
  let browser: Browser | undefined;
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 2880, height: 900 } });
    page.setDefaultTimeout(15_000);
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.route('**/api/ai/**', route => route.request().url().endsWith('/models')
      ? route.fulfill({ json: [] })
      : route.fulfill({ json: { status: 'disconnected' } }));

    const repeatedAnswer = '特征值分解核心结论：重复引用仍须独立保留锚点，公式为 $A^4 = I$。';
    const parent = makeCard('parent', repeatedAnswer);
    parent.messages = [{ role: 'assistant', content: repeatedAnswer }, { role: 'assistant', content: repeatedAnswer }];
    const textChild = makeCard('child-1', '文本锚点子卡回答');
    textChild.source = { surface: 'card', parentCardId: 'parent', title: '父卡片', quote: '特征值分解核心结论', contextSnippet: repeatedAnswer };
    textChild.frame = { ...textChild.frame, open: false, z: 1 };
    const formulaChild = makeCard('child-2', '公式锚点子卡回答');
    formulaChild.source = { surface: 'card', parentCardId: 'parent', title: '父卡片', quote: '$A^4 = I$', contextSnippet: repeatedAnswer };
    formulaChild.frame = { ...formulaChild.frame, open: false, z: 2 };
    const dragme = makeCard('dragme', '无关自由卡片');
    dragme.frame = { ...dragme.frame, x: 600, y: 24, z: 4 };

    await page.route('**/api/studio/load', route => {
      const state = defaultStudioState(String(route.request().postDataJSON()?.courseId ?? 'linear_algebra'));
      state.cards = [parent, textChild, formulaChild, dragme];
      return route.fulfill({ json: state });
    });
    await page.goto(address);
    await page.getByRole('heading', { name: '习惯打卡' }).waitFor();
    await page.getByRole('navigation', { name: '课程列表' }).getByRole('link', { name: '线性代数', exact: true }).click();
    await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor();
    await page.getByRole('button', { name: '精读画布', exact: true }).first().click();
    await page.locator('.studio-shell').waitFor();
    const thread = page.locator('.studio-qa-window[data-studio-card="parent"] .studio-qa-thread');
    await thread.locator('mark.studio-mark').nth(1).waitFor({ state: 'attached' });
    await thread.locator('.katex.studio-mark-katex').nth(1).waitFor({ state: 'attached' });
    await twoFrames(page);

    const counts = () => thread.evaluate(el => ({
      text: el.querySelectorAll('mark.studio-mark').length,
      formula: el.querySelectorAll('.katex.studio-mark-katex').length,
    }));
    assert.deepEqual(await counts(), { text: 2, formula: 2 });
    await page.evaluate(() => {
      const host = document.querySelector('.studio-qa-window[data-studio-card="parent"] .studio-qa-thread')!;
      (window as unknown as Record<string, unknown>).__marks =
        Array.from(host.querySelectorAll('mark.studio-mark, .katex.studio-mark-katex'));
    });

    await dragBar(page, 'dragme', 120, 60);
    assert.equal(await page.locator('[data-studio-card="dragme"]').evaluate(el => el.style.left), '720px',
      '拖拽必须真实触发逐帧卡片更新');
    assert.equal(await page.locator('[data-studio-card="parent"]').evaluate(el => el.style.left), '28px',
      '父卡片拖拽前 left 应为初始 28px');
    await dragBar(page, 'parent', 40, 30);
    assert.equal(await page.locator('[data-studio-card="parent"]').evaluate(el => el.style.left), '68px',
      '父卡片拖拽后 left 应从 28px 移动 40px 到 68px');

    const intact = await page.evaluate(() => {
      const marks = (window as unknown as { __marks: Element[] }).__marks;
      const host = document.querySelector('.studio-qa-window[data-studio-card="parent"] .studio-qa-thread')!;
      const current = Array.from(host.querySelectorAll('mark.studio-mark, .katex.studio-mark-katex'));
      return marks.length === current.length && marks.every((mark, i) => mark === current[i] && mark.isConnected);
    });
    assert.equal(intact, true, '拖拽期间父卡片高亮 DOM 被重建');
    assert.deepEqual(await counts(), { text: 2, formula: 2 });

    await page.evaluate(() => { window.confirm = () => true; });
    await page.getByRole('tab', { name: /卡片/ }).click();
    await page.getByRole('button', { name: '删除卡片 子卡 1', exact: true }).click();
    await page.waitForFunction(() => {
      const host = document.querySelector('.studio-qa-window[data-studio-card="parent"] .studio-qa-thread');
      return host && host.querySelectorAll('mark.studio-mark').length === 0;
    });
    assert.deepEqual(await counts(), { text: 0, formula: 2 });
    assert.deepEqual(pageErrors, []);
  } finally {
    try {
      if (browser) await browser.close();
    } finally {
      try {
        await app.close();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }
});