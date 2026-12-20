import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Browser, type Page } from 'playwright-core';
import { createApp } from '../server/app.ts';

declare global {
  interface Window { __pdfTextExtracts?: Record<string, number> }
}

const PAGE_WIDTH = 420;
const PAGE_HEIGHT = 320;

function createMultiPagePdf(pageCount: number): Buffer {
  const kids = Array.from({ length: pageCount }, (_, i) => `${3 + i} 0 R`).join(' ');
  const fontObjId = 3 + pageCount;
  const pageObjs = Array.from({ length: pageCount }, (_, i) => {
    const contentObjId = fontObjId + 1 + i;
    return `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>`;
  });
  const contentObjs = Array.from({ length: pageCount }, (_, i) => {
    const commands = `BT /F1 18 Tf 30 260 Td (PDF Zoom E2E Page ${i + 1}) Tj ET\n`;
    return `<< /Length ${commands.length} >>\nstream\n${commands}endstream`;
  });
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`,
    ...pageObjs,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...contentObjs,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

async function currentZoom(page: Page): Promise<number> {
  const text = await page.locator('.studio-pdf-pages', { hasText: '%' }).innerText();
  return Number(text.replace('%', '').trim()) / 100;
}

async function textExtracts(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => window.__pdfTextExtracts ?? {});
}

async function assertLayerMatchesCanvas(page: Page, expectedZoom: number) {
  const geo = await page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('.pdf-canvas-host canvas')!.getBoundingClientRect();
    const layer = document.querySelector<HTMLElement>('.pdf-text-host .textLayer')!;
    const layerRect = layer.getBoundingClientRect();
    return {
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
      canvasLeft: canvas.left,
      canvasTop: canvas.top,
      canvasRight: canvas.right,
      layerWidth: layerRect.width,
      layerHeight: layerRect.height,
      layerLeft: layerRect.left,
      layerTop: layerRect.top,
      layerRight: layerRect.right,
      scale: Number(layer.style.getPropertyValue('--total-scale-factor')),
    };
  });
  assert.ok(Math.abs(geo.canvasWidth - PAGE_WIDTH * expectedZoom) < 0.5, `canvas width ${geo.canvasWidth} should match zoom ${expectedZoom}`);
  assert.ok(Math.abs(geo.canvasHeight - PAGE_HEIGHT * expectedZoom) < 0.5, `canvas height ${geo.canvasHeight} should match zoom ${expectedZoom}`);
  assert.ok(Math.abs(geo.layerWidth - geo.canvasWidth) < 0.01, 'text layer width must equal visible canvas width');
  assert.ok(Math.abs(geo.layerHeight - geo.canvasHeight) < 0.01, 'text layer height must equal visible canvas height');
  assert.ok(Math.abs(geo.layerLeft - geo.canvasLeft) < 0.01, 'text layer left edge must align with visible canvas');
  assert.ok(Math.abs(geo.layerTop - geo.canvasTop) < 0.01, 'text layer top edge must align with visible canvas');
  assert.ok(Math.abs(geo.layerRight - geo.canvasRight) < 0.01, 'text layer right edge must align with visible canvas');
  assert.ok(Math.abs(geo.scale - expectedZoom) < 1e-6, 'text layer scale factor must match the rendered zoom');
}

async function zoomIn(page: Page, marker: string): Promise<number> {
  const zoom = await currentZoom(page);
  const next = Math.min(2.5, Math.round((zoom + 0.15) * 100) / 100);
  await page.getByRole('button', { name: '放大' }).click();
  await page.waitForFunction(({ width, text }) => {
    const canvas = document.querySelector<HTMLCanvasElement>('.pdf-canvas-host canvas');
    const layer = document.querySelector<HTMLElement>('.pdf-text-host .textLayer');
    if (!canvas || !layer) return false;
    const canvasRect = canvas.getBoundingClientRect();
    const layerRect = layer.getBoundingClientRect();
    return Math.abs(canvasRect.width - width) < 0.5
      && Math.abs(layerRect.width - width) < 0.5
      && Math.abs(layerRect.width - canvasRect.width) < 0.01
      && Math.abs(layerRect.left - canvasRect.left) < 0.01
      && Math.abs(layerRect.top - canvasRect.top) < 0.01
      && layer.querySelectorAll('span').length > 0
      && (layer.textContent ?? '').includes(text);
  }, { width: PAGE_WIDTH * next, text: marker });
  await delay(150);
  await assertLayerMatchesCanvas(page, next);
  return next;
}

test('E2E: same-page zoom reuses one text extraction, text layer always matches the visible canvas, and page turns release the cache', { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'q-pdf-zoom-e2e-'));
  const dataDir = join(dir, 'data');
  const app = createApp({ dataDirectory: dataDir, staticDirectory: resolve('dist'), deferBackgroundInit: true });
  let browser: Browser | undefined;
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    await fetch(`${address}/api/workspace`);
    await fetch(`${address}/api/roots`);
    await writeFile(join(dataDir, 'examples', '教材示例.pdf'), createMultiPagePdf(6));

    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15_000);
    await page.route('**/api/ai/**', route => route.request().url().endsWith('/models')
      ? route.fulfill({ json: [] })
      : route.fulfill({ json: { status: 'disconnected' } }));

    // Count GetTextContent requests per page index at the worker boundary.
    await page.addInitScript(() => {
      const counts: Record<string, number> = {};
      window.__pdfTextExtracts = counts;
      const original = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message: unknown, ...rest: unknown[]) {
        const msg = message as { action?: string; data?: { pageIndex?: number } } | null;
        if (msg && msg.action === 'GetTextContent' && msg.data && typeof msg.data.pageIndex === 'number') {
          const key = String(msg.data.pageIndex);
          counts[key] = (counts[key] ?? 0) + 1;
        }
        return Reflect.apply(original, this, [message, ...rest]);
      };
    });

    await page.goto(address);
    await page.getByRole('heading', { name: '习惯打卡' }).waitFor();
    await page.getByRole('navigation', { name: '课程列表' }).getByRole('link', { name: '线性代数', exact: true }).click();
    await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor();
    await page.getByRole('button', { name: '精读画布', exact: true }).first().click();
    await page.locator('.studio-shell').waitFor();

    const studio = page.locator('.studio-shell');
    await studio.getByRole('button', { name: /示例教材/ }).first().click();
    await page.locator('.studio-pdf-pages', { hasText: '1 / 6' }).waitFor();
    await page.locator('.textLayer span').filter({ hasText: 'PDF Zoom E2E Page 1' }).first().waitFor();
    await delay(300);

    const initialZoom = await currentZoom(page);
    await assertLayerMatchesCanvas(page, initialZoom);
    let counts = await textExtracts(page);
    assert.equal(counts['0'], 1, 'initial page render extracts text exactly once');

    // Zooming the same page twice must not re-extract text, and the layer must track the canvas.
    await zoomIn(page, 'PDF Zoom E2E Page 1');
    await zoomIn(page, 'PDF Zoom E2E Page 1');
    counts = await textExtracts(page);
    assert.equal(counts['0'], 1, 'same-document same-page zoom must reuse the cached text content');

    // The selectable layer must sit exactly over the visible canvas at the new zoom.
    const selection = await page.locator('.textLayer span').filter({ hasText: 'PDF Zoom E2E Page 1' }).first().evaluate((span) => {
      const sel = window.getSelection()!;
      sel.selectAllChildren(span);
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      const canvas = document.querySelector<HTMLCanvasElement>('.pdf-canvas-host canvas')!.getBoundingClientRect();
      return {
        text: sel.toString(),
        width: rect.width,
        inside: rect.left >= canvas.left - 1 && rect.top >= canvas.top - 1
          && rect.right <= canvas.right + 1 && rect.bottom <= canvas.bottom + 1,
      };
    });
    assert.ok(selection.text.includes('PDF Zoom E2E Page 1'), 'text remains selectable after zoom');
    assert.ok(selection.width > 0, 'selection has a non-empty geometry after zoom');
    assert.equal(selection.inside, true, 'selection geometry must fall inside the visible canvas');
    await page.evaluate(() => window.getSelection()?.removeAllRanges());

    // Turning the page extracts the new page once; zoom there reuses it.
    await page.getByRole('button', { name: '下一页' }).click();
    await page.locator('.studio-pdf-pages', { hasText: '2 / 6' }).waitFor();
    await page.locator('.textLayer span').filter({ hasText: 'PDF Zoom E2E Page 2' }).first().waitFor();
    await delay(200);
    counts = await textExtracts(page);
    assert.equal(counts['1'], 1, 'new page extracts text exactly once');
    await assertLayerMatchesCanvas(page, await currentZoom(page));
    await zoomIn(page, 'PDF Zoom E2E Page 2');
    counts = await textExtracts(page);
    assert.equal(counts['1'], 1, 'zoom on the new page must reuse its cached text content');
    assert.equal(counts['0'], 1, 'zooming page 2 must not touch page 1');

    // Only the current page stays cached: returning to page 1 re-extracts, then zoom reuses again.
    await page.getByRole('button', { name: '上一页' }).click();
    await page.locator('.studio-pdf-pages', { hasText: '1 / 6' }).waitFor();
    await page.locator('.textLayer span').filter({ hasText: 'PDF Zoom E2E Page 1' }).first().waitFor();
    await delay(200);
    counts = await textExtracts(page);
    assert.equal(counts['0'], 2, 'returning to a previous page re-extracts because only the current page is cached');
    await zoomIn(page, 'PDF Zoom E2E Page 1');
    counts = await textExtracts(page);
    assert.equal(counts['0'], 2, 'zoom after returning must reuse the fresh extraction');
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