import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import type { Locator } from 'playwright-core';
import { snapshotSchema } from '../shared/workspace.ts';

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

async function start(directory: string, port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['server/main.ts'], {
    env: { ...process.env, MLW_DATA_DIR: directory, MLW_PORT: String(port) },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stderr?.on('data', (chunk) => { output += String(chunk); });
  const url = 'http://127.0.0.1:' + port + '/api/workspace';
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null) break;
      if (await fetch(url).then((response) => response.ok).catch(() => false)) return child;
      await delay(50);
    }
    throw new Error('本地服务未启动。' + output);
  } catch (error) {
    await stop(child);
    throw error;
  }
}

const bind = (server: ReturnType<typeof createServer>) => new Promise<number>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (typeof address === 'object' && address) resolve(address.port);
    else reject(new Error('Missing port'));
  });
});

let pluginProbeHits = 0;
const fixture = createServer((request, response) => {
  if (request.url === '/plugin-isolation-probe') pluginProbeHits++;
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end('<!doctype html><title>测试讲义</title><h1>浏览器已打开实际讲义</h1>');
});
const fixturePort = await bind(fixture);
const portReservation = createServer();
const port = await bind(portReservation);
await new Promise<void>((resolve) => portReservation.close(() => resolve()));
const sandbox = await mkdtemp(join(tmpdir(), 'mlw-e2e-'));
const directory = join(sandbox, 'app-data');
const notesDirectory = join(sandbox, 'test-material');
const restoredDirectory = join(sandbox, 'restored-data');
await mkdir(notesDirectory);
const notePath = join(notesDirectory, '测试原文.md');
const noteSource = '\uFEFF---\r\ntitle: 测试原文\n---\r\n\r\n[[双链]]\r\n![[图示.png]]\r\n\r\n- [ ] 示例\r\n\r\n$x^2$';
await writeFile(notePath, noteSource);
const origin = 'http://127.0.0.1:' + port;
const destination = 'http://127.0.0.1:' + fixturePort + '/lecture';
let child: ChildProcess | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

try {
  child = await start(directory, port);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1400, height: 1250 } });
  const page = await context.newPage();
  await page.clock.install({ time: new Date(2026, 10, 16, 21, 48) });
  page.setDefaultTimeout(6000);
  page.on('dialog', (dialog) => void dialog.accept());
  const uncaught: string[] = [];
  page.on('response', (response) => {
    if (response.url().includes('/api/') && response.status() >= 400) {
      void response.text().then((body) => console.error(response.request().method(), response.status(), response.url(), body)).catch(() => {});
    }
  });
  page.on('pageerror', (error) => uncaught.push(error.message));
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const tab = (name: string) => page.getByRole('tab', { name, exact: true });
  const management = () => button('课程管理');
  const courseMenu = () => page.getByRole('menu', { name: '课程管理' });
  const courseAction = (name: string) => courseMenu().getByRole('menuitem', { name, exact: true });
  const courseLink = (name: string) => page.getByRole('navigation', { name: '课程列表' }).getByRole('link', { name, exact: true });
  const homeLink = () => page.locator('#course-sidebar').getByRole('link', { name: '首页', exact: true });
  const heading = (name: string) => page.getByRole('heading', { name, exact: true });
  const saved = () => page.getByText('已保存', { exact: true }).waitFor();
  const workspaceApi = origin + '/api/workspace';
  const inspectWorkspaceWrite = async (action: () => Promise<void>, inspect: () => Promise<void>) => {
    const release = Promise.withResolvers<void>();
    await page.route(workspaceApi, async (route) => {
      await release.promise;
      await route.continue();
    }, { times: 1 });
    const request = page.waitForRequest((request) => request.url() === workspaceApi && request.method() === 'PUT');
    const [response] = await Promise.all([
      page.waitForResponse((response) => response.url() === workspaceApi && response.request().method() === 'PUT'),
      (async () => {
        try {
          await Promise.all([action(), request]);
          await inspect();
        } finally {
          release.resolve();
        }
      })(),
    ]);
    assert.ok(response.ok());
  };
  const read = async () => snapshotSchema.parse(JSON.parse(await readFile(join(directory, 'workspace.json'), 'utf8')));
  const move = async (locator: Locator, dx: number, dy: number, offset = 4) => {
    const box = await locator.boundingBox();
    assert.ok(box, 'The layout handle should be visible');
    const x = box.x + offset;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 16 });
    await page.mouse.up();
  };

  await page.goto(origin);
  const nav = page.getByRole('navigation', { name: '课程列表' });
  const math = nav.getByRole('button', { name: '数学基础', exact: true });
  const programming = nav.getByRole('button', { name: '编程入门', exact: true });
  const cDirection = nav.getByRole('button', { name: 'C 方向', exact: true });
  await page.getByRole('heading', { name: '习惯打卡' }).waitFor();
  assert.equal(await nav.locator('.course-nav-course').count(), 5);
  assert.equal(await math.getAttribute('aria-expanded'), 'true');
  assert.equal(await programming.getAttribute('aria-expanded'), 'false');
  await programming.click();
  await cDirection.press('Enter');
  assert.equal(await cDirection.getAttribute('aria-expanded'), 'true');
  assert.equal(await math.getAttribute('aria-expanded'), 'true');
  await programming.click();
  await courseLink('CS50x').waitFor({ state: 'hidden' });
  await page.getByRole('searchbox', { name: '搜索课程' }).fill('CS50x');
  await courseLink('CS50x').waitFor();
  await page.getByRole('searchbox', { name: '搜索课程' }).clear();
  await courseLink('CS50x').waitFor({ state: 'hidden' });
  await programming.click();
  await courseLink('CS50x').waitFor();
  await button('收起课程').click();
  await nav.waitFor({ state: 'hidden' });
  await button('展开课程').click();
  await courseLink('CS50x').waitFor();

  await page.keyboard.press('Control+k');
  const jump = page.getByRole('dialog', { name: '快速跳转' });
  const lookup = jump.getByRole('combobox', { name: '搜索课程' });
  await lookup.fill('编程');
  await lookup.press('ArrowDown');
  const selectedJump = await jump.getByRole('option', { selected: true }).textContent();
  assert.match(selectedJump ?? '', /CS50x/u);
  const saveStatus = page.locator('.save-status');
  const statusPosition = await saveStatus.boundingBox();
  assert.ok(statusPosition);
  const queuedTask = '后台写入期间创建的任务';
  const [taskResponse] = await Promise.all([
    page.waitForResponse((response) => response.url() === workspaceApi
      && response.request().method() === 'PUT' && !!response.request().postData()?.includes(queuedTask)),
    inspectWorkspaceWrite(() => lookup.press('Enter'), async () => {
      await heading('CS50x').waitFor();
      assert.equal(new URL(page.url()).hash, '#course/cs50x');
      await page.waitForFunction(() => document.activeElement?.id === 'workspace-main');
      assert.equal(await saveStatus.textContent(), '已保存');
      assert.deepEqual(await saveStatus.boundingBox(), statusPosition);
      assert.ok(await button('编辑布局').isEnabled());
      await button('编辑布局').click();
      assert.ok(await button('添加组件').isEnabled());
      assert.ok(await button('配置').first().isEnabled());
      const first = page.locator('article').filter({ has: heading('Lecture 与 Problem Sets') });
      const second = page.locator('article').filter({ has: heading('代码工具') });
      const firstPosition = await first.boundingBox();
      const secondPosition = await second.boundingBox();
      assert.ok(firstPosition && secondPosition);
      await move(first.locator('.drag-handle'), secondPosition.x - firstPosition.x, 0);
      await page.waitForFunction((left) => {
        const card = [...document.querySelectorAll('article.widget')].find((element) => element.querySelector('h3')?.textContent === '代码工具');
        return card && Math.abs(card.getBoundingClientRect().left - left) < 1;
      }, firstPosition.x);
      assert.ok(Math.abs((await first.boundingBox())!.x - secondPosition.x) < 1);
      await button('撤销').click();
      await button('隐藏').first().click();
      await heading('隐藏的组件').waitFor();
      await button('撤销').click();
      await button('退出编辑').click();
      assert.ok(await button('新建任务').isEnabled());
      await button('新建任务').click();
      await page.getByLabel('任务标题').fill(queuedTask);
      await button('保存任务').click();
      await page.getByText('正在保存…', { exact: true }).waitFor();
      assert.equal((await read()).workspace.activeCourseId, 'linear-algebra');
      assert.ok(!(await read()).workspace.courses.find(({ id }) => id === 'cs50x')?.tasks.length);
    }),
  ]);
  assert.ok(taskResponse.ok());
  await saved();
  const afterQueuedTask = (await read()).workspace;
  assert.equal(afterQueuedTask.activeCourseId, 'cs50x');
  assert.equal(afterQueuedTask.courses.find(({ id }) => id === 'cs50x')?.tasks[0].title, queuedTask);

  const vsCode = page.getByRole('link', { name: 'VS Code 网页版', exact: true });
  const copy = button('复制 VS Code 网页版 的地址');
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: async (url: string) => { document.body.dataset.copiedAddress = url; },
    });
  });
  const copyPosition = await copy.boundingBox();
  const linkPosition = await vsCode.boundingBox();
  assert.equal(await copy.textContent(), '复制');
  await copy.click();
  await page.getByText('已复制', { exact: true }).waitFor();
  assert.equal(await page.locator('body').getAttribute('data-copied-address'), 'https://vscode.dev/');
  assert.deepEqual(await copy.boundingBox(), copyPosition);
  assert.deepEqual(await vsCode.boundingBox(), linkPosition);
  await page.clock.runFor(1650);
  assert.equal(await copy.textContent(), '复制');
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true, value: async () => { throw new Error('Test: clipboard unavailable'); },
    });
  });
  await copy.click();
  assert.equal(await page.getByRole('textbox', { name: '手动复制地址' }).inputValue(), 'https://vscode.dev/');
  await page.evaluate(() => Reflect.deleteProperty(navigator.clipboard, 'writeText'));
  await page.goBack();
  await heading('习惯打卡').waitFor();
  await page.goForward();
  await heading('CS50x').waitFor();
  await saved();
  await homeLink().click();
  await heading('习惯打卡').waitFor();
  await page.route(workspaceApi, (route) => route.fulfill({
    status: 503, json: { code: 'write_failed', message: '测试：无法写入最近课程' },
  }), { times: 1 });
  await courseLink('线性代数').click();
  await heading('线性代数').waitFor();
  await page.getByRole('alert').getByText('测试：无法写入最近课程').waitFor();
  assert.equal(await saveStatus.textContent(), '有未保存的更改');
  assert.deepEqual(await saveStatus.boundingBox(), statusPosition);
  assert.equal((await read()).workspace.activeCourseId, 'cs50x');
  await inspectWorkspaceWrite(() => button('重试保存').click(), async () => {
    await page.getByText('正在保存…', { exact: true }).waitFor();
    assert.deepEqual(await saveStatus.boundingBox(), statusPosition);
  });
  await saved();
  assert.equal((await read()).workspace.activeCourseId, 'linear-algebra');
  await courseLink('CS50x').click();
  await courseLink('微积分').click();
  await heading('微积分').waitFor();
  assert.equal(await courseLink('微积分').getAttribute('aria-current'), 'page');
  assert.equal(await heading('CS50x').count(), 0);
  await page.goBack();
  await heading('CS50x').waitFor();
  await page.goForward();
  await heading('微积分').waitFor();
  const courseFrames = await courseLink('线性代数').evaluate((link) => {
    const main = document.querySelector('#workspace-main')!;
    const sidebar = document.querySelector('#course-sidebar')!;
    const frames: { title?: string; positions: (number | undefined)[] }[] = [];
    const track = (element: Element | null) => {
      const rect = element?.getBoundingClientRect();
      return [rect?.left, rect?.top, rect?.width];
    };
    (link as HTMLElement).click();
    return new Promise<typeof frames>((resolve) => {
      function recordFrame() {
        const title = main.querySelector('h1');
        frames.push({ title: title?.textContent ?? undefined, positions: [
          ...track(title), ...track(main.querySelector('.widget')), ...track(sidebar),
        ] });
        if (frames.length < 16) requestAnimationFrame(recordFrame);
        else resolve(frames);
      }
      requestAnimationFrame(recordFrame);
    });
  });
  const settled = courseFrames.at(-1)!;
  for (const [index, frame] of courseFrames.entries()) {
    assert.equal(frame.title, '线性代数', 'The new course renders by the first frame');
    for (const [position, value] of frame.positions.entries()) {
      const target = settled.positions[position];
      assert.ok(value !== undefined && target !== undefined && Math.abs(value - target) <= .1,
        'Course frame ' + (index + 1) + ', position ' + position + ' moved from ' + value + ' to ' + target);
    }
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.equal(await courseLink('线性代数').evaluate((link) => getComputedStyle(link).transitionProperty), 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await saved();
  await homeLink().click();
  await heading('习惯打卡').waitFor();

  await button('首页设置').click();
  await page.getByLabel('称呼（选填）').fill('Auro');
  await button('保存首页设置').click();
  await page.getByRole('heading', { name: /Auro/u }).waitFor();
  await saved();
  await button('阅读').click();
  await saved();
  assert.equal(await button('阅读').getAttribute('aria-pressed'), 'true');
  await button('近 30 天').click();
  await page.getByRole('region', { name: '近 30 天的打卡记录' }).waitFor();
  await button('近一年').click();
  await page.getByLabel('这段时间要做什么？').fill('复习线性代数');
  await button('开始').click();
  await button('暂停').waitFor();
  await saved();
  await page.clock.fastForward(60_000);
  await button('暂停').click();
  await saved();
  const paused = (await read()).workspace.home.timer;
  assert.ok(paused.seconds < 1500 && paused.label === '复习线性代数');
  assert.equal(paused.deadline, null);
  await button('继续').click();
  await saved();
  const deadline = (await read()).workspace.home.timer.deadline;
  assert.ok(deadline);
  await page.getByRole('button', { name: /继续学习.*线性代数/u }).click();
  await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor();
  await homeLink().click();
  await button('暂停').waitFor();
  assert.equal((await read()).workspace.home.timer.deadline, deadline);
  await page.clock.fastForward(1_501_000);
  await page.getByText('今日 1 · 本周 1', { exact: true }).waitFor();
  await saved();
  assert.equal((await read()).workspace.home.timer.seconds, 0);
  await button('重置').click();
  await saved();

  const getDocumentStyle = () => page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return { background: style.backgroundColor, fontSize: style.fontSize, fontFamily: style.fontFamily };
  });
  const defaultStyle = await getDocumentStyle();
  await button('设置').click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const selectorHeight = await settings.evaluate((element) => element.clientHeight);
  await tab('外观').press('ArrowRight');
  await page.getByRole('tabpanel', { name: '插件' }).waitFor();
  assert.equal(await tab('插件').getAttribute('aria-selected'), 'true');
  assert.equal(await settings.evaluate((element) => element.clientHeight), selectorHeight);
  await tab('插件').press('End');
  await page.getByRole('tabpanel', { name: '备份与恢复' }).waitFor();
  await tab('备份与恢复').press('Home');
  await button('夜读').click();
  assert.equal((await getDocumentStyle()).background, 'rgb(32, 30, 35)');
  await button('关闭').click();
  assert.deepEqual(await getDocumentStyle(), defaultStyle);
  await button('设置').click();
  await button('夜读').click();
  await page.getByLabel('背景色 HEX').fill('#211e2a');
  await page.getByLabel('强调色 HEX').fill('#c8adff');
  await page.getByRole('combobox', { name: '字号' }).selectOption('17');
  await page.getByRole('combobox', { name: '字体' }).selectOption('serif');
  await button('保存外观').click();
  await page.getByText('外观已保存', { exact: true }).waitFor();
  await button('关闭').click();
  await page.reload();
  await page.getByRole('heading', { name: /Auro/u }).waitFor();
  assert.equal(await button('阅读').getAttribute('aria-pressed'), 'true');
  const changedStyle = await getDocumentStyle();
  assert.equal(changedStyle.background, 'rgb(33, 30, 42)');
  assert.equal(changedStyle.fontSize, '17px');
  assert.match(changedStyle.fontFamily, /Georgia/u);
  const darkRail = await math.evaluate((element) => getComputedStyle(element).color);
  const darkText = await page.evaluate(() => getComputedStyle(document.documentElement).color);
  assert.equal(darkRail, darkText);
  if (process.env.MLW_DARK_PREVIEW) await page.screenshot({
    path: process.env.MLW_DARK_PREVIEW, clip: { x: 0, y: 0, width: 1400, height: 820 },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert.ok(await page.locator('.habit-scroll').evaluate((element) => element.scrollWidth > element.clientWidth));
  await button('展开课程').click();
  const drawer = page.getByRole('dialog', { name: '课程导航' });
  await drawer.waitFor();
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  await button('展开课程').click();
  await courseLink('线性代数').click();
  await drawer.waitFor({ state: 'hidden' });
  await heading('线性代数').waitFor();
  await management().click();
  const menuOnMobile = await courseMenu().boundingBox();
  assert.ok(menuOnMobile && menuOnMobile.x >= 0 && menuOnMobile.x + menuOnMobile.width <= 390);
  await heading('线性代数').click();
  await courseMenu().waitFor({ state: 'hidden' });
  await page.getByRole('link', { name: 'My Learning Workspace 首页' }).click();
  await page.setViewportSize({ width: 1400, height: 1250 });
  await button('设置').click();
  await button('恢复默认外观').click();
  await button('保存外观').click();
  await page.getByText('外观已保存', { exact: true }).waitFor();
  await button('关闭').click();
  assert.deepEqual(await getDocumentStyle(), defaultStyle);
  if (process.env.MLW_LIGHT_PREVIEW) await page.screenshot({
    path: process.env.MLW_LIGHT_PREVIEW, clip: { x: 0, y: 0, width: 1400, height: 820 },
  });
  await button('管理组件').click();
  await settings.getByRole('tab', { name: '插件', exact: true, selected: true }).waitFor();
  await button('安装 学习计数器').click();
  await button('添加到首页').click();
  await page.getByRole('checkbox', { name: '番茄钟', exact: true }).uncheck();
  await saved();
  await button('关闭').click();
  await page.getByRole('heading', { name: '番茄钟' }).waitFor({ state: 'hidden' });
  const homeCounter = page.locator('section.home-card').filter({ has: page.getByRole('heading', { name: '学习计数器' }) });
  await homeCounter.getByText('0', { exact: true }).waitFor();
  await homeCounter.getByRole('button', { name: '加一' }).click();
  await homeCounter.getByText('1', { exact: true }).waitFor();
  await saved();
  await page.reload();
  await homeCounter.getByText('1', { exact: true }).waitFor();

  await button('设置').click();
  await tab('插件').click();
  await page.getByRole('checkbox', { name: '番茄钟', exact: true }).check();
  await saved();
  const ownPlugin = {
    format: 'mlw-plugin', apiVersion: 1, id: 'own-plugin-test', name: '隔离测试插件', version: '1.0.0',
    description: '用户导入的自动化测试包',
    fields: [{ key: 'detail', label: '插件文字', kind: 'text', default: '自写组件' }],
    code: [
      'if (input.action === "wait") await new Promise(() => {});',
      'let blocked = false;',
      'try { await fetch("' + 'http://127.0.0.1:' + fixturePort + '/plugin-isolation-probe", { mode: "no-cors" }); } catch { blocked = true; }',
      'return { view: [{ kind: "text", text: input.settings.detail + (blocked ? " · 联网已隔离" : " · 联网未隔离") }, { kind: "button", id: "wait", label: "测试超时" }] };',
    ].join('\n'),
  };
  await page.getByLabel('导入插件 JSON').setInputFiles({
    name: 'own.mlw-plugin.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(ownPlugin)),
  });
  await button('安装插件').click();
  await page.getByText('插件已安装', { exact: true }).waitFor();
  await button('关闭').click();
  await page.getByRole('heading', { name: '番茄钟' }).waitFor();
  await page.getByRole('button', { name: /继续学习.*线性代数/u }).click();
  await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor();
  if (await programming.getAttribute('aria-expanded') === 'false') await programming.click();
  if (await cDirection.getAttribute('aria-expanded') === 'false') await cDirection.click();
  console.log('Edge E2E · 首页、侧栏层级、专注跨页恢复和自定义外观通过。');
  assert.equal(await page.getByRole('link', { name: 'VS Code 网页版' }).count(), 0);
  await courseLink('CS50x').click();
  await page.getByRole('link', { name: 'VS Code 网页版' }).waitFor();
  await saved();
  const cs50Before = (await read()).workspace.courses.find((course) => course.id === 'cs50x');
  await courseLink('线性代数').click();
  await button('编辑布局').click();
  const card = page.locator('article').filter({ has: page.getByRole('heading', { name: '课程资源', exact: true }) });
  const widgetId = await card.getAttribute('data-widget-id');
  const layout = async () => (await read()).workspace.courses[0].widgets.find((entry) => entry.id === widgetId)!.layout;
  const before = await layout();
  const header = card.locator('.drag-handle');
  await move(header, 0, 830, 14);
  await page.getByText('更改尚未保存', { exact: true }).waitFor();
  assert.deepEqual(await layout(), before);
  await courseLink('CS50x').click();
  await heading('CS50x').waitFor();
  await page.goBack();
  await page.getByRole('region', { name: '布局编辑工具' }).waitFor();
  await page.getByText('更改尚未保存', { exact: true }).waitFor();
  assert.deepEqual(await layout(), before);

  await card.locator('.react-resizable-handle-se').scrollIntoViewIfNeeded();
  const beforeResize = await card.boundingBox();
  assert.ok(beforeResize);
  const waitCardHeight = (taller: boolean) => page.waitForFunction(({ widgetId, target, taller }) => {
    const element = document.querySelector('[data-widget-id="' + widgetId + '"]');
    if (!element) return false;
    const height = element.getBoundingClientRect().height;
    return taller ? height > target + 10 : Math.abs(height - target) < 1;
  }, { widgetId, target: beforeResize.height, taller });
  await move(card.locator('.react-resizable-handle-se'), 100, 55, 12);
  await waitCardHeight(true);
  await button('撤销').click();
  await waitCardHeight(false);
  await header.press('Shift+ArrowDown');
  await waitCardHeight(true);
  assert.deepEqual(await layout(), before);


  await button('添加组件').click();
  const gallery = page.getByRole('dialog', { name: '组件库' });
  await gallery.getByRole('searchbox', { name: '搜索组件' }).fill('课程网址');
  await gallery.getByRole('button', { name: '快捷入口', exact: true }).click();
  await page.getByLabel('组件标题').fill('独立入口');
  await button('新增快捷入口').click();
  const entry = page.getByRole('group', { name: '快捷入口 1' });
  await entry.getByLabel('标题', { exact: true }).fill('本地测试讲义');
  const lectureEntry = page.getByRole('group', { name: '本地测试讲义', exact: true });
  const icon = lectureEntry.getByRole('combobox', { name: '图标', exact: true });
  assert.equal(await icon.inputValue(), '');
  await icon.selectOption('custom');
  await lectureEntry.getByLabel('自定义图标').fill('★');
  assert.equal(await lectureEntry.getByLabel('自定义图标').inputValue(), '★');
  await icon.selectOption({ label: '📘 课程或教材' });
  await lectureEntry.getByLabel('自定义图标').waitFor({ state: 'hidden' });
  await page.getByLabel('网页地址').fill(destination);
  await button('保存组件').click();
  if (process.env.MLW_LAYOUT_PREVIEW) {
    await page.locator('.workspace').evaluate((element) => { element.scrollTop = 0; });
    await page.screenshot({ path: process.env.MLW_LAYOUT_PREVIEW, clip: { x: 0, y: 0, width: 1400, height: 880 } });
  }
  await card.getByRole('button', { name: '隐藏', exact: true }).click();
  await heading('隐藏的组件').waitFor();
  assert.equal((await read()).workspace.courses[0].widgets.find((widget) => widget.id === widgetId)?.enabled, true);
  await button('保存布局').click();
  await saved();
  const resized = await layout();
  assert.ok(resized.y > before.y && resized.h > before.h);
  const localLecture = page.getByRole('link', { name: '本地测试讲义' });
  assert.equal((await localLecture.locator('[aria-hidden="true"]').textContent())?.trim(), '📘');
  const [popup] = await Promise.all([page.waitForEvent('popup'), localLecture.click()]);
  await popup.getByRole('heading', { name: '浏览器已打开实际讲义' }).waitFor();
  assert.equal(popup.url(), destination);
  await popup.close();
  assert.equal((await read()).workspace.courses[0].widgets.find((widget) => widget.id === widgetId)?.enabled, false);
  await button('编辑布局').click();
  await button('恢复默认布局').click();
  await page.getByText('更改尚未保存', { exact: true }).waitFor();
  await button('放弃更改').click();
  assert.deepEqual(await layout(), resized);

  await courseLink('C 语言').click();
  await heading('C 语言').waitFor();
  await saved();
  const readC = async () => (await read()).workspace.courses.find((course) => course.id === 'c')!;
  const cBefore = await readC();
  const freed = page.locator('article').filter({ has: heading('课程资源') });
  const moving = page.locator('article').filter({ has: heading('编程工具') });
  await button('编辑布局').click();
  const oldSlot = await freed.boundingBox();
  const toolId = await moving.getAttribute('data-widget-id');
  assert.ok(oldSlot && toolId);
  await freed.getByRole('button', { name: '移除', exact: true }).click();
  await freed.waitFor({ state: 'detached' });
  await page.waitForFunction(({ id, left }) => {
    const target = document.querySelector('[data-widget-id="' + id + '"]');
    return target && Math.abs(target.getBoundingClientRect().left - left) < 1;
  }, { id: toolId, left: oldSlot.x });
  assert.deepEqual((await readC()).widgets, cBefore.widgets);
  await button('撤销').click();
  await freed.waitFor();
  await freed.getByRole('button', { name: '移除', exact: true }).click();
  await button('保存布局').click();
  await saved();
  assert.equal((await readC()).widgets.some((widget) => widget.title === '课程资源'), false);
  assert.equal((await readC()).widgets.find((widget) => widget.id === toolId)?.layout.x, 0);

  await courseLink('CS50x').click();
  await saved();
  assert.deepEqual((await read()).workspace.courses.find((course) => course.id === 'cs50x'), cs50Before);
  await button('新建课程').click();
  await page.getByLabel('课程名称').fill('操作系统（测试）');
  await page.getByLabel('课程简介').fill('测试真实持久化');
  const folder = page.getByRole('combobox', { name: '课程分组', exact: true });
  await folder.selectOption('编程入门');
  await button('新建目录').click();
  await page.getByLabel('新目录名称').fill('系统课程');
  await page.getByLabel('新目录名称').press('Enter');
  assert.equal(await folder.inputValue(), '编程入门/系统课程');
  await button('保存课程').click();
  await heading('操作系统（测试）').waitFor();
  await saved();
  assert.deepEqual((await read()).workspace.courses.at(-1)?.navigationPath, ['编程入门', '系统课程']);
  await management().press('ArrowDown');
  await courseMenu().waitFor();
  assert.equal(await courseMenu().evaluate((element) =>
    element.closest('[data-radix-popper-content-wrapper]')?.parentElement === document.body), true);
  assert.ok(await courseAction('课程上移').isDisabled());
  assert.ok(await courseAction('课程下移').isDisabled());
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '编辑课程');
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '归档');
  await page.keyboard.press('Escape');
  await courseMenu().waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '课程管理');

  const courseEditor = page.getByRole('dialog', { name: '编辑课程', exact: true });
  await management().click();
  await courseAction('编辑课程').click();
  await courseEditor.waitFor();
  await courseMenu().waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.closest('label')?.textContent?.trim() === '课程名称');
  assert.ok(await courseEditor.evaluate((element) =>
    element.matches(':modal') && element.parentElement === document.body
    && element.contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2))));
  await page.keyboard.press('Escape');
  await courseEditor.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '课程管理');

  await management().press('ArrowDown');
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '编辑课程');
  await page.keyboard.press('Enter');
  await courseEditor.getByLabel('课程名称').fill('操作系统复习');
  await folder.selectOption('编程入门');
  await button('保存课程').click();
  await heading('操作系统复习').waitFor();
  await saved();
  assert.deepEqual((await read()).workspace.courses.at(-1)?.navigationPath, ['编程入门']);
  await management().click();
  await courseAction('课程上移').click();
  await saved();
  assert.equal((await read()).workspace.courses.at(-2)?.name, '操作系统复习');
  await management().click();
  await courseAction('归档').click();
  await saved();
  assert.equal((await read()).workspace.courses.at(-2)?.archived, true);
  await page.getByText('已归档（1）', { exact: true }).click();
  await button('恢复课程').click();
  await saved();
  assert.equal((await read()).workspace.courses.at(-2)?.archived, false);
  await stop(child);
  child = await start(directory, port);
  await page.reload();
  await page.getByRole('heading', { name: '操作系统复习' }).waitFor();
  await page.getByText('测试真实持久化').waitFor();
  assert.equal(await programming.getAttribute('aria-expanded'), 'true');
  if (await math.getAttribute('aria-expanded') === 'false') await math.click();
  await courseLink('线性代数').click();
  await page.getByRole('link', { name: '本地测试讲义' }).waitFor();
  await saved();
  assert.deepEqual(await layout(), resized);
  assert.equal(await card.count(), 0);
  await page.setViewportSize({ width: 580, height: 850 });
  await page.locator('.grid-host .stack').waitFor();
  assert.deepEqual(await layout(), resized);
  await page.setViewportSize({ width: 1400, height: 1250 });
  console.log('Edge E2E · A/B 通过：五门课程、独立组件、拖拽缩放、隐藏、真实新标签、课程创建和服务重启。');

  await button('设置').click();
  await tab('目录授权').click();
  await page.getByLabel('目录名称').fill('隔离测试目录');
  await page.getByLabel('目录 ID').fill('e2e-files');
  const localPickerApi = origin + '/api/local-picker';
  await page.route(localPickerApi, async (route) => {
    assert.deepEqual(route.request().postDataJSON(), { kind: 'root-folder' });
    await route.fulfill({ json: { selection: { kind: 'path', path: notesDirectory } } });
  }, { times: 1 });
  await button('浏览目录…').click();
  await page.waitForFunction((path) => Array.from(document.querySelectorAll('input')).some((input) => input.value === path), notesDirectory);
  await page.getByRole('checkbox', { name: '允许保存 Markdown 到此目录' }).check();
  await button('授权目录').click();
  await page.getByText('目录已授权', { exact: true }).waitFor();
  await button('关闭').click();

  await button('编辑布局').click();
  await button('添加组件').click();
  await page.getByRole('dialog', { name: '组件库' }).getByRole('button', { name: '隔离测试插件', exact: true }).click();
  await page.getByRole('dialog', { name: '配置隔离测试插件' }).waitFor();
  await page.getByLabel('插件文字').fill('用户自己的组件');
  await button('保存组件').click();
  await button('保存布局').click();
  await page.getByText('用户自己的组件 · 联网已隔离', { exact: true }).waitFor();
  assert.equal(pluginProbeHits, 0);
  await button('测试超时').click();
  await page.getByText('插件执行超时，运行已终止。', { exact: true }).waitFor();
  await saved();
  console.log('Edge E2E · 安装附带和用户自写插件、独立启停、跨刷新保存及隔离联网通过。');
  await button('编辑布局').click();
  const shortcuts = page.locator('article').filter({ has: page.getByRole('heading', { name: '独立入口', exact: true }) });
  await shortcuts.getByRole('button', { name: '配置', exact: true }).click();
  await button('新增快捷入口').click();
  const noteEntry = page.locator('fieldset').nth(1);
  await noteEntry.getByLabel('标题', { exact: true }).fill('测试笔记');
  await noteEntry.getByLabel('入口类型', { exact: true }).selectOption('markdown');
  await page.route(localPickerApi, async (route) => {
    assert.deepEqual(route.request().postDataJSON(), { kind: 'markdown' });
    await route.fulfill({ json: { selection: { kind: 'document', location: { rootId: 'e2e-files', path: '测试原文.md' } } } });
  }, { times: 1 });
  await noteEntry.getByRole('button', { name: '浏览文件…', exact: true }).click();
  await page.waitForFunction(() => Array.from(document.querySelectorAll('input')).some((input) => input.value === '测试原文.md'));
  assert.equal(await noteEntry.getByLabel('授权目录').inputValue(), 'e2e-files');
  await button('新增快捷入口').click();
  const vscode = page.locator('fieldset').nth(2);
  await vscode.getByLabel('标题', { exact: true }).fill('本机 VS Code 测试');
  await vscode.getByLabel('入口类型', { exact: true }).selectOption('vscode');
  await vscode.getByLabel('Windows 项目或文件路径').fill('C:\\测试目录\\a #1.c');
  await button('新增快捷入口').click();
  const obsidian = page.locator('fieldset').nth(3);
  await obsidian.getByLabel('标题', { exact: true }).fill('Obsidian URI 测试');
  await obsidian.getByLabel('入口类型', { exact: true }).selectOption('obsidian');
  await page.route(localPickerApi, async (route) => {
    assert.deepEqual(route.request().postDataJSON(), { kind: 'obsidian-note' });
    await route.fulfill({ json: { selection: { kind: 'obsidian', vault: 'Test Vault', file: '笔记/文件.md' } } });
  }, { times: 1 });
  await obsidian.getByRole('button', { name: '浏览笔记…', exact: true }).click();
  await page.waitForFunction(() => Array.from(document.querySelectorAll('input')).some((input) => input.value === '笔记/文件.md'));
  assert.equal(await obsidian.getByLabel('Vault 名称或 ID').inputValue(), 'Test Vault');
  await button('保存组件').click();
  await button('保存布局').click();
  await saved();
  assert.equal(await page.getByRole('link', { name: '本机 VS Code 测试', exact: true }).getAttribute('href'),
    'vscode://file/C:/%E6%B5%8B%E8%AF%95%E7%9B%AE%E5%BD%95/a%20%231.c');
  assert.equal(await page.getByRole('link', { name: 'Obsidian URI 测试', exact: true }).getAttribute('href'),
    'obsidian://open?vault=Test%20Vault&file=%E7%AC%94%E8%AE%B0%2F%E6%96%87%E4%BB%B6.md');


  await button('测试笔记').click();
  const editor = page.getByLabel('Markdown 原文', { exact: true });
  await editor.waitFor();
  await button('Markdown 预览').click();
  await page.locator('.markdown-preview .katex').waitFor();
  await page.locator('.markdown-preview input[type="checkbox"]').waitFor();
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('\n新写入');
  await button('保存 Markdown').click();
  await page.getByText(/Markdown 已保存/).waitFor();
  const savedText = noteSource + '\r\n新写入';
  assert.equal(await readFile(notePath, 'utf8'), savedText);
  const relativeBackup = (await page.getByText(/Markdown 已保存/).textContent())!.split('备份于 ')[1];
  assert.equal(await readFile(join(directory, relativeBackup), 'utf8'), noteSource);

  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('\n编辑器中的测试草稿');
  await writeFile(notePath, savedText + '\r\n独立磁盘更改');
  await button('保存 Markdown').click();
  await page.getByText(/磁盘上的文件已变化/).waitFor();
  await page.locator('.comparison pre').filter({ hasText: '独立磁盘更改' }).waitFor();
  assert.ok(await button('保存 Markdown').isDisabled());
  assert.equal(await readFile(notePath, 'utf8'), savedText + '\r\n独立磁盘更改');
  await button('重新加载笔记').click();
  await editor.getByText('独立磁盘更改').waitFor();
  await button('关闭').click();

  await button('教材示例.pdf').click();
  await page.getByText('第 1 / 2 页', { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const canvas = document.querySelector('canvas');
    if (!canvas) return false;
    const pixels = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data;
    return pixels?.some((value, index) => index % 4 === 3 && value > 0) ?? false;
  });
  await button('下一页').click();
  await page.getByText('第 2 / 2 页', { exact: true }).waitFor();
  const renderedPdf = page.locator('.pdf-page[aria-busy="false"] canvas[aria-label="PDF 第 2 页"]');
  await renderedPdf.waitFor();
  const baseWidth = await renderedPdf.evaluate((canvas) => (canvas as HTMLCanvasElement).width);
  await saved();
  await button('放大').click();
  await page.getByText('125%', { exact: true }).waitFor();
  await renderedPdf.waitFor();
  assert.ok(await renderedPdf.evaluate((canvas) => (canvas as HTMLCanvasElement).width) > baseWidth);
  await button('关闭').click();
  await button('教材示例.pdf').click();
  await page.getByText('第 2 / 2 页', { exact: true }).waitFor();
  await button('关闭').click();

  await button('新建任务').click();
  await page.getByLabel('任务标题').fill('验证课后习题');
  await page.getByLabel('任务备注').fill('使用本地测试笔记');
  await page.getByLabel('截止日期').fill('2026-12-01');
  await page.getByLabel('关联资源').selectOption({ label: '测试笔记' });
  await button('保存任务').click();
  await saved();
  const taskStatus = page.getByLabel('验证课后习题状态');
  await taskStatus.selectOption('done');
  await saved();
  await page.setViewportSize({ width: 1280, height: 760 });
  await button('填写进度').click();
  const bounds = await page.getByRole('dialog', { name: '手动学习进度' }).boundingBox();
  assert.ok(bounds);
  assert.ok(Math.abs(bounds.x + bounds.width / 2 - 640) < 1, 'The dialog is horizontally centered in the viewport');
  assert.ok(Math.abs(bounds.y + bounds.height / 2 - 380) < 1, 'The dialog is vertically centered in the viewport');
  assert.ok(await page.locator('.workspace').evaluate((element) => element.scrollTop > 0));
  await page.setViewportSize({ width: 1400, height: 1250 });
  await page.getByLabel('当前章节').fill('线性映射');
  await page.getByLabel('下一步').fill('计算矩阵的秩');
  await page.getByLabel('待巩固').fill('标准基下的表示');
  await button('保存进度').click();
  await saved();

  await stop(child);
  child = await start(directory, port);
  await page.reload();
  await page.getByText('验证课后习题', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('验证课后习题状态').inputValue(), 'done');
  await page.getByText('标准基下的表示', { exact: false }).waitFor();
  await button('教材示例.pdf').click();
  await page.getByText('第 2 / 2 页', { exact: true }).waitFor();
  await button('关闭').click();
  console.log('Edge E2E · C/D 通过：授权目录、两种原生 URI、Markdown 写入和对照冲突、PDF 页码、任务与进度重启。');

  await button('设置').click();
  await tab('备份与恢复').click();
  const [backupDownload] = await Promise.all([
    page.waitForEvent('download'), button('导出配置 JSON').click(),
  ]);
  const backupPath = join(sandbox, 'export.json');
  await backupDownload.saveAs(backupPath);
  const exported = await readFile(backupPath, 'utf8');
  assert.equal(exported.includes('独立磁盘更改'), false);
  assert.equal(exported.includes('roots'), false);
  assert.deepEqual(JSON.parse(exported), (await read()).workspace);
  await page.getByLabel('选择 JSON 文件').setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{"bad":') });
  await page.getByRole('dialog', { name: '设置' }).getByRole('alert').waitFor();
  assert.equal(await button('确认导入').count(), 0);
  await button('关闭').click();

  await page.goto('about:blank');
  await stop(child);
  child = await start(restoredDirectory, port);
  await page.goto(origin + '/#course/calculus');
  await heading('微积分').waitFor();
  await saved();
  assert.equal(await page.getByText('验证课后习题', { exact: true }).count(), 0);
  await button('设置').click();
  await tab('备份与恢复').click();
  await page.getByLabel('选择 JSON 文件').setInputFiles(backupPath);
  await button('确认导入').click();
  await page.getByText('验证课后习题', { exact: true }).waitFor();
  await saved();
  const restored = snapshotSchema.parse(JSON.parse(await readFile(join(restoredDirectory, 'workspace.json'), 'utf8')));
  assert.deepEqual(restored.workspace, JSON.parse(exported));
  await page.getByRole('button', { name: '测试笔记', exact: true }).first().click();
  await page.getByText(/该目录尚未授权/).waitFor();
  await button('关闭').click();
  assert.deepEqual(uncaught, []);
  console.log('Edge E2E · E 通过：损坏导入拒绝，配置在独立数据目录恢复，原目录授权没有随配置迁移。');
} finally {
  await browser?.close();
  if (child) await stop(child);
  fixture.close();
  await rm(sandbox, { recursive: true, force: true });
}
