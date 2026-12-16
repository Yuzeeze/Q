'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { app, BaseWindow, WebContentsView, session } = require('electron');

const outPath = process.env.MLW_MEM_BENCH_OUT
  ? path.resolve(process.env.MLW_MEM_BENCH_OUT)
  : path.join(__dirname, 'results', 'memory_benchmark.json');

const decaySeconds = (process.env.MLW_MEM_DECAY_SECS || '0,10,60,300')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n >= 0);

app.setPath('userData', path.join(__dirname, 'user-data-mem-bench'));

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function sampleMemory() {
  const metrics = app.getAppMetrics();
  let workingSetKb = 0;
  let privateKb = 0;
  const byType = {};
  for (const m of metrics) {
    const ws = m.memory?.workingSetSize ?? 0;
    const priv = m.memory?.privateBytes ?? 0;
    workingSetKb += ws;
    privateKb += priv;
    if (!byType[m.type]) byType[m.type] = { count: 0, workingSetMb: 0, privateMb: 0 };
    byType[m.type].count += 1;
    byType[m.type].workingSetMb = Number((byType[m.type].workingSetMb + ws / 1024).toFixed(1));
    byType[m.type].privateMb = Number((byType[m.type].privateMb + priv / 1024).toFixed(1));
  }
  return {
    totalWorkingSetMb: Number((workingSetKb / 1024).toFixed(1)),
    totalPrivateMb: Number((privateKb / 1024).toFixed(1)),
    processCount: metrics.length,
    byType,
  };
}

function loadWithTimeout(wc, url, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      wc.removeListener('did-finish-load', onLoad);
      wc.removeListener('did-fail-load', onFail);
      resolve(status);
    };
    const onLoad = () => finish('ok');
    const onFail = (_e, _c, _d, _u, isMain) => { if (isMain) finish('fail'); };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    wc.once('did-finish-load', onLoad);
    wc.on('did-fail-load', onFail);
    wc.loadURL(url).catch(() => finish('error'));
  });
}

app.whenReady().then(async () => {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const webSess = session.fromPartition('persist:q-mem-bench');
  const win = new BaseWindow({ width: 1280, height: 800, show: false });
  win.showInactive();

  const shellView = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.contentView.addChildView(shellView);
  shellView.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
  await shellView.webContents.loadURL('data:text/html;charset=utf-8,<h1>Q Memory Bench Shell</h1>');
  await wait(800);

  const report = {
    timestamp: new Date().toISOString(),
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
    baselineShellOnly: sampleMemory(),
    cycles20: [],
    twoCachedRealViews: null,
    postCloseDecay: [],
  };

  // 1. 20 consecutive open/close cycles (Bilibili CS50x on cycles 1,5,10,15,20; example.com on others)
  const tCycles0 = performance.now();
  for (let i = 1; i <= 20; i++) {
    const heavy = i === 1 || i % 5 === 0;
    const url = heavy ? 'https://www.bilibili.com/video/BV1XQ6mBWEoS/' : 'https://example.com/';
    const view = new WebContentsView({
      webPreferences: { session: webSess, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
    });
    win.contentView.addChildView(view);
    view.setBounds({ x: 200, y: 48, width: 800, height: 700 });
    const status = await loadWithTimeout(view.webContents, url, heavy ? 15000 : 10000);
    if (heavy) await wait(1200);
    const openMem = sampleMemory();
    win.contentView.removeChildView(view);
    view.webContents.close({ waitForBeforeUnload: false });
    await wait(300);
    const closedMem = sampleMemory();
    if (heavy || i === 2 || i === 19) {
      report.cycles20.push({ cycle: i, url, status, whileOpen: openMem, afterClose: closedMem });
    }
  }
  report.cycles20DurationSec = Number(((performance.now() - tCycles0) / 1000).toFixed(1));

  // 2. Two real cached views simultaneously (Bilibili CS50x + Coursera) — matching "最多两个网页总实例"
  const view1 = new WebContentsView({
    webPreferences: { session: webSess, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
  });
  const view2 = new WebContentsView({
    webPreferences: { session: webSess, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
  });
  win.contentView.addChildView(view1);
  view1.setBounds({ x: 200, y: 48, width: 800, height: 700 });
  await loadWithTimeout(view1.webContents, 'https://www.bilibili.com/video/BV1XQ6mBWEoS/', 18000);
  await wait(2500);
  const oneRealViewMem = sampleMemory();

  win.contentView.addChildView(view2);
  view2.setBounds({ x: 200, y: 48, width: 800, height: 700 });
  view1.setVisible(false);
  await loadWithTimeout(view2.webContents, 'https://www.coursera.org/', 18000);
  await wait(2500);
  const twoRealViewsMem = sampleMemory();
  report.twoCachedRealViews = {
    oneBilibiliView: oneRealViewMem,
    twoViewsBilibiliPlusCoursera: twoRealViewsMem,
  };

  // 3. Close both views and measure decay at 0s, 10s, 60s, 300s (5 minutes)
  for (const v of [view1, view2]) {
    if (win.contentView.children.includes(v)) win.contentView.removeChildView(v);
    v.webContents.close({ waitForBeforeUnload: false });
  }
  const closeEpoch = performance.now();
  let lastTarget = 0;
  for (const sec of decaySeconds) {
    const deltaMs = Math.max(0, (sec - lastTarget) * 1000);
    if (deltaMs > 0) await wait(deltaMs);
    lastTarget = sec;
    report.postCloseDecay.push({
      targetSec: sec,
      actualElapsedSec: Number(((performance.now() - closeEpoch) / 1000).toFixed(1)),
      memory: sampleMemory(),
    });
    // Persist progress incrementally
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  }

  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log('MEM_BENCH_DONE:', outPath);
  console.log(JSON.stringify(report, null, 2));
  app.quit();
});
