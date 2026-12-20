import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import { createApp } from '../server/app.ts';
import { defaultStudioState, type StudioCard } from '../shared/studio.ts';

const TEST_TIMEOUT = { timeout: 90_000 };

function makeCard(id: string, messages: StudioCard['messages']): StudioCard {
  return {
    id,
    title: id === 'parent' ? '父卡片' : id === 'child-1' ? '子卡 1' : id === 'child-2' ? '子卡 2' : '长对话',
    kind: 'qa',
    provider: 'chatgpt',
    model: '',
    templateId: 'tpl-custom',
    color: '#0F766E',
    frame: { x: 28, y: 24, w: 460, h: 480, z: 3, open: true, collapsed: false },
    messages,
    createdAt: 1,
    updatedAt: 1,
    source: { surface: 'free', title: '渲染测试', quote: '', contextSnippet: '' },
  };
}

function longConversation(): StudioCard {
  const messages = Array.from({ length: 40 }, (_, i): StudioCard['messages'][number] => {
    const matrix = `\\begin{pmatrix} ${i + 1} & 2 & 3 & 4 \\\\ 5 & 6 & 7 & 8 \\\\ 9 & 10 & 11 & 12 \\\\ 13 & 14 & 15 & 16 \\end{pmatrix}`;
    return {
      role: 'assistant',
      content: `第 ${i + 1} 条重矩阵推导，包含 $x^2$。${'矩阵的秩、特征向量与可逆性需要联合判断。'.repeat(5)}\n\n$$${matrix}$$\n\n第 ${i + 1} 条推导结束。`,
    };
  });
  return makeCard('long', messages);
}

async function twoFrames(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

async function openStudio(page: Page, address: string, cards: StudioCard[]): Promise<void> {
  await page.route('**/api/studio/load', route => {
    const state = defaultStudioState(String(route.request().postDataJSON()?.courseId ?? 'linear_algebra'));
    state.cards = cards;
    return route.fulfill({ json: state });
  });
  await page.goto(address);
  await page.getByRole('heading', { name: '习惯打卡' }).waitFor();
  await page.getByRole('navigation', { name: '课程列表' }).getByRole('link', { name: '线性代数', exact: true }).click();
  await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor();
  await page.getByRole('button', { name: '精读画布', exact: true }).first().click();
  await page.locator('.studio-shell').waitFor();
  await page.locator(`.studio-qa-window[data-studio-card="${cards[0].id}"]`).waitFor();
  await twoFrames(page);
}

async function withStudio(run: (page: Page, address: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'q-studio-qa-rendering-'));
  const app = createApp({ dataDirectory: join(dir, 'data'), staticDirectory: resolve('dist'), deferBackgroundInit: true });
  let browser: Browser | undefined;
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    await fetch(`${address}/api/workspace`);
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15_000);
    await page.route('**/api/ai/**', route => route.request().url().endsWith('/models')
      ? route.fulfill({ json: [] })
      : route.fulfill({ json: { status: 'disconnected' } }));
    await run(page, address);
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
}

test('长对话 content-visibility: auto 的八步滚动稳定且不倒退', TEST_TIMEOUT, async () => {
  await withStudio(async (page, address) => {
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await openStudio(page, address, [longConversation()]);
    const thread = page.locator('.studio-qa-window[data-studio-card="long"] .studio-qa-thread');
    await thread.locator('.katex').nth(79).waitFor({ state: 'attached' });
    const visibility = await thread.locator('.studio-qa-answer').evaluateAll(answers =>
      answers.map(answer => getComputedStyle(answer).contentVisibility));
    assert.equal(visibility.length, 40);
    for (const value of visibility) assert.equal(value, 'auto');

    const scrollTops: number[] = [];
    for (let step = 1; step <= 8; step++) {
      await thread.evaluate((el, fraction) => {
        el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * fraction);
      }, step / 8);
      await twoFrames(page);
      scrollTops.push(await thread.evaluate(el => el.scrollTop));
    }
    for (let i = 1; i < scrollTops.length; i++) {
      assert.ok(scrollTops[i] + 2 >= scrollTops[i - 1], `第 ${i + 1} 步滚动倒退：${scrollTops[i - 1]} -> ${scrollTops[i]}`);
    }
    const bottomGap = await thread.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
    assert.ok(Math.abs(bottomGap) <= 2, `八步后未滚到底部：${bottomGap}`);
    assert.deepEqual(pageErrors, []);
  });
});

test('展开与还原保留滚动位置、DOM 身份及全部 KaTeX 节点', TEST_TIMEOUT, async () => {
  await withStudio(async (page, address) => {
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await openStudio(page, address, [longConversation()]);
    const card = page.locator('.studio-qa-window[data-studio-card="long"]');
    const thread = card.locator('.studio-qa-thread');
    await thread.locator('.katex').nth(79).waitFor({ state: 'attached' });
    const middleIndex = 19;
    await thread.evaluate((el, index) => {
      const anchor = el.querySelectorAll<HTMLElement>('.studio-qa-answer')[index];
      anchor.scrollIntoView({ block: 'start' });
    }, middleIndex);
    await twoFrames(page);
    // Re-settle once after content-visibility: auto reveals surrounding answers
    await thread.evaluate((el, index) => {
      const anchor = el.querySelectorAll<HTMLElement>('.studio-qa-answer')[index];
      anchor.scrollIntoView({ block: 'start' });
    }, middleIndex);
    await twoFrames(page);
    const originalThread = await thread.elementHandle();
    assert.ok(originalThread);
    const originalKatexCount = await thread.locator('.katex').count();
    assert.equal(originalKatexCount, 80);
    assert.ok(await thread.evaluate(el => el.scrollTop) > 100);
    assert.equal(await thread.evaluate((el, index) => {
      const anchor = el.querySelectorAll<HTMLElement>('.studio-qa-answer')[index].getBoundingClientRect();
      const viewport = el.getBoundingClientRect();
      return anchor.bottom > viewport.top && anchor.top < viewport.bottom;
    }, middleIndex), true, 'anchor must be visible in viewport before expand');

    await card.getByLabel('展开精读').click();
    await twoFrames(page);
    const expandedThread = page.locator('.studio-qa-expanded-sheet .studio-qa-thread');
    assert.equal(await expandedThread.evaluate((el, original) => el === original, originalThread), true);
    assert.equal(await expandedThread.locator('.katex').count(), originalKatexCount);
    assert.ok(await expandedThread.evaluate(el => el.scrollTop) > 100);
    assert.equal(await expandedThread.evaluate((el, index) => {
      const anchor = el.querySelectorAll<HTMLElement>('.studio-qa-answer')[index].getBoundingClientRect();
      const viewport = el.getBoundingClientRect();
      return anchor.bottom > viewport.top && anchor.top < viewport.bottom;
    }, middleIndex), true);

    await page.getByLabel('关闭精读，返回画布').click();
    await twoFrames(page);
    assert.equal(await thread.evaluate((el, original) => el === original, originalThread), true);
    assert.equal(await thread.locator('.katex').count(), originalKatexCount);
    assert.ok(await thread.evaluate(el => el.scrollTop) > 100);
    assert.equal(await thread.evaluate((el, index) => {
      const anchor = el.querySelectorAll<HTMLElement>('.studio-qa-answer')[index].getBoundingClientRect();
      const viewport = el.getBoundingClientRect();
      return anchor.bottom >= viewport.top - 80 && anchor.top <= viewport.bottom + 80;
    }, middleIndex), true);
    assert.deepEqual(pageErrors, []);
    await originalThread.dispose();
  });
});

test('六段延迟 NDJSON 流式追问期间及完成后自动贴底', TEST_TIMEOUT, async () => {
  await withStudio(async (page, address) => {
    const chunks = [
      '流式推导第一段：先确认矩阵定义与 $x^2$。\n\n',
      '第二段继续展开：$\\begin{pmatrix}1&0\\\\0&1\\end{pmatrix}$ 是单位矩阵。\n\n',
      '第三段补充秩与列空间的关系，以及特征值的约束。\n\n',
      '第四段验证 $A^2=A$，并逐步检查可逆性。\n\n',
      '第五段给出更长的推导说明，确保滚动内容持续增加。\n\n',
      '第六段得到最终结论 $A^4=I$，STREAM_END。',
    ];
    const fullAnswer = chunks.join('');
    let servedChunks = 0;
    let chunkTimer: NodeJS.Timeout | undefined;
    const streamServer = createServer((request, response) => {
      response.setHeader('Access-Control-Allow-Origin', address);
      response.setHeader('Access-Control-Allow-Headers', 'content-type');
      response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      if (request.method === 'OPTIONS') {
        response.writeHead(204);
        response.end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache' });
      const writeChunk = () => {
        const index = servedChunks;
        if (index === chunks.length) {
          response.end();
          return;
        }
        servedChunks += 1;
        const payload = index === chunks.length - 1
          ? { delta: chunks[index], done: true, text: fullAnswer }
          : { delta: chunks[index] };
        response.write(`${JSON.stringify(payload)}\n`);
        chunkTimer = setTimeout(writeChunk, 70);
      };
      writeChunk();
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      streamServer.once('error', rejectListen);
      streamServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    try {
      const streamAddress = streamServer.address();
      assert.ok(streamAddress && typeof streamAddress === 'object');
      const streamUrl = `http://127.0.0.1:${streamAddress.port}/chat`;
      await page.route('**/api/ai/**', route => {
        const url = route.request().url();
        if (url.endsWith('/models')) {
          return route.fulfill({ json: [{ slug: 'test-model', displayName: 'Test Model' }] });
        }
        if (url.endsWith('/chat')) {
          const input = String(route.request().postDataJSON()?.input?.[0]?.content ?? '');
          if (input.includes('拟一个简短标题')) {
            return route.fulfill({ contentType: 'application/x-ndjson', body: `${JSON.stringify({ done: true, text: '流式测试' })}\n` });
          }
          return route.continue({ url: streamUrl });
        }
        return route.fulfill({ json: { status: 'connected', sharing: true } });
      });
      const pageErrors: string[] = [];
      page.on('pageerror', error => pageErrors.push(error.message));
      await openStudio(page, address, [longConversation()]);
      const card = page.locator('.studio-qa-window[data-studio-card="long"]');
      const thread = card.locator('.studio-qa-thread');
      await thread.locator('.katex').nth(79).waitFor({ state: 'attached' });
      const composer = card.getByLabel('卡片追问输入');
      await composer.fill('请继续分段推导');
      await composer.press('Enter');
      await card.locator('.studio-qa-answer.is-streaming').waitFor();
      await twoFrames(page);
      const streamingGap = await thread.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
      assert.ok(streamingGap <= 36, `流式期间未贴底：${streamingGap}`);
      await card.locator('.studio-qa-answer').last().filter({ hasText: 'STREAM_END' }).waitFor();
      await card.locator('.studio-qa-answer.is-streaming').waitFor({ state: 'detached' });
      await twoFrames(page);
      assert.equal(servedChunks, 6);
      assert.equal(await card.locator('.studio-qa-answer').count(), 41);
      const finalGap = await thread.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
      assert.ok(finalGap >= -2 && finalGap <= 36, `流式完成后未贴底：${finalGap}`);
      assert.deepEqual(pageErrors, []);
    } finally {
      if (chunkTimer) clearTimeout(chunkTimer);
      streamServer.closeAllConnections?.();
      await new Promise<void>((resolveClose, rejectClose) => {
        streamServer.close(error => error ? rejectClose(error) : resolveClose());
      });
    }
  });
});

test('回答内公式选区显示精确字数且跨回答 Range 不产生 pageerror', TEST_TIMEOUT, async () => {
  await withStudio(async (page, address) => {
    const card = makeCard('selection', [
      { role: 'assistant', content: '跨消息起点 $x^2$ 与矩阵推导细节。' },
      { role: 'assistant', content: '第二条回答 $A^4 = I$ 跨消息终点。' },
    ]);
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await openStudio(page, address, [card]);
    const thread = page.locator('.studio-qa-window[data-studio-card="selection"] .studio-qa-thread');
    await thread.locator('.katex').nth(1).waitFor({ state: 'attached' });
    const expected = await thread.evaluate(el => {
      const answer = el.querySelectorAll<HTMLElement>('.studio-qa-answer')[0];
      const paragraph = answer.querySelector('p');
      if (!paragraph) throw new Error('缺少含公式的回答段落');
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      const fragment = range.cloneContents();
      fragment.querySelectorAll('.katex-mathml + .katex-html').forEach(node => node.remove());
      fragment.querySelectorAll('.katex-mathml').forEach(mathml => {
        const tex = mathml.querySelector('annotation')?.textContent?.trim() ?? '';
        mathml.replaceWith(document.createTextNode(`\\(${tex}\\)`));
      });
      answer.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return (fragment.textContent ?? '').replace(/\u00a0/g, ' ').trim();
    });
    assert.equal(expected, '跨消息起点 \\(x^2\\) 与矩阵推导细节。');
    const menu = page.locator('.studio-ask-menu');
    await menu.waitFor();
    assert.equal(await menu.locator('.studio-ask-menu-head').textContent(), `已选 ${expected.length} 字 · 选择模板`);
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });

    const crossSelectionLength = await thread.evaluate(el => {
      const answers = el.querySelectorAll<HTMLElement>('.studio-qa-answer');
      const range = document.createRange();
      range.setStart(answers[0], 0);
      range.setEnd(answers[1], answers[1].childNodes.length);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      answers[1].dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return selection?.toString().length ?? 0;
    });
    assert.ok(crossSelectionLength > 0);
    await twoFrames(page);
    assert.equal(await page.locator('.studio-ask-menu').count(), 0);
    assert.deepEqual(pageErrors, []);
  });
});

test('重复文本与公式锚点在折叠重挂载后恢复并在末张子卡删除后清零', TEST_TIMEOUT, async () => {
  await withStudio(async (page, address) => {
    const repeatedAnswer = '特征值分解核心结论：重复引用仍须独立保留锚点，公式为 $A^4 = I$。';
    const parent = makeCard('parent', [
      { role: 'assistant', content: repeatedAnswer },
      { role: 'assistant', content: repeatedAnswer },
    ]);
    const textChild = makeCard('child-1', [{ role: 'assistant', content: '文本锚点子卡回答' }]);
    textChild.source = {
      surface: 'card', parentCardId: 'parent', title: '父卡片',
      quote: '特征值分解核心结论', contextSnippet: repeatedAnswer,
    };
    textChild.frame = { ...textChild.frame, open: false, z: 1 };
    const formulaChild = makeCard('child-2', [{ role: 'assistant', content: '公式锚点子卡回答' }]);
    formulaChild.source = {
      surface: 'card', parentCardId: 'parent', title: '父卡片',
      quote: '$A^4 = I$', contextSnippet: repeatedAnswer,
    };
    formulaChild.frame = { ...formulaChild.frame, open: false, z: 2 };
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await openStudio(page, address, [parent, textChild, formulaChild]);
    const parentWindow = page.locator('.studio-qa-window[data-studio-card="parent"]');
    const thread = parentWindow.locator('.studio-qa-thread');
    await thread.locator('.katex.studio-mark-katex').nth(1).waitFor({ state: 'attached' });
    const highlightCounts = () => thread.evaluate(el => ({
      text: el.querySelectorAll('mark.studio-mark').length,
      formula: el.querySelectorAll('.katex.studio-mark-katex').length,
      cardIds: el.querySelectorAll('[data-card-id]').length,
      anchorNumbers: el.querySelectorAll('[data-anchor-num]').length,
    }));
    assert.deepEqual(await highlightCounts(), { text: 2, formula: 2, cardIds: 4, anchorNumbers: 4 });

    await parentWindow.getByLabel('折叠卡片').click();
    await parentWindow.getByLabel('展开卡片').waitFor();
    await parentWindow.getByLabel('展开卡片').click();
    await twoFrames(page);
    await thread.locator('mark.studio-mark').nth(1).waitFor({ state: 'attached' });
    await thread.locator('.katex.studio-mark-katex').nth(1).waitFor({ state: 'attached' });
    assert.deepEqual(await highlightCounts(), { text: 2, formula: 2, cardIds: 4, anchorNumbers: 4 });

    await page.evaluate(() => { window.confirm = () => true; });
    await page.getByRole('tab', { name: /卡片/ }).click();
    await page.getByRole('button', { name: '删除卡片 子卡 1', exact: true }).click();
    await twoFrames(page);
    assert.equal(await page.locator('.studio-card-list-row').count(), 2);
    await page.getByRole('button', { name: '删除卡片 子卡 2', exact: true }).click();
    await twoFrames(page);
    assert.equal(await page.locator('.studio-card-list-row').count(), 1);
    await page.waitForFunction(() => {
      const host = document.querySelector('.studio-qa-window[data-studio-card="parent"] .studio-qa-thread');
      return host && host.querySelectorAll('mark.studio-mark, .studio-mark-katex, [data-card-id], [data-anchor-num]').length === 0;
    });
    assert.deepEqual(await highlightCounts(), { text: 0, formula: 0, cardIds: 0, anchorNumbers: 0 });
    assert.deepEqual(pageErrors, []);
  });
});
