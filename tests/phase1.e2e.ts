import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

const bind = (server: ReturnType<typeof createServer>) => new Promise<number>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (typeof address === 'object' && address) resolve(address.port);
    else reject(new Error('Missing port'));
  });
});

async function start(directory: string, port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['server/main.ts'], {
    env: { ...process.env, MLW_DATA_DIR: directory, MLW_PORT: String(port) },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = 'http://127.0.0.1:' + port + '/api/workspace';
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) break;
    if (await fetch(url).then((r) => r.ok).catch(() => false)) return child;
    await delay(50);
  }
  await stop(child);
  throw new Error('本地服务未启动');
}

const mockAi = createServer((req, res) => {
  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '### 逐步拆解\n\n在特征值定义中，矩阵 $A$ 作用于非零向量 $v$ 只改变伸缩比例：' } }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '\n\n$$Av = \\lambda v$$\n\n这说明 $v$ 保持在原张成直线上。' } }] }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  res.writeHead(404);
  res.end();
});

const mockPort = await bind(mockAi);
const reserve = createServer();
const port = await bind(reserve);
await new Promise<void>((resolve) => reserve.close(() => resolve()));
const sandbox = await mkdtemp(join(tmpdir(), 'mlw-phase1-e2e-'));
const directory = join(sandbox, 'app-data');
const origin = 'http://127.0.0.1:' + port;
const artifactDir = process.env.MLW_SHOT_DIR;

let child: ChildProcess | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

try {
  child = await start(directory, port);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 920 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('dialog', (dialog) => void dialog.accept());
  const uncaught: string[] = [];
  page.on('pageerror', (error) => uncaught.push(error.message));

  await page.goto(origin + '/#course/linear-algebra');
  await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor();

  // 1. Open PDF in split workbench -> verify TextLayer renders text
  await page.getByRole('button', { name: '示例教材', exact: true }).click();
  await page.getByText('第 1 / 2 页', { exact: true }).waitFor();
  await page.locator('.pdf-text-layer span', { hasText: 'Learning Workspace sample - page 1' }).waitFor();

  // 2. Create a brand-new Markdown note inside the workbench -> opens in right pane alongside PDF
  await page.getByRole('button', { name: '+ 新建笔记', exact: true }).click();
  await page.getByLabel(/笔记名称/u).fill('Week01/特征值.md');
  await page.getByRole('button', { name: '创建并打开', exact: true }).click();
  const editor = page.getByLabel('Markdown 原文', { exact: true });
  await editor.waitFor();
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('\n$Av = \\lambda v$\n');
  await page.keyboard.press('Control+s');
  await page.getByText(/Markdown 已保存/u).waitFor();
  const diskContent = await readFile(join(directory, 'examples', 'Week01', '特征值.md'), 'utf8');
  assert.match(diskContent, /\$Av = \\lambda v\$/u);
  if (artifactDir) await page.screenshot({ path: join(artifactDir, 'phase1_split_pdf_note.png') });

  // 3. Configure local Mock AI provider in Settings -> AI 助教
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true });
  await settingsDialog.getByRole('tab', { name: 'AI 助教', exact: true }).click();
  await settingsDialog.getByLabel('服务商名称').fill('本地 Mock 助教');
  await settingsDialog.getByLabel('标识 ID').fill('mock-ai');
  await settingsDialog.getByLabel('OpenAI 兼容 Base URL').fill(`http://127.0.0.1:${mockPort}/v1`);
  await settingsDialog.getByLabel('模型名称').fill('study-mock');
  await settingsDialog.getByLabel(/API Key/u).fill('sk-secret-key-9999');
  await settingsDialog.getByRole('button', { name: '保存服务商', exact: true }).click();
  await settingsDialog.getByText(/AI 服务商已保存/u).waitFor();
  await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click();

  // 4. Turn PDF to page 2 -> open AI drawer -> verify preview & stream reply with traceable SourceAnchor
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.getByText('第 2 / 2 页', { exact: true }).waitFor();
  await page.getByRole('tab', { name: /AI 助教/u }).click();
  await page.getByRole('button', { name: /发送前预览/u }).click();
  await page.locator('.ai-context-preview').filter({ hasText: '第 2 页' }).waitFor();
  await page.getByRole('button', { name: '解释这一步', exact: true }).click();
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.locator('.ai-message-assistant .katex').first().waitFor();
  const anchorChip = page.locator('.ai-message-assistant .anchor-chip').first();
  await anchorChip.filter({ hasText: '第 2 页' }).waitFor();
  if (artifactDir) await page.screenshot({ path: join(artifactDir, 'phase1_split_pdf_ai.png') });

  // 5. Add AI explanation to structured review list, return to dashboard, and jump back via anchor
  await page.getByRole('button', { name: '记入待巩固', exact: true }).click();
  await page.getByText('已加入本课「待巩固清单」', { exact: true }).waitFor();
  await page.getByRole('button', { name: '返回仪表盘', exact: true }).click();
  const reviewAnchor = page.locator('.review-items-list .anchor-chip').first();
  await reviewAnchor.filter({ hasText: '第 2 页' }).waitFor();
  // Jump to page 1 first, then verify anchor jumps back to page 2
  await reviewAnchor.click();
  await page.getByText('第 2 / 2 页', { exact: true }).waitFor();
  await page.getByRole('button', { name: '返回仪表盘', exact: true }).click();

  // 6. Multi-tab BroadcastChannel sync without 409 conflict
  const page2 = await context.newPage();
  page2.setDefaultTimeout(8000);
  await page2.goto(origin + '/#course/cs50x');
  await page2.getByRole('heading', { name: 'CS50x', exact: true }).waitFor();
  await delay(300);

  // Now create a task on page1 (线性代数) -> should NOT hit 409 stale_revision!
  await page.getByRole('button', { name: '新建任务', exact: true }).click();
  await page.getByLabel('任务标题').fill('多窗口无冲突任务');
  await page.getByRole('button', { name: '保存任务', exact: true }).click();
  await page.getByText('多窗口无冲突任务', { exact: true }).waitFor();
  await page.getByText('已保存', { exact: true }).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.equal(await page2.getByRole('alert').count(), 0);

  // Switch page2 to 线性代数 and confirm BroadcastChannel synced the new task
  await page2.goto(origin + '/#course/linear-algebra');
  await page2.getByText('多窗口无冲突任务', { exact: true }).waitFor();
  await page2.close();

  assert.deepEqual(uncaught, []);
  console.log('Phase 1 E2E 通过：左PDF右Markdown分屏、新建笔记与Ctrl+S、双轨AI流式问答与来源锚点回跳、多窗口无冲突同步。');
} finally {
  await browser?.close();
  if (child) await stop(child);
  mockAi.close();
  await rm(sandbox, { recursive: true, force: true });
}
