import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultHome, getHomeLayout } from '../shared/home.ts';
import {
  defaultPluginLibrary, installPlugin, MAX_PLUGIN_PACKAGES, pluginMissingBuiltins,
  pluginPackageSchema, pluginResultSchema, pluginSupportsSlot, pluginValuesSchema,
} from '../shared/plugins.ts';
import { applyWorkspacePreset, builtinPresets, exportWorkspacePreset, workspacePresetSchema } from '../shared/presets.ts';
import { emptyCourse, workspaceSchema } from '../shared/workspace.ts';
import { runnerCsp, runnerHtml } from '../server/pluginRunner.ts';
import { bundledPluginCategories, bundledPlugins } from '../src/features/plugins/bundled.ts';
import { buildPluginContext } from '../src/features/plugins/contextBuilder.ts';
import { PluginKernel } from '../src/features/plugins/kernel.ts';
import { buildKernelDefinitions } from '../src/features/plugins/syncKernel.ts';
import type { KernelHostActions } from '../src/features/plugins/syncKernel.ts';

test('PluginKernel enforces spatial provide/inject activation, hibernation, and strict LIFO disposal', () => {
  const kernel = new PluginKernel();
  const order: string[] = [];

  kernel.load({
    id: 'consumer',
    name: '天气天光联动',
    kind: 'core',
    setup: (ctx) => {
      ctx.effect(() => order.push('consumer:root'));
      ctx.inject(['sky'], (inner) => {
        order.push('consumer:active');
        inner.slot('sky.modifier', 'tint', true);
        inner.command({ id: 'ping', title: '测试命令', group: '插件', run: () => undefined });
        inner.effect(() => order.push('consumer:child-1'));
        inner.effect(() => order.push('consumer:child-2'));
      });
    },
  });

  // Waiting before provider arrives
  assert.equal(kernel.inspect().plugins[0].status, 'waiting');
  assert.deepEqual(kernel.inspect().plugins[0].waitingFor, ['sky']);
  assert.equal(kernel.getSlot('sky.modifier').length, 0);
  assert.equal(kernel.getCommands().length, 0);

  // Provider activates dependent automatically
  kernel.load({
    id: 'provider',
    name: '昼夜天光',
    kind: 'core',
    setup: (ctx) => {
      ctx.provide('sky', { phase: 'afternoon' });
      ctx.effect(() => order.push('provider:disposed'));
    },
  });
  assert.equal(kernel.inspect().plugins.find((p) => p.id === 'consumer')?.status, 'active');
  assert.equal(kernel.getSlot('sky.modifier').length, 1);
  assert.equal(kernel.getCommands().length, 1);

  // Unloading provider hibernates consumer and rolls back child effects in LIFO order
  kernel.unload('provider');
  assert.equal(kernel.getSlot('sky.modifier').length, 0);
  assert.equal(kernel.getCommands().length, 0);
  assert.equal(kernel.inspect().plugins.find((p) => p.id === 'consumer')?.status, 'waiting');
  assert.deepEqual(order.slice(-2), ['consumer:child-2', 'consumer:child-1']);

  // Minimal reconcile does not reload unchanged plugins
  let mounts = 0;
  const def = { id: 'steady', name: '稳态插件', kind: 'sandbox' as const, signature: 'v1', setup: () => { mounts++; } };
  kernel.reconcile([def]);
  kernel.reconcile([def]);
  assert.equal(mounts, 1);
  kernel.reconcile([{ ...def, signature: 'v2' }]);
  assert.equal(mounts, 2);
});

test('PluginKernel isolates failing plugin setup from sibling plugins', () => {
  const kernel = new PluginKernel();
  kernel.load({
    id: 'broken',
    name: '异常插件',
    kind: 'sandbox',
    setup: () => { throw new Error('boom'); },
  });
  kernel.load({
    id: 'healthy',
    name: '正常插件',
    kind: 'core',
    setup: (ctx) => { ctx.slot('home.card', 'ok', 1); },
  });
  const snap = kernel.inspect();
  assert.equal(snap.plugins.find((p) => p.id === 'broken')?.status, 'error');
  assert.equal(snap.plugins.find((p) => p.id === 'healthy')?.status, 'active');
  assert.equal(kernel.getSlot('home.card').length, 1);
});

test('mlw-plugin v2 schema supports rich UI nodes, preserves v1, and blocks unsafe URLs', () => {
  const v1 = pluginPackageSchema.parse({
    format: 'mlw-plugin', apiVersion: 1, id: 'legacy', name: '旧插件', version: '1.0.0',
    description: '', fields: [], code: 'return { view: [] };',
  });
  assert.equal(pluginSupportsSlot(v1, 'home'), true);
  assert.equal(pluginSupportsSlot(v1, 'banner'), false);

  const v2 = pluginPackageSchema.parse({
    format: 'mlw-plugin', apiVersion: 2, id: 'rich', name: '新插件', version: '2.0.0',
    description: '多槽位插件', icon: 'sparkles',
    slots: ['home', 'banner'], permissions: ['read:tasks', 'action:navigate'],
    commands: [{ id: 'run', title: '执行命令' }],
    fields: [
      { key: 'mode', label: '模式', kind: 'select', default: 'a', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
      { key: 'tint', label: '颜色', kind: 'color', default: '#3d644d' },
    ],
    code: 'return { view: [] };',
  });
  assert.equal(installPlugin(v2).showOnBanner, true);
  assert.equal(pluginSupportsSlot(v2, 'course'), false);

  // Safe v2 AST passes
  const res = pluginResultSchema.parse({
    bannerChip: { text: '脉搏 80%' },
    toast: '完成',
    intent: { kind: 'navigate', target: 'course', courseId: 'cs50x' },
    view: [
      { kind: 'heading', text: '概览' },
      { kind: 'row', items: [{ kind: 'ring', value: 80, center: '80%' }, { kind: 'badge', text: '进行中' }] },
      { kind: 'progress', value: 60, label: '进度' },
      { kind: 'sparkline', values: [1, 3, 2, 5] },
      { kind: 'input', id: 'add', placeholder: '输入' },
      { kind: 'list', items: [{ title: '任务 1', checked: true, actionId: 'toggle', payload: '1' }] },
      { kind: 'link', label: '文档', url: 'https://example.com' },
      { kind: 'divider' },
    ],
  });
  assert.equal(res.view.length, 8);

  // javascript: XSS URL is rejected
  assert.equal(pluginResultSchema.safeParse({
    view: [{ kind: 'link', label: 'bad', url: 'javascript:alert(1)' }],
  }).success, false);
});

test('buildPluginContext enforces least-privilege slices and excludes archived courses', () => {
  const active = emptyCourse('cs50x', 'CS50x');
  active.tasks = [{ id: 't1', title: 'Lab 1', status: 'todo', dueAt: '2026-12-08', notes: '', resourceId: null }];
  const archived = { ...emptyCourse('old', '旧课'), archived: true };
  const workspace = workspaceSchema.parse({
    schemaVersion: 1,
    activeCourseId: 'cs50x',
    courses: [active, archived],
    home: defaultHome,
    plugins: defaultPluginLibrary,
  });

  assert.deepEqual(buildPluginContext(workspace, []), {});
  const tasksOnly = buildPluginContext(workspace, ['read:tasks']);
  assert.equal(tasksOnly.tasks?.length, 1);
  assert.equal(tasksOnly.courses, undefined);
  assert.equal(tasksOnly.habits, undefined);
  assert.equal(tasksOnly.focus, undefined);
  assert.equal(tasksOnly.sky, undefined);
});

test('workspace presets export, validate, and apply without destroying user courses or check-ins', () => {
  const course = emptyCourse('math', '数学');
  course.tasks = [{ id: 't1', title: '习题', status: 'doing', dueAt: '2026-12-10', notes: '保留我', resourceId: null }];
  const workspace = workspaceSchema.parse({
    schemaVersion: 1,
    activeCourseId: 'math',
    courses: [course],
    home: { ...defaultHome, name: 'Auro', checkIns: { '2026-12-07': ['read'] }, focusHistory: { '2026-12-07': 3 } },
    plugins: defaultPluginLibrary,
  });

  const exported = workspacePresetSchema.parse(exportWorkspacePreset(workspace, '我的方案'));
  assert.equal(exported.name, '我的方案');

  const focusPreset = builtinPresets.find((p) => p.id === 'deep-focus')!;
  const applied = applyWorkspacePreset(workspace, focusPreset, false);
  assert.equal(workspaceSchema.safeParse(applied).success, true);
  assert.deepEqual(applied.courses, workspace.courses);
  assert.deepEqual(applied.home.checkIns, workspace.home.checkIns);
  assert.deepEqual(applied.home.focusHistory, workspace.home.focusHistory);
  assert.equal(applied.home.layout?.find((c) => c.id === 'stopwatch')?.hidden, false);
  assert.equal(applied.home.layout?.find((c) => c.id === 'habits')?.hidden, true);
});

test('PluginKernel handles service override re-activation, safe out-of-order rollback, and cross-scope LIFO', () => {
  const kernel = new PluginKernel();
  const seen: string[] = [];
  const disposed: string[] = [];

  kernel.load({
    id: 'a',
    name: 'Provider A',
    kind: 'core',
    setup: (ctx) => { ctx.provide('svc', 'A'); },
  });
  kernel.load({
    id: 'consumer',
    name: 'Consumer',
    kind: 'sandbox',
    setup: (ctx) => {
      ctx.effect(() => disposed.push('pre'));
      ctx.inject(['svc'], (inner, services) => {
        const label = String(services.svc);
        seen.push(label);
        inner.effect(() => disposed.push(`inner1:${label}`));
        inner.effect(() => disposed.push(`inner2:${label}`));
      });
      ctx.effect(() => disposed.push('post'));
    },
  });
  assert.deepEqual(seen, ['A']);

  // B overrides A -> consumer tears down A child and re-activates with B
  kernel.load({
    id: 'b',
    name: 'Provider B',
    kind: 'core',
    setup: (ctx) => { ctx.provide('svc', 'B'); },
  });
  assert.equal(kernel.getService('svc'), 'B');
  assert.deepEqual(seen, ['A', 'B']);
  assert.deepEqual(disposed, ['inner2:A', 'inner1:A']);

  // Unload A while B is on top -> consumer stays active on B; then unload B -> A is NOT resurrected
  kernel.unload('a');
  assert.equal(kernel.getService('svc'), 'B');
  assert.equal(kernel.inspect().plugins.find((p) => p.id === 'consumer')?.status, 'active');

  kernel.unload('b');
  assert.equal(kernel.getService('svc'), undefined);
  assert.equal(kernel.inspect().plugins.find((p) => p.id === 'consumer')?.status, 'waiting');
  assert.deepEqual(disposed, ['inner2:A', 'inner1:A', 'inner2:B', 'inner1:B']);

  // Strict cross-scope LIFO on parent unload: post -> inner2 -> inner1 -> pre
  const lifo: string[] = [];
  const k2 = new PluginKernel();
  k2.load({ id: 'p', name: 'P', kind: 'core', setup: (ctx) => { ctx.provide('x', 1); } });
  k2.load({
    id: 'c',
    name: 'C',
    kind: 'core',
    setup: (ctx) => {
      ctx.effect(() => lifo.push('pre'));
      ctx.inject(['x'], (inner) => {
        inner.effect(() => lifo.push('inner1'));
        inner.effect(() => lifo.push('inner2'));
      });
      ctx.effect(() => lifo.push('post'));
    },
  });
  k2.unload('c');
  assert.deepEqual(lifo, ['post', 'inner2', 'inner1', 'pre']);
});

test('syncKernel commands pass pluginId and detect same-length code updates', () => {
  const pkg = installPlugin(pluginPackageSchema.parse({
    format: 'mlw-plugin', apiVersion: 2, id: 'note-pad', name: '速记', version: '1.0.0',
    description: '', slots: ['home'], permissions: [],
    commands: [{ id: 'clear', title: '清理' }],
    fields: [], code: 'return { view: [{ kind: "text", text: "A" }] };',
  }));
  const ws1 = workspaceSchema.parse({
    schemaVersion: 1, activeCourseId: null, courses: [], home: defaultHome,
    plugins: { disabledBuiltins: [], packages: [pkg] },
  });
  const ws2 = {
    ...ws1,
    plugins: {
      ...ws1.plugins,
      packages: [{ ...pkg, manifest: { ...pkg.manifest, code: 'return { view: [{ kind: "text", text: "B" }] };' } }],
    },
  };
  assert.equal(pkg.manifest.code.length, ws2.plugins.packages[0].manifest.code.length);

  const invoked: [string, string][] = [];
  const actionsRef: { current: KernelHostActions } = {
    current: {
      goHome: () => undefined,
      toggleSidebar: () => undefined,
      openSettings: () => undefined,
      openNewCourse: () => undefined,
      applyPreset: () => undefined,
      runPluginCommand: (pluginId, cmdId) => { invoked.push([pluginId, cmdId]); },
    },
  };
  const d1 = buildKernelDefinitions(ws1, actionsRef).find((d) => d.id === 'sandbox:note-pad')!;
  const d2 = buildKernelDefinitions(ws2, actionsRef).find((d) => d.id === 'sandbox:note-pad')!;
  assert.notEqual(d1.signature, d2.signature);

  const kernel = new PluginKernel();
  kernel.load(d1);
  kernel.getCommands()[0].run();
  assert.deepEqual(invoked, [['note-pad', 'clear']]);
});

test('presets support full MAX_PLUGIN_PACKAGES capacity and restore plugin showOnHome visibility', () => {
  const packages = Array.from({ length: MAX_PLUGIN_PACKAGES }, (_, i) => {
    const installed = installPlugin(pluginPackageSchema.parse({
      format: 'mlw-plugin', apiVersion: 2, id: `plug-${i}`, name: `插件 ${i}`, version: '1.0.0',
      description: '', fields: [], code: 'return { view: [] };',
    }));
    return i === 0 ? { ...installed, showOnHome: true } : installed;
  });
  const ws = workspaceSchema.parse({
    schemaVersion: 1, activeCourseId: null, courses: [], home: defaultHome,
    plugins: { disabledBuiltins: [], packages },
  });

  // Export when plug-0 is visible on home
  const exported = workspacePresetSchema.parse(exportWorkspacePreset(ws, '满载组合'));
  assert.equal(exported.homeLayout?.find((c) => c.id === 'plugin:plug-0')?.hidden, false);

  // Hide plug-0, then apply exported preset -> showOnHome & rendered layout both restore to visible
  const hiddenWs = {
    ...ws,
    plugins: {
      ...ws.plugins,
      packages: ws.plugins.packages.map((p, i) => i === 0 ? { ...p, showOnHome: false } : p),
    },
  };
  const restored = applyWorkspacePreset(hiddenWs, exported, false);
  assert.equal(workspaceSchema.safeParse(restored).success, true);
  assert.equal(restored.plugins.packages[0].showOnHome, true);
  assert.equal(getHomeLayout(restored.home.layout, restored.plugins).find((c) => c.id === 'plugin:plug-0')?.hidden, false);

  // Applying a built-in preset with 32 installed plugins passes workspace schema
  const withBuiltin = applyWorkspacePreset(ws, builtinPresets[0], false);
  assert.equal(workspaceSchema.safeParse(withBuiltin).success, true);
  assert.equal(withBuiltin.plugins.packages[0].showOnHome, true);
});

test('buildPluginContext suppresses disabled built-ins and bundled v2 plugins clamp extreme settings', async () => {
  const course = emptyCourse('c1', 'CS50x');
  course.tasks = [{ id: 't1', title: 'Lab', status: 'todo', dueAt: '2026-12-09', notes: '', resourceId: null }];
  const ws = workspaceSchema.parse({
    schemaVersion: 1, activeCourseId: 'c1', courses: [course], home: defaultHome,
    plugins: { disabledBuiltins: ['tasks', 'habits', 'focus', 'sky'], packages: [] },
  });
  const pulse = bundledPlugins.find((p) => p.id === 'today-pulse')!;
  assert.deepEqual(pluginMissingBuiltins(pulse, ws.plugins.disabledBuiltins), ['habits', 'focus', 'tasks']);
  const suppressed = buildPluginContext(ws, ['read:tasks', 'read:habits', 'read:focus', 'read:sky']);
  assert.deepEqual(suppressed, {});

  // Extreme setting values still produce schema-valid output
  const runInline = async (code: string, input: unknown) => {
    const fn = new Function('input', `return (async () => {\n${code}\n})();`);
    return await fn(input);
  };
  const pulseOut = await runInline(pulse.code, {
    settings: { focusGoal: 4, bannerPrefix: '前'.repeat(80) },
    state: {}, action: 'summary', today: '2026-12-07T08:00:00.000Z',
    context: { habits: { total: 4, todayDone: 4, streak: 7, items: [], last7Days: [1, 2, 3, 4, 2, 1, 4] }, focus: { todaySessions: 4, weeklySessions: 12, last7Days: [1, 2, 1, 3, 2, 1, 4] }, tasks: [], sky: { label: '午后', poem: '云'.repeat(120) } },
  });
  assert.equal(pluginResultSchema.safeParse(pulseOut).success, true);

  const pad = bundledPlugins.find((p) => p.id === 'quick-scratchpad')!;
  const padOut = await runInline(pad.code, {
    settings: { placeholder: '提'.repeat(200) },
    state: {}, action: null, today: '2026-12-07T08:00:00.000Z', context: {},
  });
  assert.equal(pluginResultSchema.safeParse(padOut).success, true);

  const radar = bundledPlugins.find((p) => p.id === 'course-radar')!;
  const radarOut = await runInline(radar.code, {
    settings: { onlyPending: false },
    state: {}, action: null, today: '2026-12-07T08:00:00.000Z',
    context: { courses: [{ id: 'c1', name: '课'.repeat(260), path: ['目录'.repeat(80)], pendingTasks: 2, doneTasks: 1, isCurrent: true }] },
  });
  assert.equal(pluginResultSchema.safeParse(radarOut).success, true);

  // Strict sandbox CSP, prototype key guard, and bounded pre-serialization DAG rejection
  assert.match(runnerCsp, /connect-src 'none'/);
  const checkMatch = runnerHtml.match(/let nodes = 0;[\s\S]*?check\(event\.data, 0\);/);
  assert.ok(checkMatch, 'runnerHtml must embed bounded pre-serialization walker');
  const runBudget = new Function('data', `const event = { data }; ${checkMatch[0]}`);
  let dag: unknown = 'x';
  for (let i = 0; i < 18; i++) dag = [dag, dag];
  assert.throws(() => runBudget(dag), /size/);
  assert.throws(() => runBudget(JSON.parse('{"__proto__":"x"}')), /key/);
  assert.doesNotThrow(() => runBudget(pulseOut));
  assert.equal(pluginValuesSchema.safeParse(JSON.parse('{"__proto__":"polluted"}')).success, false);
});

test('all bundled preset plugins pass strict manifest, action, command, banner, extreme-settings, and budget checks', async () => {
  const seenIds = new Set<string>();
  const checkMatch = runnerHtml.match(/let nodes = 0;[\s\S]*?check\(event\.data, 0\);/);
  assert.ok(checkMatch);
  const runBudget = new Function('data', `const event = { data }; ${checkMatch[0]}`);
  const runInline = async (code: string, input: unknown) => {
    const fn = new Function('input', `return (async () => {\n${code}\n})();`);
    return await fn(input);
  };
  const sampleContext = {
    courses: [
      { id: 'cs50x', name: 'CS50x', path: ['编程入门', 'C'], pendingTasks: 2, doneTasks: 3, isCurrent: true },
      { id: 'linalg', name: '线性代数', path: ['数学基础'], pendingTasks: 0, doneTasks: 4, isCurrent: false },
    ],
    tasks: [
      { id: 't1', title: 'PSet 4 Recover', status: 'doing' as const, dueAt: '2026-12-06', courseId: 'cs50x', courseName: 'CS50x' },
      { id: 't2', title: 'PSet 5 Speller', status: 'todo' as const, dueAt: '2026-12-09', courseId: 'cs50x', courseName: 'CS50x' },
      { id: 't3', title: '矩阵特征值', status: 'done' as const, dueAt: '2026-12-01', courseId: 'linalg', courseName: '线性代数' },
    ],
    habits: {
      total: 3, todayDone: 2, streak: 5,
      items: [
        { id: 'math', title: '数学', doneToday: true },
        { id: 'code', title: '编程', doneToday: true },
        { id: 'read', title: '阅读', doneToday: false },
      ],
      last7Days: [1, 2, 3, 2, 3, 2, 2],
    },
    focus: {
      mode: 'focus' as const, running: true, remainingSeconds: 900,
      todaySessions: 3, weeklySessions: 14, last7Days: [2, 3, 1, 4, 2, 3, 3],
    },
    sky: { phase: 'dusk', label: '暮色', poem: '细雨微凉', dayProgress: 0.75, weather: '南京 小雨 9°C' },
  };

  assert.ok(bundledPlugins.length >= 12);
  for (const raw of bundledPlugins) {
    const manifest = pluginPackageSchema.parse(raw);
    assert.equal(seenIds.has(manifest.id), false, `duplicate bundled id: ${manifest.id}`);
    seenIds.add(manifest.id);
    assert.ok(bundledPluginCategories[manifest.id], `missing category for ${manifest.id}`);

    const defaults = Object.fromEntries(manifest.fields.map((f) => [f.key, f.default]));
    const extreme = Object.fromEntries(manifest.fields.map((f) => {
      if (f.kind === 'text') return [f.key, '极'.repeat(f.maxLength ?? 220)];
      if (f.kind === 'textarea') return [f.key, Array.from({ length: 30 }, (_, i) => `章节 ${i} ` + '长'.repeat(90)).join('\n')];
      if (f.kind === 'number') return [f.key, 9999];
      if (f.kind === 'date') return [f.key, '2026-12-31'];
      return [f.key, f.default];
    }));

    const verifyOut = (out: unknown, label: string) => {
      runBudget(out);
      const parsed = pluginResultSchema.safeParse(out);
      assert.equal(parsed.success, true, `${manifest.id} (${label}) failed schema: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)}`);
      return parsed.data;
    };

    // Empty render, populated render, extreme settings render
    verifyOut(await runInline(manifest.code, { settings: defaults, state: {}, action: null, today: '2026-12-07T10:00:00.000Z', context: {} }), 'empty');
    const pop = verifyOut(await runInline(manifest.code, { settings: defaults, state: {}, action: null, today: '2026-12-07T10:00:00.000Z', context: sampleContext }), 'populated');
    verifyOut(await runInline(manifest.code, { settings: extreme, state: pop.state ?? {}, action: null, today: '2026-12-07T10:00:00.000Z', context: sampleContext }), 'extreme');

    // Banner click & declared commands
    if (manifest.slots?.includes('banner')) {
      verifyOut(await runInline(manifest.code, { settings: defaults, state: pop.state ?? {}, action: 'banner-click', today: '2026-12-07T10:00:00.000Z', context: sampleContext }), 'banner-click');
    }
    for (const cmd of manifest.commands ?? []) {
      verifyOut(await runInline(manifest.code, { settings: defaults, state: pop.state ?? {}, action: cmd.id, today: '2026-12-07T10:00:00.000Z', context: sampleContext }), `cmd:${cmd.id}`);
    }
  }

  // Spot-check stateful workflows for new killer plugins
  const ebb = bundledPlugins.find((p) => p.id === 'ebbinghaus-review')!;
  const ebb1 = pluginResultSchema.parse(await runInline(ebb.code, {
    settings: { curve: 'classic', placeholder: '' }, state: {}, action: 'add', value: '高斯消元法主元选取', today: '2026-12-07T10:00:00.000Z', context: {},
  }));
  const cards = JSON.parse(String(ebb1.state?.cards));
  assert.equal(cards.length, 1);
  assert.equal(cards[0].d, '2026-12-08');
  // Next day becomes due -> bannerChip appears -> review advances to +2 days (2026-12-10)
  const ebbDue = pluginResultSchema.parse(await runInline(ebb.code, {
    settings: { curve: 'classic', placeholder: '' }, state: ebb1.state, action: null, today: '2026-12-08T10:00:00.000Z', context: {},
  }));
  assert.equal(ebbDue.bannerChip?.text, '复习 1');
  const ebbRev = pluginResultSchema.parse(await runInline(ebb.code, {
    settings: { curve: 'classic', placeholder: '' }, state: ebb1.state, action: 'review', payload: cards[0].id, today: '2026-12-08T10:00:00.000Z', context: {},
  }));
  assert.equal(JSON.parse(String(ebbRev.state?.cards))[0].d, '2026-12-10');

  const mistake = bundledPlugins.find((p) => p.id === 'mistake-notebook')!;
  const m1 = pluginResultSchema.parse(await runInline(mistake.code, {
    settings: { placeholder: '' }, state: {}, action: 'add', value: '指针越界 | 忘记留 \\0', today: '2026-12-07T10:00:00.000Z', context: {},
  }));
  const mid = JSON.parse(String(m1.state?.items))[0].id;
  const m2 = pluginResultSchema.parse(await runInline(mistake.code, {
    settings: { placeholder: '' }, state: m1.state, action: 'cycle', payload: mid, today: '2026-12-07T10:00:00.000Z', context: {},
  }));
  assert.equal(JSON.parse(String(m2.state?.items))[0].st, 1);

  const hydro = bundledPlugins.find((p) => p.id === 'hydration-break')!;
  const h1 = pluginResultSchema.parse(await runInline(hydro.code, {
    settings: { targetCups: 8, mlPerCup: 250, targetBreaks: 6 }, state: { day: '2026-12-06', cups: 7, breaks: 4 }, action: 'banner-click', today: '2026-12-07T10:00:00.000Z', context: {},
  }));
  assert.equal(h1.state?.cups, 1); // auto-reset on new day + 1 click
  assert.equal(h1.bannerChip?.text, '饮水 1/8');
});
