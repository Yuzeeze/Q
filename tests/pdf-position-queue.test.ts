import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Browser } from 'playwright-core';
import { createApp } from '../server/app.ts';
import { createDemo } from '../server/demo.ts';
import type { Workspace } from '../shared/workspace.ts';
import { createPdfPositionQueue, mergePdfPositions } from '../src/services/pdfPositionQueue.ts';

function createMultiPagePdf(pageCount: number): Buffer {
  const kids = Array.from({ length: pageCount }, (_, i) => `${3 + i} 0 R`).join(' ');
  const fontObjId = 3 + pageCount;
  const pageObjs = Array.from({ length: pageCount }, (_, i) => {
    const contentObjId = fontObjId + 1 + i;
    return `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 320] /Resources << /Font << /F1 ${fontObjId} 0 R >> >> /Contents ${contentObjId} 0 R >>`;
  });
  const contentObjs = Array.from({ length: pageCount }, (_, i) => {
    const commands = `BT /F1 18 Tf 30 260 Td (PDF Queue E2E Page ${i + 1}) Tj ET\n`;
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

function cloneWorkspace(): Workspace {
  return structuredClone(createDemo());
}

test('mergePdfPositions updates target documents incrementally while preserving unrelated documents and workspace edits', () => {
  const base = cloneWorkspace();
  base.pdfPositions = [
    { rootId: 'r1', path: 'a.pdf', page: 2 },
    { rootId: 'r1', path: 'c.pdf', page: 10 },
  ];
  const merged = mergePdfPositions(base, [
    { rootId: 'r1', path: 'a.pdf', page: 7 },
    { rootId: 'r2', path: 'b.pdf', page: 3 },
  ]);
  assert.deepEqual(merged.pdfPositions, [
    { rootId: 'r1', path: 'c.pdf', page: 10 },
    { rootId: 'r1', path: 'a.pdf', page: 7 },
    { rootId: 'r2', path: 'b.pdf', page: 3 },
  ]);
  // Idempotent no-op returns exact same reference so no redundant HTTP PUT occurs
  assert.equal(mergePdfPositions(merged, [{ rootId: 'r1', path: 'a.pdf', page: 7 }]), merged);
});

test('coalesces rapid turns per document and merges multiple documents into a single commit without losing either', async () => {
  let latest = cloneWorkspace();
  latest.pdfPositions = [{ rootId: 'demo', path: 'existing.pdf', page: 4 }];
  const commits: Workspace['pdfPositions'][] = [];

  const queue = createPdfPositionQueue({
    debounceMs: 30,
    commitBatch: async (update) => {
      latest = update(latest);
      commits.push(structuredClone(latest.pdfPositions));
      return true;
    },
  });

  const p1 = queue.schedule('demo', 'a.pdf', 2);
  const p2 = queue.schedule('demo', 'a.pdf', 3);
  const p3 = queue.schedule('demo', 'b.pdf', 9);
  const p4 = queue.schedule('demo', 'a.pdf', 5);

  assert.deepEqual(await Promise.all([p1, p2, p3, p4]), [true, true, true, true]);
  assert.equal(commits.length, 1, 'rapid multi-document turns within debounce window should batch into one commit');
  assert.deepEqual(latest.pdfPositions, [
    { rootId: 'demo', path: 'existing.pdf', page: 4 },
    { rootId: 'demo', path: 'a.pdf', page: 5 },
    { rootId: 'demo', path: 'b.pdf', page: 9 },
  ]);
  assert.equal(queue.hasPending, false);
});

test('save generation guard prevents an older in-flight commit from clearing newer progress for the same or another PDF', async () => {
  let latest = cloneWorkspace();
  let releaseFirst!: () => void;
  let callCount = 0;

  const queue = createPdfPositionQueue({
    debounceMs: 20,
    commitBatch: async (update) => {
      callCount += 1;
      const currentCall = callCount;
      if (currentCall === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      // Simulate concurrent unrelated workspace mutation (e.g. a task added while PDF save was in flight)
      if (currentCall === 2) {
        latest = { ...latest, activeCourseId: 'cs50x' };
      }
      latest = update(latest);
      return true;
    },
  });

  const firstSave = queue.schedule('demo', 'bookA.pdf', 5, { immediate: true });
  await delay(10);
  assert.equal(callCount, 1);

  // While save #1 (bookA p5) is still in flight, advance bookA to p12 and open bookB at p4
  const newerA = queue.schedule('demo', 'bookA.pdf', 12);
  const newerB = queue.schedule('demo', 'bookB.pdf', 4);

  // Finish save #1
  releaseFirst();
  assert.equal(await firstSave, true);

  // Save #2 must automatically persist bookA p12 and bookB p4 without dropping either
  assert.deepEqual(await Promise.all([newerA, newerB]), [true, true]);
  assert.equal(callCount, 2);
  assert.equal(latest.activeCourseId, 'cs50x', 'concurrent workspace update must be preserved');
  assert.deepEqual(latest.pdfPositions, [
    { rootId: 'demo', path: 'bookA.pdf', page: 12 },
    { rootId: 'demo', path: 'bookB.pdf', page: 4 },
  ]);
  assert.equal(queue.hasPending, false);
});

test('a failed batch releases all callers but retry persists the newest generation of each document', { timeout: 3000 }, async () => {
  const first = Promise.withResolvers<boolean>();
  let latest = cloneWorkspace();
  let attempts = 0;
  const queue = createPdfPositionQueue({
    commitBatch: async update => {
      if (++attempts === 1) return first.promise;
      latest = update(latest);
      return true;
    },
  });
  const a = queue.schedule('demo', 'A.pdf', 2, { immediate: true });
  await delay(0);
  const newer = queue.schedule('demo', 'A.pdf', 7);
  const b = queue.schedule('demo', 'B.pdf', 4, { immediate: true });
  first.resolve(false);
  assert.deepEqual(await Promise.all([a, newer, b]), [false, false, false]);
  assert.equal(attempts, 1);
  assert.equal(queue.failed, true);
  await queue.flushForClose();
  assert.deepEqual(latest.pdfPositions, [
    { rootId: 'demo', path: 'A.pdf', page: 7 },
    { rootId: 'demo', path: 'B.pdf', page: 4 },
  ]);
  assert.equal(queue.hasPending, false);
});

test('immediate saves can follow success or a synchronous failure without a lost wakeup', { timeout: 3000 }, async () => {
  let attempts = 0;
  const queue = createPdfPositionQueue({
    commitBatch: () => {
      if (++attempts === 1) throw new Error('offline');
      return Promise.resolve(true);
    },
  });
  for (const page of [1, 2, 3]) {
    assert.equal(await queue.schedule('demo', 'A.pdf', page, { immediate: true }), page !== 1);
  }
  assert.equal(attempts, 3);
  assert.equal(queue.hasPending, false);
});

test('disposing with pending pages blocks close without spinning and allows revival', async () => {
  const queue = createPdfPositionQueue({ commitBatch: async () => true });
  const request = queue.schedule('demo', 'A.pdf', 4);
  queue.dispose();
  assert.equal(await request, false);
  assert.equal(await queue.flush(), false);
  queue.revive();
  await queue.flushForClose();
  assert.equal(queue.hasPending, false);
});

test('failure retains pending positions, rejects flushForClose to block silent exit, and succeeds on retry', async () => {
  let latest = cloneWorkspace();
  let allowSave = false;

  const queue = createPdfPositionQueue({
    debounceMs: 25,
    commitBatch: async (update) => {
      if (!allowSave) return false;
      latest = update(latest);
      return true;
    },
  });

  const firstAttempt = queue.schedule('demo', 'textbook.pdf', 42, { immediate: true });
  assert.equal(await firstAttempt, false);
  assert.equal(queue.failed, true);
  assert.equal(queue.hasPending, true);
  assert.deepEqual(queue.snapshotPending().map(({ path, page }) => ({ path, page })), [
    { path: 'textbook.pdf', page: 42 },
  ]);

  // Normal shutdown (q-before-close) MUST reject while save is failing
  await assert.rejects(() => queue.flushForClose(), /PDF 阅读位置尚未保存完成/u);
  assert.equal(queue.hasPending, true);

  // Once backend recovers, retry flushes retained progress cleanly
  allowSave = true;
  await queue.flushForClose();
  assert.equal(queue.failed, false);
  assert.equal(queue.hasPending, false);
  assert.deepEqual(latest.pdfPositions, [{ rootId: 'demo', path: 'textbook.pdf', page: 42 }]);
});

test('flushForClose cancels pending debounce timer and writes immediately before shutdown; StrictMode dispose+revive stays functional', async () => {
  let latest = cloneWorkspace();
  let commitCount = 0;

  const queue = createPdfPositionQueue({
    debounceMs: 60_000,
    commitBatch: async (update) => {
      commitCount += 1;
      latest = update(latest);
      return true;
    },
  });

  // Simulate React StrictMode mount -> cleanup -> remount
  queue.dispose();
  queue.revive();

  void queue.schedule('demo', 'notes.pdf', 18);
  assert.equal(commitCount, 0, 'should still be waiting on debounce timer');
  await queue.flushForClose();
  assert.equal(commitCount, 1, 'flushForClose must bypass debounce timer and persist immediately');
  assert.deepEqual(latest.pdfPositions, [{ rootId: 'demo', path: 'notes.pdf', page: 18 }]);
});

test('E2E: rapid PDF turns in StudyStudio coalesce, q-before-close flushes before shutdown, and 503 failure blocks silent close until retried', { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'q-pdf-queue-e2e-'));
  const dataDir = join(dir, 'data');
  const app = createApp({ dataDirectory: dataDir, staticDirectory: resolve('dist'), deferBackgroundInit: true });
  let browser: Browser | undefined;
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    // Initialize default workspace and demo root, then replace demo PDF with a 6-page PDF
    await fetch(`${address}/api/workspace`);
    await fetch(`${address}/api/roots`);
    await writeFile(join(dataDir, 'examples', '教材示例.pdf'), createMultiPagePdf(6));

    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15_000);
    await page.route('**/api/ai/**', route => route.request().url().endsWith('/models')
      ? route.fulfill({ json: [] })
      : route.fulfill({ json: { status: 'disconnected' } }));

    let putCount = 0;
    let failWorkspacePut = false;
    let holdReview = false;
    const release = Promise.withResolvers<void>();
    await page.route('**/api/workspace', async (route) => {
      if (route.request().method() === 'PUT') {
        putCount += 1;
        if (holdReview) {
          holdReview = false;
          await release.promise;
        }
        if (failWorkspacePut) {
          return route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'simulated_unavailable', message: '模拟后端暂不可用' }),
          });
        }
      }
      return route.continue();
    });

    await page.goto(address);
    await page.getByRole('heading', { name: '习惯打卡' }).waitFor();
    await page.getByRole('navigation', { name: '课程列表' }).getByRole('link', { name: '线性代数', exact: true }).click();
    await page.getByRole('heading', { name: '线性代数', exact: true }).waitFor();
    await page.getByRole('button', { name: '精读画布', exact: true }).first().click();
    await page.locator('.studio-shell').waitFor();

    // Switch to the 6-page PDF inside StudyStudio
    const studio = page.locator('.studio-shell');
    await studio.getByRole('button', { name: /示例教材/ }).first().click();
    await page.locator('.studio-pdf-pages', { hasText: '1 / 6' }).waitFor();
    // Wait for any initial course-navigation save to settle before measuring PDF saves
    await delay(300);
    const baselinePuts = putCount;

    // Rapidly turn 4 pages (1 -> 2 -> 3 -> 4 -> 5) well within the 500ms debounce window
    const nextBtn = page.getByRole('button', { name: '下一页' });
    for (let i = 0; i < 4; i += 1) {
      await nextBtn.click();
    }
    await page.locator('.studio-pdf-pages', { hasText: '5 / 6' }).waitFor();

    // Immediately trigger Electron's exact q-before-close protocol before debounce timer expires
    const closeResult1 = await page.evaluate(async () => {
      const detail: Promise<unknown>[] = [];
      window.dispatchEvent(new CustomEvent('q-before-close', { detail }));
      await Promise.all(detail);
      return { count: detail.length };
    });
    assert.ok(closeResult1.count >= 2, 'both workspace and pdfQueue must register q-before-close hooks');
    assert.equal(putCount - baselinePuts, 1, `4 rapid page turns + immediate close should coalesce into 1 PUT, got ${putCount - baselinePuts}`);

    const afterTurn1 = await fetch(`${address}/api/workspace`).then(r => r.json()) as { workspace: Workspace };
    assert.deepEqual(
      afterTurn1.workspace.pdfPositions.filter(p => p.rootId === 'demo' && p.path === '教材示例.pdf'),
      [{ rootId: 'demo', path: '教材示例.pdf', page: 5 }],
    );

    // Returning to the saved page creates an identity transform. A subsequent close
    // must also settle, even when no new PUT wakes the workspace queue.
    await page.getByRole('button', { name: '上一页' }).click();
    await nextBtn.click();
    await delay(650);
    await page.evaluate(async () => {
      const detail: Promise<unknown>[] = [];
      window.dispatchEvent(new CustomEvent('q-before-close', { detail }));
      await Promise.all(detail);
    });
    assert.equal(putCount - baselinePuts, 1, 'unchanged page must not issue a PUT');

    // Hold a real review edit open while the user turns the page.
    await studio.locator('.textLayer span').filter({ hasText: 'PDF Queue E2E Page 5' }).first().evaluate(span => {
      window.getSelection()!.selectAllChildren(span);
      span.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    holdReview = true;
    const reviewPut = page.waitForRequest(req => req.method() === 'PUT' && req.url().endsWith('/api/workspace'));
    try {
      await studio.locator('.studio-ask-menu').getByRole('button', { name: '复习', exact: true }).click();
      await reviewPut;
      await nextBtn.click();
      await studio.locator('.studio-pdf-pages', { hasText: '6 / 6' }).waitFor();
    } finally {
      release.resolve();
    }
    await page.evaluate(async () => {
      const detail: Promise<unknown>[] = [];
      window.dispatchEvent(new CustomEvent('q-before-close', { detail }));
      await Promise.all(detail);
    });
    const merged = await fetch(`${address}/api/workspace`).then(r => r.json()) as { workspace: Workspace };
    assert.equal(merged.workspace.pdfPositions.find(p => p.path === '教材示例.pdf')?.page, 6);
    assert.equal(merged.workspace.home.reviewItems?.length, (afterTurn1.workspace.home.reviewItems?.length ?? 0) + 1);
    await page.getByRole('button', { name: '上一页' }).click();

    // Simulate backend 503 failure: turning page + dispatching q-before-close MUST reject (blocking silent exit)
    failWorkspacePut = true;
    await page.getByRole('button', { name: '上一页' }).click();
    await page.locator('.studio-pdf-pages', { hasText: '4 / 6' }).waitFor();

    const blockedClose = await page.evaluate(async () => {
      const detail: Promise<unknown>[] = [];
      window.dispatchEvent(new CustomEvent('q-before-close', { detail }));
      try {
        await Promise.all(detail);
        return { rejected: false, error: '' };
      } catch (err) {
        return { rejected: true, error: err instanceof Error ? err.message : String(err) };
      }
    });
    assert.equal(blockedClose.rejected, true, 'q-before-close must reject when PDF workspace save fails with 503');

    // Recover backend, exit studio, click retry save, and confirm page 4 is cleanly persisted and close succeeds
    failWorkspacePut = false;
    await studio.getByRole('button', { name: /退出精读|返回课程|返回/ }).first().click();
    await page.getByRole('button', { name: '重试保存' }).click();
    await page.getByRole('button', { name: '重试保存' }).waitFor({ state: 'detached' });

    const closeAfterRetry = await page.evaluate(async () => {
      const detail: Promise<unknown>[] = [];
      window.dispatchEvent(new CustomEvent('q-before-close', { detail }));
      await Promise.all(detail);
      return true;
    });
    assert.equal(closeAfterRetry, true);

    const afterRecovery = await fetch(`${address}/api/workspace`).then(r => r.json()) as { workspace: Workspace };
    assert.deepEqual(
      afterRecovery.workspace.pdfPositions.filter(p => p.rootId === 'demo' && p.path === '教材示例.pdf'),
      [{ rootId: 'demo', path: '教材示例.pdf', page: 4 }],
    );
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
