// Headless test harness: drives the page in Chrome, runs a list of steps, saves screenshots.
//   node tools/shot.mjs --url http://127.0.0.1:5174/ --steps steps.json --out shots
// Steps: {wait:ms} {eval:"js"} {shot:"name"} {drag:[x1,y1,x2,y2]} {wheel:dy} {click:[x,y]} {hold:[x,y,ms]} {key:"Space",ms}
import { chromium } from 'playwright-core';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const url = opt('url', 'http://127.0.0.1:5174/');
const outDir = opt('out', 'shots');
const stepsFile = opt('steps', null);
const steps = stepsFile ? JSON.parse(await readFile(stepsFile, 'utf8')) : [{ wait: 6000 }, { shot: 'default' }];
const width = Number(opt('width', 1600));
const height = Number(opt('height', 900));
const chrome = opt('chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe');
const angle = opt('angle', 'swiftshader');

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: [
    `--use-angle=${angle}`,
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--enable-webgl',
    '--autoplay-policy=no-user-gesture-required',
  ],
});
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
const logs = [];
page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.stack || e.message}`));

await page.goto(url, { waitUntil: 'load' });
try {
  await page.waitForFunction(() => window.__eot || getComputedStyle(document.getElementById('fallback')).display !== 'none', null, {
    timeout: 120000,
  });
} catch (e) {
  logs.push(`[harness] page never became ready: ${e.message}`);
}

for (const step of steps) {
  if (step.wait !== undefined) await page.waitForTimeout(step.wait);
  else if (step.eval) {
    const r = await page.evaluate(step.eval).catch((e) => `EVAL ERROR: ${e.message}`);
    if (r !== undefined) console.log(`eval> ${typeof r === 'string' ? r : JSON.stringify(r)}`);
  } else if (step.shot) {
    const file = path.join(outDir, `${step.shot}.png`);
    await page.screenshot({ path: file });
    console.log(`shot> ${file}`);
  } else if (step.drag) {
    const [x1, y1, x2, y2] = step.drag;
    await page.mouse.move(x1, y1);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) {
      await page.mouse.move(x1 + ((x2 - x1) * i) / 12, y1 + ((y2 - y1) * i) / 12);
      await page.waitForTimeout(30);
    }
    await page.mouse.up();
  } else if (step.wheel !== undefined) {
    await page.mouse.move(width / 2, height / 2);
    await page.mouse.wheel(0, step.wheel);
  } else if (step.click) {
    await page.mouse.click(step.click[0], step.click[1]);
  } else if (step.hold) {
    const [x, y, ms] = step.hold;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(ms);
    await page.mouse.up();
  } else if (step.key) {
    await page.keyboard.down(step.key);
    await page.waitForTimeout(step.ms || 100);
    await page.keyboard.up(step.key);
  }
}

console.log('--- console ---');
const seen = new Map();
for (const l of logs) {
  const key = l.slice(0, 200);
  seen.set(key, (seen.get(key) || 0) + 1);
}
for (const [l, n] of seen) console.log(n > 1 ? `${l}\n    (x${n})` : l);
console.log(`--- ${logs.length} console lines, ${seen.size} distinct ---`);
await browser.close();
