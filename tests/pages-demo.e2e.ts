import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const distPagesDir = resolve('dist-pages');
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const apiAttempts: string[] = [];
const server = createServer(async (req, res) => {
  const urlPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
  if (urlPath.includes('/api/')) {
    apiAttempts.push(urlPath);
    res.writeHead(404, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end('No backend API in GitHub Pages demo');
    return;
  }
  const prefix = '/my-learning-workspace/';
  const rel = urlPath.startsWith(prefix) ? urlPath.slice(prefix.length) : urlPath.replace(/^\/+/u, '');
  const target = join(distPagesDir, rel || 'index.html');
  const resolved = resolve(target);
  if (!resolved.startsWith(distPagesDir)) {
    res.writeHead(403, { Connection: 'close' });
    res.end();
    return;
  }
  try {
    const info = await stat(resolved);
    const filePath = info.isDirectory() ? join(resolved, 'index.html') : resolved;
    const body = await readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream',
      Connection: 'close',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { Connection: 'close' });
    res.end('Not found');
  }
});

await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as { port: number }).port;
const pagesUrl = `http://127.0.0.1:${port}/my-learning-workspace/`;

let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1380, height: 900 } });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(pagesUrl);
  await page.getByRole('heading', { name: '习惯打卡' }).waitFor({ timeout: 8000 });

  // 1) Confirm Pages demo mode hides desktop/backend-only Studio button & makes zero /api/ calls
  assert.equal(await page.getByRole('button', { name: '精读画布', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '退出应用', exact: true }).count(), 0);
  assert.deepEqual(apiAttempts, [], 'Pages demo must not call backend /api/* endpoints');

  // 2) Navigate to 线性代数 & open demo Markdown note + toggle preview
  const nav = page.getByRole('navigation', { name: '课程列表' });
  await nav.getByRole('link', { name: '线性代数', exact: true }).click();
  await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor({ timeout: 8000 });
  await page.getByRole('button', { name: '退出课程', exact: true }).click();
  await page.getByRole('heading', { name: '首页', exact: true }).waitFor({ timeout: 8000 });
  await nav.getByRole('link', { name: '线性代数', exact: true }).click();
  await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor({ timeout: 8000 });

  await page.getByRole('button', { name: '示例笔记', exact: true }).click();
  const noteDialog = page.getByRole('dialog', { name: '示例笔记', exact: true });
  await noteDialog.waitFor({ timeout: 8000 });
  const previewBtn = noteDialog.getByRole('button', { name: 'Markdown 预览', exact: true });
  if ((await previewBtn.getAttribute('aria-pressed')) !== 'true') await previewBtn.click();
  await noteDialog.locator('.markdown-preview').waitFor({ timeout: 8000 });
  await noteDialog.getByRole('button', { name: '关闭', exact: true }).click();

  // 3) Open demo PDF in Pages mode
  await page.getByRole('button', { name: '示例教材', exact: true }).click();
  const pdfDialog = page.getByRole('dialog', { name: '示例教材', exact: true });
  await pdfDialog.waitFor({ timeout: 8000 });
  await pdfDialog.locator('canvas').first().waitFor({ timeout: 8000 });
  await pdfDialog.getByRole('button', { name: '关闭', exact: true }).click();

  // 4) Create a task in Pages mode and verify browser localStorage persistence across reload
  await page.getByRole('button', { name: '新建任务', exact: true }).click();
  await page.getByLabel('任务标题').fill('Pages在线版持久化验证任务');
  await page.getByRole('button', { name: '保存任务', exact: true }).click();
  await page.getByText('Pages在线版持久化验证任务', { exact: true }).waitFor({ timeout: 8000 });

  // 5) QuickJump (Ctrl+K) to CS50x
  await page.keyboard.press('Control+k');
  const jump = page.getByRole('dialog', { name: '快速跳转' });
  const lookup = jump.getByRole('combobox', { name: '搜索课程' });
  await lookup.fill('CS50x');
  await lookup.press('Enter');
  await page.getByRole('heading', { name: 'CS50x', exact: true }).waitFor({ timeout: 8000 });

  // 6) Reload and verify localStorage persistence
  await page.reload();
  await page.getByRole('heading', { name: 'CS50x', exact: true }).waitFor({ timeout: 8000 });
  const mathGroup = nav.getByRole('button', { name: '数学基础', exact: true });
  if ((await mathGroup.getAttribute('aria-expanded')) === 'false') {
    await mathGroup.click();
  }
  await nav.getByRole('link', { name: '线性代数', exact: true }).click();
  await page.getByText('Pages在线版持久化验证任务', { exact: true }).waitFor({ timeout: 8000 });

  assert.deepEqual(pageErrors, [], `unexpected page errors in Pages demo: ${pageErrors.join('; ')}`);
  assert.deepEqual(apiAttempts, [], 'Pages demo must never call /api/*');
  console.log('GitHub Pages Demo E2E · 静态子路径加载、演示笔记/PDF、任务本地持久化、Ctrl+K 跳转与零报错全部通过。');
} finally {
  await browser?.close();
  server.closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));
}
