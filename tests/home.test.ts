import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appearanceSchema, defaultAppearance } from '../shared/appearance.ts';
import { commitHomePages, defaultHome, defaultWelcomeWeather, finishFocus, focusRemaining, getHomeLayout, getHomePages, habitStreak, homeSchema, learningAge, localDay, recordDay, stopwatchElapsed, streak } from '../shared/home.ts';
import { homeWidgetIds } from '../shared/homeWidgets.ts';
import { parseDashboardImport } from '../src/features/home/homeImport.ts';
import { noteSection } from '../src/features/home/homeNotes.ts';
import { findBestDropTarget, packHomeGrid } from '../src/features/home/packHomeGrid.ts';
import { applyWeatherToSky, formatMinuteClock, getWelcomeSky, getWelcomeSkyAtMinute, localMinuteOfDay, skyPresets } from '../src/features/home/welcomeSky.ts';
import { fetchLiveWeather, formatTemperature, mapWmoCode, parseCoordinates } from '../src/features/home/welcomeWeather.ts';
import { defaultPluginLibrary, installPlugin } from '../shared/plugins.ts';
import { emptyCourse, workspaceSchema } from '../shared/workspace.ts';
import { appearanceVariables, contrast, fonts } from '../src/features/settings/appearanceStyle.ts';

test('old workspace configuration opens with presentation and home defaults', () => {
  const { navigationPath: previousPath, ...legacyCourse } = emptyCourse('linear-algebra', '线性代数');
  assert.deepEqual(previousPath, ['数学基础']);
  const legacy = { schemaVersion: 1, activeCourseId: legacyCourse.id, courses: [legacyCourse] };
  const valid = workspaceSchema.parse(legacy);
  assert.deepEqual(valid.courses[0].navigationPath, ['数学基础']);
  assert.deepEqual(valid.appearance, defaultAppearance);
  assert.deepEqual(valid.home, defaultHome);
  valid.courses[0].navigationPath = [];
  assert.deepEqual(workspaceSchema.parse(valid).courses[0].navigationPath, []);
  valid.courses[0].navigationPath = ['非法/层级'];
  assert.equal(workspaceSchema.safeParse(valid).success, false);
});

test('home pages preserve legacy projection and normalize independent card configs', () => {
  const workspace = workspaceSchema.parse({ schemaVersion: 1, activeCourseId: null, courses: [] });
  const [primary] = getHomePages(workspace.home, workspace.plugins);
  const plain = commitHomePages(workspace, [primary], primary.id);
  assert.equal(plain.home.pages, undefined);
  assert.deepEqual(plain.home.layout, getHomeLayout(undefined, workspace.plugins));

  const card = { id: 'card_a123' as const, kind: 'countdown' as const, columns: 4, hidden: false,
    config: { title: '  考试  ', date: '2026-12-20', elapsed: false } };
  const secondary = { id: 'exam', title: '考试', cards: [card] };
  const saved = workspaceSchema.parse(commitHomePages(workspace, [primary, secondary], secondary.id));
  assert.deepEqual(saved.home.pages?.[1].cards[0].config, { ...card.config, title: '考试' });
  assert.equal(saved.home.activePageId, secondary.id);
  assert.deepEqual(saved.home.layout, plain.home.layout);
  assert.equal(homeSchema.safeParse({ ...saved.home, activePageId: 'missing' }).success, false);
  assert.equal(homeSchema.safeParse({ ...saved.home, pages: [primary, { ...secondary, cards: [card, card] }] }).success, false);
  const invalid = { ...card, id: 'countdown' };
  assert.equal(homeSchema.safeParse({ ...saved.home, pages: [primary, { ...secondary, cards: [invalid] }] }).success, false);
});

test('focus settlement persists session identity and stops after a long sleep', () => {
  const deadline = new Date(2026, 11, 8, 12).getTime();
  const home = { ...defaultHome, focusSettings: { autoStartBreak: true },
    timer: { ...defaultHome.timer, deadline, sessionId: 'fs_first' } };
  const fresh = finishFocus(home, deadline + 1000, 'fs_next');
  assert.equal(fresh.timer.mode, 'short');
  assert.equal(fresh.lastSettledSessionId, 'fs_first');
  assert.equal(fresh.timer.sessionId, 'fs_next');
  const woke = finishFocus(home, deadline + 60_000, 'fs_next');
  assert.equal(woke.timer.deadline, null);
  assert.equal(woke.focusHistory['2026-12-08'], 1);
  assert.equal(finishFocus(woke, deadline + 60_001), woke);
});

test('home layout preserves card choices and validates persisted entries', () => {
  const plugin = installPlugin({
    format: 'mlw-plugin', apiVersion: 1, id: 'counter', name: '计数器', version: '1.0.0',
    description: '', fields: [], code: 'return { view: [] };',
  });
  const library = { ...defaultPluginLibrary, packages: [plugin] };
  const layout = getHomeLayout(undefined, library);
  assert.deepEqual(layout.map(({ id }) => id), ['welcome', 'habits', 'focus', 'tasks', ...homeWidgetIds, 'plugin:counter']);
  assert.equal(homeWidgetIds.length, 14);
  assert.deepEqual(layout.find(({ id }) => id === 'stopwatch'), { id: 'stopwatch', columns: 4, hidden: true });
  assert.ok(layout.slice(4).every(({ hidden }) => hidden));
  assert.equal(layout.at(-1)?.hidden, true);
  const options = { ...defaultHome, layout: [{ id: 'habits', columns: 7, height: 320, hidden: true }, ...layout.filter(({ id }) => id !== 'habits')] };
  const restored = homeSchema.parse(JSON.parse(JSON.stringify(options)));
  assert.deepEqual(restored, options);
  assert.deepEqual(getHomeLayout(restored.layout, { ...library, packages: [{ ...plugin, showOnHome: true }] }).at(-1),
    { id: 'plugin:counter', columns: 6, hidden: false });
  assert.equal(homeSchema.safeParse({ ...options, layout: [...layout, layout[0]] }).success, false);
  assert.equal(homeSchema.safeParse({ ...options, layout: [{ ...layout[0], columns: 2 }] }).success, false);
  assert.equal(homeSchema.safeParse({ ...options, layout: [{ ...layout[0], columns: 13 }] }).success, false);
  assert.equal(homeSchema.safeParse({ ...options, layout: [{ ...layout[0], height: 80 }] }).success, false);
  assert.equal(homeSchema.safeParse({ ...options, layout: [{ ...layout[0], height: 1400 }] }).success, false);
});

test('homepage imports actual field shapes from the three Obsidian integration sources', () => {
  const parse = (kind: Parameters<typeof parseDashboardImport>[0], value: unknown) =>
    parseDashboardImport(kind, [{ name: 'fixture.json', text: JSON.stringify(value) }]);
  const schedule = parse('duowei', { fields: [
    { id: 'title', name: '任务' }, { id: 'date', name: '截止日期' },
    { id: 'state', name: '状态', options: [{ id: 'closed', name: '已完成' }] },
  ], records: [{ id: 'x', values: { title: '复习矩阵', date: '2026-11-18', state: 'closed' }, notePath: '复习/矩阵.md' }] });
  assert.deepEqual(schedule.entries.map(({ title, at, status, path }) => [title, at, status, path]),
    [['复习矩阵', '2026-11-18', '已完成', '复习/矩阵.md']]);
  const questions = parse('annotations', { questions: { q1: {
    stem: '说明特征值', answer: '示例答案', review: { dueAt: 1_800_000_000_000 }, sources: [{ path: '../private.md' }],
  } } });
  assert.equal(questions.entries[0].status, '待复习');
  assert.equal(questions.entries[0].path, undefined);
  const inbox = parse('wechat', { key: 'receipt1', message: { title: '今日学习', transcript: '录音文本', receivedAt: '2026-11-16T13:00:00Z' },
    receipts: { 'notes:a': { path: '收件箱/今天.md' } } });
  assert.equal(inbox.entries[0].body, '录音文本');
  assert.equal(inbox.entries[0].path, '收件箱/今天.md');
  assert.throws(() => parse('wechat', { bogus: [] }), /WeChat2Ob/u);
  const saved = homeSchema.parse({ ...defaultHome, widgets: {
    countdown: { title: '期末', date: '2026-12-01', elapsed: false },
    wechat: { source: 'fixture.json', entries: inbox.entries },
  } });
  assert.equal(saved.widgets?.wechat?.entries[0].title, '今日学习');
});

test('embedded note selects the correct section and preserves fenced heading text', () => {
  const note = ['---', 'title: tags', '---', '# 上一节', '文本', '## 目标', '```md', '## 示例标题', '```', '### 例子', '正文', '## 下一节'].join('\n');
  assert.equal(noteSection(note, '目标'), ['## 目标', '```md', '## 示例标题', '```', '### 例子', '正文'].join('\n'));
  assert.equal(noteSection(note, '示例标题'), undefined);
  assert.equal(noteSection(note, '')?.startsWith('# 上一节'), true);
});

test('weekly habit streak spans the ISO year boundary and excludes future days', () => {
  const home = { ...defaultHome, habits: [{ id: 'read', title: '阅读', weeklyTarget: 2 }],
    checkIns: {
      '2025-12-22': ['read'], '2025-12-28': ['read'],
      '2025-12-29': ['read'], '2025-12-31': ['read'],
      '2026-01-05': ['read'], '2026-01-08': ['read'],
    } };
  assert.deepEqual(habitStreak(home, 'read', new Date(2026, 0, 6)), { progress: 1, target: 2, weeks: 2 });
});

test('learning age uses a chosen start or the earliest recorded activity', () => {
  const workspace = workspaceSchema.parse({ schemaVersion: 1, activeCourseId: null, courses: [] });
  assert.equal(learningAge(workspace, '2026-12-09'), undefined);
  const tracked = { ...workspace, home: { ...workspace.home, focusHistory: { '2026-11-30': 1 }, checkIns: { '2026-12-01': ['read'] } } };
  assert.equal(learningAge(tracked, '2026-12-09'), 10);
  assert.equal(learningAge({ ...tracked, home: { ...tracked.home,
    welcome: { clock: true, courseCount: true, learningSince: '2026-12-08' } } }, '2026-12-09'), 2);
});

test('home validates habit references and calculates its streak from real local dates', () => {
  const now = new Date(2026, 10, 16, 12);
  const home = structuredClone(defaultHome);
  home.checkIns = recordDay(home.checkIns, '2026-11-14', ['read']);
  home.checkIns = recordDay(home.checkIns, '2026-11-15', ['practice']);
  assert.equal(streak(home, now), 2);
  home.checkIns = recordDay(home.checkIns, localDay(now), ['review']);
  assert.equal(streak(home, now), 3);
  assert.equal(homeSchema.safeParse(home).success, true);
  home.checkIns = recordDay(home.checkIns, localDay(now), ['missing']);
  assert.equal(homeSchema.safeParse(home).success, false);
});

test('focus completion uses the saved deadline and counts each focus session once', () => {
  const home = structuredClone(defaultHome);
  const end = new Date(2026, 10, 16, 12).getTime();
  home.timer = { ...home.timer, deadline: end, label: '复习' };
  assert.equal(focusRemaining(home.timer, end - 35_100), 36);
  assert.equal(finishFocus(home, end - 1), home);
  const completed = finishFocus(home, end + 1000);
  assert.equal(completed.focusHistory['2026-11-16'], 1);
  assert.equal(finishFocus(completed, end + 1000), completed);
  assert.equal(completed.timer.seconds, 0);
  const breakTimer = { ...completed, timer: { ...completed.timer, mode: 'short' as const, deadline: end } };
  assert.deepEqual(finishFocus(breakTimer, end + 1000).focusHistory, completed.focusHistory);
});

test('focus remains pausable when the clock moves backward', () => {
  const now = Date.UTC(2026, 10, 16, 12);
  const home = homeSchema.parse({ ...defaultHome, timer: {
    mode: 'short', deadline: now + 3_600_000, seconds: 300, label: '',
  } });
  const paused = { ...home.timer, deadline: null, seconds: focusRemaining(home.timer, now) };
  assert.equal(paused.seconds, 300);
  assert.equal(focusRemaining({ ...paused, seconds: 9999 }, now), 300);
  assert.equal(homeSchema.safeParse({ ...home, timer: paused }).success, true);
});

test('running stopwatch can be paused at the saved duration limit', () => {
  const now = Date.UTC(2026, 10, 16, 12);
  const stopwatch = { elapsedMs: Number.MAX_SAFE_INTEGER - 10, startedAt: now };
  const home = homeSchema.parse({ ...defaultHome, widgets: { stopwatch } });
  assert.equal(stopwatchElapsed(stopwatch, now - 30), stopwatch.elapsedMs);
  assert.equal(stopwatchElapsed(stopwatch, now + 5), stopwatch.elapsedMs + 5);
  const elapsedMs = stopwatchElapsed(stopwatch, now + 30);
  assert.equal(elapsedMs, Number.MAX_SAFE_INTEGER);
  assert.equal(homeSchema.safeParse({ ...home, widgets: { stopwatch: { elapsedMs, startedAt: null } } }).success, true);
});

test('appearance font choices have distinct Chinese faces before their shared fallbacks', () => {
  assert.equal(new Set(Object.values(fonts).map(({ stack }) => stack)).size, 4);
  for (const [key, family] of Object.entries({ system: '"Microsoft YaHei UI"', sans: 'DengXian', serif: 'SimSun', mono: 'SimHei' })) {
    const stack = fonts[key as keyof typeof fonts].stack;
    assert.ok(stack.includes(family), key + ' includes ' + family);
    const sharedFallback = stack.indexOf('"Microsoft YaHei UI"');
    if (key !== 'system' && sharedFallback >= 0) assert.ok(stack.indexOf(family) < sharedFallback, key + ' uses its Chinese face first');
  }
});

test('appearance text and buttons retain contrast on custom light and dark colors', () => {
  for (const background of ['#f6f5f1', '#13151a', '#777777', '#787878', '#ff0000', '#003911']) {
    const variables = appearanceVariables({ ...defaultAppearance, background, accent: background });
    for (const color of [variables['--text'], variables['--muted'], variables['--accent'], variables['--danger']]) {
      for (const surface of ['--canvas', '--surface', '--sidebar', '--input', '--accent-soft'] as const) {
        assert.ok(contrast(color, variables[surface]) >= 4.5, color + ' on ' + variables[surface]);
      }
    }
    assert.ok(contrast(variables['--primary'], variables['--primary-text']) >= 4.5);
  }
});

test('older appearance settings receive glass defaults with their existing color and font', () => {
  const previous = { background: '#211e2a', accent: '#b59cf6', fontFamily: 'serif', fontSize: 17 };
  assert.deepEqual(appearanceSchema.parse(previous), { ...previous, dialogTransparency: null, dialogTint: null, liquidGlass: false });
  assert.equal(appearanceSchema.safeParse({ ...previous, dialogTransparency: 41 }).success, false);
  assert.equal(appearanceSchema.safeParse({ ...previous, dialogTint: 'transparent' }).success, false);
  assert.equal(appearanceSchema.safeParse({ ...previous, liquidGlass: 'yes' }).success, false);
});

test('glass dialog foreground colors retain contrast at maximum transparency', () => {
  for (const background of ['#f6f5f1', '#13151a', '#777777', '#787878']) {
    for (const dialogTint of [null, '#000000', '#ffffff', '#b419fa']) {
      const variables = appearanceVariables({ ...defaultAppearance, background, dialogTint, dialogTransparency: 40 });
      assert.equal(variables['--glass-opacity'], '60%');
      const dark = variables['--scheme'] === 'dark';
      const glassBase = variables['--glass-base'];
      const [red, green, blue, amount] = variables['--glass-scrim'].match(/[\d.]+/gu)!.map(Number);
      const throughGlass = '#' + [red, green, blue].map((scrimChannel, index) => {
        const base = parseInt(glassBase.slice(1 + index * 2, 3 + index * 2), 16);
        const backdrop = Math.round(scrimChannel * amount + (dark ? 255 * (1 - amount) : 0));
        const blended = Math.round(base * .6 + backdrop * .4);
        return Math.round(dark ? blended * .93 + 255 * .07 : blended).toString(16).padStart(2, '0');
      }).join('');
      for (const color of ['--glass-text', '--glass-muted', '--glass-accent', '--glass-danger'] as const) {
        assert.ok(contrast(variables[color], throughGlass) >= 4.5, color + ' on ' + throughGlass);
      }
    }
  }
});

test('welcome sky interpolates valid colors across 24 hours and wraps midnight smoothly', () => {
  const hex = /^#[0-9a-f]{6}$/u;
  const rgb = (value: string) => [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16));
  const dist = (a: string, b: string) => rgb(a).reduce((sum, channel, i) => sum + Math.abs(channel - rgb(b)[i]), 0);

  for (let minute = 0; minute < 1440; minute += 15) {
    const sky = getWelcomeSkyAtMinute(minute);
    assert.match(sky.colorA, hex);
    assert.match(sky.colorB, hex);
    assert.match(sky.colorC, hex);
    assert.ok(sky.dayProgress >= 0 && sky.dayProgress <= 1);
  }
  const beforeMidnight = getWelcomeSkyAtMinute(1439);
  const atMidnight = getWelcomeSkyAtMinute(0);
  assert.ok(dist(beforeMidnight.colorA, atMidnight.colorA) <= 3);
  assert.ok(dist(beforeMidnight.colorB, atMidnight.colorB) <= 3);

  const dawn = getWelcomeSkyAtMinute(skyPresets.find((p) => p.phase === 'dawn')!.minute);
  const dusk = getWelcomeSkyAtMinute(skyPresets.find((p) => p.phase === 'dusk')!.minute);
  const night = getWelcomeSkyAtMinute(skyPresets.find((p) => p.phase === 'night')!.minute);
  assert.equal(skyPresets.length, 6);
  assert.ok(dist(dawn.colorA, night.colorA) > 120);
  assert.ok(dist(dusk.colorA, night.colorA) > 120);

  const rainyAfternoon = applyWeatherToSky(getWelcomeSkyAtMinute(810), 'rain');
  assert.match(rainyAfternoon.colorA, hex);
  assert.notEqual(rainyAfternoon.colorA, getWelcomeSkyAtMinute(810).colorA);
  assert.equal(rainyAfternoon.poem, '细雨微凉');
  const [dr, , db] = rgb(applyWeatherToSky(getWelcomeSkyAtMinute(1080), 'rain').colorA);
  assert.ok(db > dr, 'rainy dusk primary sky stays cool & clear instead of muddy brown');
  assert.equal(applyWeatherToSky(getWelcomeSkyAtMinute(810), 'cloudy').poem, '云淡风轻');
  assert.equal(applyWeatherToSky(night, 'clear').colorA, night.colorA);

  // Real local sunrise/sunset adapts phases accurately across seasons & longitudes.
  const nanjingWinter = { sunriseMinute: 6 * 60 + 51, sunsetMinute: 17 * 60 + 1 };
  assert.equal(getWelcomeSkyAtMinute(6 * 60 + 40, nanjingWinter).phase, 'dawn');
  assert.equal(getWelcomeSkyAtMinute(10 * 60, nanjingWinter).phase, 'morning');
  assert.equal(getWelcomeSkyAtMinute(14 * 60, nanjingWinter).phase, 'afternoon');
  assert.equal(getWelcomeSkyAtMinute(17 * 60 + 1, nanjingWinter).phase, 'dusk');
  assert.equal(getWelcomeSkyAtMinute(18 * 60, nanjingWinter).phase, 'evening');
  assert.equal(getWelcomeSkyAtMinute(18 * 60, nanjingWinter).label, '入夜');
  assert.equal(getWelcomeSkyAtMinute(22 * 60 + 21, nanjingWinter).phase, 'night');
  assert.equal(getWelcomeSkyAtMinute(22 * 60 + 21, nanjingWinter).label, '深夜');
  for (let minute = 0; minute < 1440; minute += 15) {
    const s = getWelcomeSkyAtMinute(minute, nanjingWinter);
    assert.match(s.colorA, hex);
    assert.match(s.colorB, hex);
    assert.match(s.colorC, hex);
  }
  assert.ok(dist(getWelcomeSkyAtMinute(1439, nanjingWinter).colorA, getWelcomeSkyAtMinute(0, nanjingWinter).colorA) <= 3);

  const urumqiWinter = { sunriseMinute: 9 * 60 + 42, sunsetMinute: 18 * 60 + 34 };
  assert.equal(getWelcomeSkyAtMinute(8 * 60 + 30, urumqiWinter).phase, 'night');
  assert.equal(getWelcomeSkyAtMinute(9 * 60 + 30, urumqiWinter).phase, 'dawn');
  assert.equal(getWelcomeSkyAtMinute(18 * 60 + 30, urumqiWinter).phase, 'dusk');

  const utcMoment = new Date('2026-12-08T14:21:00Z'); // 22:21 UTC+8, 14:21 UTC+0
  assert.equal(formatMinuteClock(localMinuteOfDay(utcMoment, 8 * 3600)), '22:21');
  assert.equal(formatMinuteClock(localMinuteOfDay(utcMoment, 0)), '14:21');
  assert.equal(getWelcomeSky(utcMoment, { solar: nanjingWinter, utcOffsetSeconds: 8 * 3600 }).phase, 'night');
  assert.equal(getWelcomeSky(utcMoment, { solar: { sunriseMinute: 7 * 60 + 53, sunsetMinute: 15 * 60 + 52 }, utcOffsetSeconds: 0 }).phase, 'afternoon');
});

test('welcome weather validates schema, parses WMO codes and fetches via public-source proxy', async (t) => {
  const valid = homeSchema.parse({
    ...defaultHome,
    welcome: { clock: true, courseCount: true, weather: { ...defaultWelcomeWeather, enabled: true, mode: 'manual', condition: 'rain', temperature: '14', note: '上海' } },
  });
  assert.equal(valid.welcome?.weather?.condition, 'rain');
  assert.equal(homeSchema.safeParse({
    ...defaultHome,
    welcome: { clock: true, courseCount: true, weather: { ...defaultWelcomeWeather, condition: 'tornado' } },
  }).success, false);

  assert.equal(mapWmoCode(0).condition, 'clear');
  assert.equal(mapWmoCode(0, 40).condition, 'wind');
  assert.equal(mapWmoCode(61).condition, 'rain');
  assert.equal(mapWmoCode(73).condition, 'snow');
  assert.equal(mapWmoCode(95).condition, 'storm');
  assert.deepEqual(parseCoordinates('31.23， 121.47'), { latitude: 31.23, longitude: 121.47 });
  assert.equal(parseCoordinates('95, 120'), null);
  assert.equal(formatTemperature('18', 'c'), '18°C');
  assert.equal(formatTemperature('12~19', 'f'), '12~19°F');
  assert.equal(formatTemperature('21℃', 'c'), '21℃');

  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    const payload = JSON.parse(String(init?.body ?? '{}')) as { url: string };
    urls.push(payload.url);
    if (payload.url.startsWith('https://geocoding-api.open-meteo.com/')) {
      return Response.json({ text: JSON.stringify({ results: [{ name: '上海', latitude: 31.23, longitude: 121.47 }] }) });
    }
    return Response.json({
      text: JSON.stringify({
        utc_offset_seconds: 28800,
        current: { temperature_2m: 16.4, apparent_temperature: 14.8, weather_code: 61, wind_speed_10m: 12, is_day: 1 },
        daily: { sunrise: ['2026-12-08T06:41'], sunset: ['2026-12-08T16:52'] },
      }),
    });
  });

  const live = await fetchLiveWeather('上海', 'c', true);
  assert.equal(live.city, '上海');
  assert.equal(live.condition, 'rain');
  assert.equal(live.temperature, 16);
  assert.equal(live.feelsLike, 15);
  assert.equal(live.sunrise, '06:41');
  assert.equal(live.sunset, '16:52');
  assert.equal(live.sunriseMinute, 6 * 60 + 41);
  assert.equal(live.sunsetMinute, 16 * 60 + 52);
  assert.equal(live.utcOffsetSeconds, 28800);
  assert.match(urls[1], /daily=sunrise,sunset&forecast_days=1/u);
  assert.equal(urls.length, 2);
  // Cached hit avoids extra network requests.
  const cached = await fetchLiveWeather('上海', 'c', false);
  assert.equal(cached.temperature, 16);
  assert.equal(urls.length, 2);
});

test('packHomeGrid fills right-column space under short cards and aligns symmetric sibling rows', () => {
  // Tall left RSS (560px) + short right pulse (220px) + hydro (290px) -> hydro packs right under pulse!
  const dense = packHomeGrid([
    { id: 'media', columns: 6, height: 560, locked: false },
    { id: 'plugin:today-pulse', columns: 6, height: 220, locked: true },
    { id: 'plugin:hydration-break', columns: 6, height: 290, locked: false },
    { id: 'plugin:ebbinghaus-review', columns: 6, height: 280, locked: false },
  ], 16, 12);
  const byId = new Map(dense.slots.map((s) => [s.id, s]));
  assert.deepEqual(byId.get('plugin:today-pulse'), {
    id: 'plugin:today-pulse', colStart: 6, colSpan: 6, top: 0, height: 220, stretched: false,
  });
  assert.deepEqual(byId.get('plugin:hydration-break'), {
    id: 'plugin:hydration-break', colStart: 6, colSpan: 6, top: 236, height: 290, stretched: false,
  });
  assert.equal(byId.get('plugin:ebbinghaus-review')?.top, 542);

  // Default balanced 4-card home stretches unlocked short sibling (delta 90 <= 180)
  const sym = packHomeGrid([
    { id: 'welcome', columns: 12, height: 220, locked: false },
    { id: 'habits', columns: 12, height: 260, locked: false },
    { id: 'focus', columns: 6, height: 240, locked: false },
    { id: 'tasks', columns: 6, height: 150, locked: false },
  ], 16, 12);
  const tasksSlot = sym.slots.find((s) => s.id === 'tasks')!;
  assert.equal(tasksSlot.height, 240);
  assert.equal(tasksSlot.stretched, true);

  // Does not bloat a short card beside a very tall neighbor (delta > 180)
  const asym = packHomeGrid([
    { id: 'media', columns: 6, height: 560, locked: false },
    { id: 'tasks', columns: 6, height: 180, locked: false },
  ], 16, 12);
  assert.equal(asym.slots.find((s) => s.id === 'tasks')?.height, 180);
});

test('findBestDropTarget supports left-grip overlap, direct pointer hit, and empty right-column pocket snap', () => {
  // User drags left card via far-left grip (cursor still in left column at x=160), right 30% overlaps right card
  const overlapHit = findBestDropTarget({
    dragId: 'plugin:hydration-break',
    pointer: { x: 160, y: 610 },
    dragRect: { left: 140, top: 580, width: 500, height: 280 },
    sourceRect: { left: 0, top: 580, width: 500, height: 280 },
    candidates: [
      { id: 'media', left: 0, top: 0, width: 500, height: 560 },
      { id: 'plugin:today-pulse', left: 516, top: 0, width: 500, height: 220 },
      { id: 'plugin:ebbinghaus-review', left: 516, top: 580, width: 500, height: 280 },
    ],
    packItems: [],
    gridWidth: 1016,
    gap: 16,
  });
  assert.equal(overlapHit?.id, 'plugin:ebbinghaus-review');
  assert.equal(overlapHit?.reason, 'overlap');

  // Dragging into empty right-column pocket below a short card separated by a full-width card
  const packItems = [
    { id: 'media' as const, columns: 6, height: 560, locked: false },
    { id: 'plugin:today-pulse' as const, columns: 6, height: 220, locked: true },
    { id: 'habits' as const, columns: 12, height: 240, locked: false },
    { id: 'plugin:hydration-break' as const, columns: 6, height: 280, locked: false },
  ];
  const pocketHit = findBestDropTarget({
    dragId: 'plugin:hydration-break',
    pointer: { x: 540, y: 270 },
    dragRect: { left: 520, top: 240, width: 500, height: 280 },
    sourceRect: { left: 0, top: 832, width: 500, height: 280 },
    candidates: [
      { id: 'media', left: 0, top: 0, width: 500, height: 560 },
      { id: 'plugin:today-pulse', left: 516, top: 0, width: 500, height: 220 },
      { id: 'habits', left: 0, top: 576, width: 1016, height: 240 },
    ],
    packItems,
    gridWidth: 1016,
    gap: 16,
  });
  assert.equal(pocketHit?.id, 'habits');
  assert.equal(pocketHit?.reason, 'pocket');

  // Grazing bottom-right edge of tall left card `media` while dragging right-column card does NOT yank it to top-left
  const packedPocket = [
    { id: 'media' as const, columns: 6, height: 560, locked: false },
    { id: 'focus' as const, columns: 6, height: 224, locked: true },
    { id: 'stopwatch' as const, columns: 6, height: 240, locked: true },
    { id: 'habits' as const, columns: 12, height: 240, locked: false },
  ];
  const graze = findBestDropTarget({
    dragId: 'stopwatch',
    pointer: { x: 460, y: 380 },
    dragRect: { left: 440, top: 356, width: 500, height: 240 },
    sourceRect: { left: 516, top: 240, width: 500, height: 240 },
    candidates: [
      { id: 'media', left: 0, top: 0, width: 500, height: 560 },
      { id: 'focus', left: 516, top: 0, width: 500, height: 224 },
      { id: 'habits', left: 0, top: 576, width: 1016, height: 240 },
    ],
    packItems: packedPocket,
    gridWidth: 1016,
    gap: 16,
  });
  assert.equal(graze, undefined);
});
