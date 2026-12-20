import { z } from 'zod';
import { fileLocationSchema, idSchema } from './actions.ts';
import { MAX_PLUGIN_PACKAGES, pluginSlotSchema } from './plugins.ts';
import type { PluginLibrary } from './plugins.ts';
import { homeWidgetCatalog, homeWidgetIds, homeWidgetSchemas, homeWidgetsSchema, shortcutsDisplaySchema } from './homeWidgets.ts';
import type { HomeWidgetConfigs, HomeWidgetId } from './homeWidgets.ts';
import type { Workspace } from './workspace.ts';

const homeBuiltinIds = ['welcome', 'habits', 'focus', 'tasks'] as const;
type HomeBuiltinId = typeof homeBuiltinIds[number] | HomeWidgetId;
export type HomeCardId = HomeBuiltinId | `plugin:${string}`;
const homeCardIdSchema = z.union([z.enum([...homeBuiltinIds, ...homeWidgetIds]), z.custom<`plugin:${string}`>(
  (value) => typeof value === 'string' && /^plugin:[a-zA-Z0-9_-]{1,80}$/u.test(value),
)]);
export const HOME_MIN_COLUMNS = 3;
export const HOME_MAX_COLUMNS = 12;
export const HOME_MIN_HEIGHT = 120;
export const HOME_MAX_HEIGHT = 1200;

export const MAX_HOME_LAYOUT_ITEMS = homeBuiltinIds.length + homeWidgetIds.length + MAX_PLUGIN_PACKAGES;

const cardGeometry = {
  columns: z.number().int().min(HOME_MIN_COLUMNS).max(HOME_MAX_COLUMNS),
  height: z.number().int().min(HOME_MIN_HEIGHT).max(HOME_MAX_HEIGHT).optional(),
  hidden: z.boolean(),
};
const homeLayoutSchema = z.array(z.strictObject({ id: homeCardIdSchema, ...cardGeometry }))
  .max(MAX_HOME_LAYOUT_ITEMS).refine((items) => new Set(items.map(({ id }) => id)).size === items.length, '首页组件重复');
export type HomeLayout = z.infer<typeof homeLayoutSchema>;
export type HomeCard = HomeLayout[number];

export const MAX_HOME_PAGES = 12;
export const MAX_HOME_PAGE_CARDS = 64;
export const MAX_HABITS = 16;
export const DEFAULT_HOME_PAGE_ID = 'default';
export type HomeInstanceId = HomeCardId | `card_${string}`;

export function isHomeWidgetId(kind: HomeCardId): kind is HomeWidgetId {
  return Object.hasOwn(homeWidgetSchemas, kind);
}

export const homeCardInstanceSchema = z.strictObject({
  id: z.union([homeCardIdSchema, z.custom<`card_${string}`>(
    (value) => typeof value === 'string' && /^card_[a-zA-Z0-9_-]{4,48}$/u.test(value),
  )]),
  kind: homeCardIdSchema,
  ...cardGeometry,
  title: z.string().trim().min(1).max(80).optional(),
  accent: z.string().trim().min(1).max(32).optional(),
  shortcutsDisplay: shortcutsDisplaySchema.optional(),
  config: z.unknown().optional(),
  pluginSlot: pluginSlotSchema.optional(),
}).transform((card, context) => {
  const canonical = card.id === card.kind;
  const plugin = card.kind.startsWith('plugin:');
  const widget = isHomeWidgetId(card.kind);
  if (!canonical && (!card.id.startsWith('card_') || (!widget && !plugin))) {
    context.issues.push({ code: 'custom', input: card.id, path: ['id'], message: '首页组件实例 ID 无效' });
  }
  if (card.shortcutsDisplay !== undefined && card.kind !== 'shortcuts') {
    context.issues.push({ code: 'custom', input: card.shortcutsDisplay, path: ['shortcutsDisplay'], message: '仅快捷入口支持此显示设置' });
  }
  if (card.pluginSlot !== undefined && (canonical || !plugin)) {
    context.issues.push({ code: 'custom', input: card.pluginSlot, path: ['pluginSlot'], message: '仅独立插件实例可保存插件数据' });
  }
  if (card.config === undefined) return card;
  if (canonical || !widget) {
    context.issues.push({ code: 'custom', input: card.config, path: ['config'], message: '仅独立组件实例可保存实例配置' });
    return z.NEVER;
  }
  const parsed = homeWidgetSchemas[card.kind as HomeWidgetId].safeParse(card.config);
  if (!parsed.success) {
    context.issues.push({ code: 'custom', input: card.config, path: ['config'], message: '首页组件实例配置无效' });
    return z.NEVER;
  }
  return { ...card, config: parsed.data };
});
export type HomeCardInstance = z.output<typeof homeCardInstanceSchema>;

export const homePageSchema = z.strictObject({
  id: idSchema,
  title: z.string().trim().min(1).max(40),
  icon: z.string().trim().min(1).max(32).optional(),
  cards: z.array(homeCardInstanceSchema).max(MAX_HOME_PAGE_CARDS)
    .refine((cards) => new Set(cards.map(({ id }) => id)).size === cards.length, '首页组件实例重复'),
});
export type HomePageConfig = z.output<typeof homePageSchema>;

const defaultHomeLayout: HomeLayout = [
  ...homeBuiltinIds.map((id): HomeCard => ({ id, columns: id === 'welcome' || id === 'habits' ? 12 : 6, hidden: false })),
  ...homeWidgetIds.map((id): HomeCard => ({ id, columns: homeWidgetCatalog[id].columns, hidden: true })),
];

export function pluginHomeId(id: string): `plugin:${string}` {
  return `plugin:${id}`;
}

export function getHomeLayout(layout: HomeLayout | undefined, plugins: PluginLibrary): HomeLayout {
  const installed = plugins.packages.map(({ manifest, showOnHome }): HomeCard => ({
    id: pluginHomeId(manifest.id), columns: 6, hidden: !showOnHome,
  }));
  const defaults = [...defaultHomeLayout, ...installed];
  const available = new Map(defaults.map((card) => [card.id, card]));
  const sorted: HomeLayout = [];
  for (const card of layout ?? []) {
    const fallback = available.get(card.id);
    if (!fallback) continue;
    sorted.push(card.id.startsWith('plugin:') ? { ...card, hidden: fallback.hidden } : card);
    available.delete(card.id);
  }
  return [...sorted, ...available.values()];
}

export function getHomePages(home: Home, plugins: PluginLibrary): HomePageConfig[] {
  const legacy = getHomeLayout(home.layout, plugins);
  if (!home.pages) return [{
    id: DEFAULT_HOME_PAGE_ID, title: '主页', cards: legacy.map((card) => ({ ...card, kind: card.id })),
  }];
  return home.pages.map((page, index) => {
    if (index !== 0) return page;
    const fallback = new Map(legacy.map((card) => [card.id, card]));
    const cards = page.cards.map((card) => {
      if (card.id !== card.kind) return card;
      const current = fallback.get(card.kind);
      fallback.delete(card.kind);
      return current && card.kind.startsWith('plugin:') ? { ...card, hidden: current.hidden } : card;
    });
    const available = MAX_HOME_PAGE_CARDS - cards.length;
    return { ...page, cards: [...cards, ...Array.from(fallback.values()).slice(0, available)
      .map((card) => ({ ...card, kind: card.id }))] };
  });
}

export function commitHomePages(workspace: Workspace, pages: HomePageConfig[], activePageId: string): Workspace {
  const primary = pages[0];
  const canon = primary.cards.flatMap(({ id, kind, columns, height, hidden }): HomeLayout =>
    id === kind ? [{ id: kind, columns, ...(height === undefined ? {} : { height }), hidden }] : []);
  const choices = new Map(canon.map((card) => [card.id, card.hidden]));
  const packages = workspace.plugins.packages.map((plugin) => ({
    ...plugin, showOnHome: !(choices.get(pluginHomeId(plugin.manifest.id)) ?? true),
  }));
  const plugins = { ...workspace.plugins, packages };
  const defaults = getHomeLayout(undefined, plugins);
  const supported = new Set(defaults.map(({ id }) => id));
  const layout = [...canon.filter(({ id }) => supported.has(id)),
    ...defaults.filter(({ id }) => !choices.has(id)).map((card) => ({ ...card, hidden: true }))];
  const { pages: _pages, activePageId: _activePageId, ...legacy } = workspace.home;
  const plain = pages.length === 1 && primary.id === DEFAULT_HOME_PAGE_ID && primary.title === '主页' && !primary.icon
    && primary.cards.every((card) => card.id === card.kind && !card.title && !card.accent && !card.shortcutsDisplay);
  return { ...workspace, plugins, home: { ...legacy, layout, ...(plain ? {} : { pages, activePageId }) } };
}

export const focusDurations = { focus: 25 * 60, short: 5 * 60, long: 15 * 60 } as const;
const modeSchema = z.enum(['focus', 'short', 'long']);
export type FocusMode = z.infer<typeof modeSchema>;
export const focusDeadlineLimit = 8_640_000_000_000_000;
export const MAX_FOCUS_SECONDS = 10800;
const timerSchema = z.strictObject({
  mode: modeSchema,
  seconds: z.number().int().min(0).max(MAX_FOCUS_SECONDS),
  deadline: z.number().int().positive().max(focusDeadlineLimit).nullable(),
  label: z.string().max(120),
  durationSeconds: z.number().int().min(60).max(MAX_FOCUS_SECONDS).optional(),
  round: z.number().int().min(1).max(12).optional(),
  sessionId: idSchema.optional(),
  courseId: idSchema.nullable().optional(),
  taskId: idSchema.nullable().optional(),
});
export type FocusTimer = z.infer<typeof timerSchema>;

const focusSettingsSchema = z.strictObject({
  focusMinutes: z.number().int().min(1).max(180).optional(),
  shortBreakMinutes: z.number().int().min(1).max(60).optional(),
  longBreakMinutes: z.number().int().min(1).max(60).optional(),
  roundsBeforeLongBreak: z.number().int().min(1).max(12).optional(),
  autoStartBreak: z.boolean().optional(),
  autoStartFocus: z.boolean().optional(),
});
export type FocusSettings = z.infer<typeof focusSettingsSchema>;
const homeGridSchema = z.strictObject({
  density: z.enum(['compact', 'comfortable', 'spacious']),
  width: z.enum(['standard', 'wide', 'full']),
});
export type HomeGridSettings = z.infer<typeof homeGridSchema>;
export const defaultHomeGrid: HomeGridSettings = { density: 'comfortable', width: 'standard' };

export function resolveFocusDurations(settings?: FocusSettings) {
  return {
    focus: (settings?.focusMinutes ?? 25) * 60,
    short: (settings?.shortBreakMinutes ?? 5) * 60,
    long: (settings?.longBreakMinutes ?? 15) * 60,
  };
}

const historyDayLimit = 3660;

export const weatherConditions = ['clear', 'partly', 'cloudy', 'fog', 'rain', 'heavyRain', 'storm', 'snow', 'wind'] as const;
export type WeatherCondition = typeof weatherConditions[number];
export const weatherProviderSchema = z.enum(['openmeteo', 'cma', 'qweather']);
export const weatherCandidateSchema = z.strictObject({
  id: z.string().trim().min(1).max(120),
  name: z.string().trim().min(1).max(120),
  detail: z.string().trim().max(240).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
});
export const welcomeWeatherSchema = z.strictObject({
  enabled: z.boolean(),
  mode: z.enum(['auto', 'manual']),
  city: z.string().trim().max(40),
  unit: z.enum(['c', 'f']),
  condition: z.enum(weatherConditions),
  temperature: z.string().trim().max(12),
  note: z.string().trim().max(30),
  linkSky: z.boolean(),
  provider: weatherProviderSchema.optional(),
  resolved: weatherCandidateSchema.optional(),
  includeAqi: z.boolean().optional(),
});
export type WelcomeWeather = z.infer<typeof welcomeWeatherSchema>;
export const wallpaperPresets = ['mist', 'coast', 'forest', 'dusk', 'sand', 'night'] as const;
const welcomeWallpaperSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('preset'), preset: z.enum(wallpaperPresets) }),
  z.strictObject({ kind: z.literal('local'), location: fileLocationSchema.refine(({ path }) => /\.(?:png|jpe?g|webp|gif)$/iu.test(path)) }),
]);
export type WelcomeWallpaper = z.infer<typeof welcomeWallpaperSchema>;
export const defaultWelcomeWeather: WelcomeWeather = {
  enabled: false,
  mode: 'auto',
  city: '',
  unit: 'c',
  condition: 'clear',
  temperature: '',
  note: '',
  linkSky: true,
};

export const homeSchema = z.strictObject({
  name: z.string().trim().max(40),
  layout: homeLayoutSchema.optional(),
  rssPolicy: z.strictObject({
    allowHttp: z.boolean().optional(),
    allowedHosts: z.array(z.string().trim().toLowerCase().max(253)
      .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)).min(1).max(100).optional(),
  }).optional(),
  pages: z.array(homePageSchema).min(1).max(MAX_HOME_PAGES).optional(),
  activePageId: idSchema.optional(),
  grid: homeGridSchema.optional(),
  widgets: homeWidgetsSchema.optional(),
  welcome: z.strictObject({
    clock: z.boolean(),
    courseCount: z.boolean(),
    showSeconds: z.boolean().optional(),
    showGoal: z.boolean().optional(),
    showLearningAge: z.boolean().optional(),
    learningSince: z.iso.date().optional(),
    wallpaper: welcomeWallpaperSchema.optional(),
    wallpaperOpacity: z.number().int().min(0).max(70).optional(),
    wallpaperTint: z.number().int().min(0).max(70).optional(),
    weather: welcomeWeatherSchema.optional(),
  }).optional(),
  habits: z.array(z.strictObject({
    id: idSchema, title: z.string().trim().min(1).max(25), weeklyTarget: z.number().int().min(1).max(7).optional(),
  })).max(MAX_HABITS),
  checkIns: z.record(z.iso.date(), z.array(idSchema).max(MAX_HABITS)),
  checkInNotes: z.record(z.iso.date(), z.string().trim().max(200)).optional(),
  timer: timerSchema,
  focusSettings: focusSettingsSchema.optional(),
  lastSettledSessionId: idSchema.optional(),
  focusHistory: z.record(z.iso.date(), z.number().int().min(1).max(999)),
  focusMinutesByDay: z.record(z.iso.date(), z.record(idSchema, z.number().int().min(1).max(1440))).optional(),
  reviewItems: z.array(z.strictObject({
    id: idSchema,
    kind: z.enum(['review', 'mistake']),
    title: z.string().trim().min(1).max(240),
    date: z.iso.date(),
    courseId: idSchema.optional(),
    anchor: z.strictObject({
      kind: z.enum(['markdown', 'pdf']),
      location: fileLocationSchema,
      title: z.string().trim().min(1).max(160),
      page: z.number().int().min(1).max(10000).optional(),
      heading: z.string().trim().min(1).max(160).optional(),
      excerpt: z.string().trim().min(1).max(240).optional(),
    }).optional(),
  })).max(300).optional(),
}).superRefine((home, context) => {
  const { timer } = home;
  const cap = timer.durationSeconds ?? Math.max(focusDurations[timer.mode], resolveFocusDurations(home.focusSettings)[timer.mode]);
  if (timer.seconds > cap) context.addIssue({ code: 'custom', message: '剩余时间超过本轮时长', path: ['timer', 'seconds'] });
  if (home.pages && new Set(home.pages.map(({ id }) => id)).size !== home.pages.length) {
    context.addIssue({ code: 'custom', message: '首页标签页 ID 重复', path: ['pages'] });
  }
  if (home.activePageId !== undefined && !home.pages?.some(({ id }) => id === home.activePageId)) {
    context.addIssue({ code: 'custom', message: '当前首页标签页不存在', path: ['activePageId'] });
  }
  const ids = new Set(home.habits.map(({ id }) => id));
  if (ids.size !== home.habits.length) context.addIssue({ code: 'custom', message: '习惯 ID 重复', path: ['habits'] });
  if (Object.keys(home.checkIns).length > historyDayLimit || Object.values(home.checkIns).some(
    (items) => new Set(items).size !== items.length || items.some((id) => !ids.has(id)),
  )) context.addIssue({ code: 'custom', message: '打卡记录无效或超过上限', path: ['checkIns'] });
  if (Object.keys(home.focusHistory).length > historyDayLimit) context.addIssue({ code: 'custom', message: '专注记录超过上限', path: ['focusHistory'] });
  if (Object.keys(home.focusMinutesByDay ?? {}).length > historyDayLimit) {
    context.addIssue({ code: 'custom', message: '专注分钟记录超过上限', path: ['focusMinutesByDay'] });
  }
});
export type Home = z.infer<typeof homeSchema>;
export type ReviewItem = NonNullable<Home['reviewItems']>[number];

// Raising the cap would make workspaces unreadable by older clients that still
// validate .max(300), so the limit stays and callers warn before it is hit.
export const REVIEW_ITEMS_LIMIT = 300;
export const REVIEW_ITEMS_WARN_AT = 270;

export function reviewCapacityNotice(count: number): string | undefined {
  if (count >= REVIEW_ITEMS_LIMIT) return `复习与错题已满 ${REVIEW_ITEMS_LIMIT} 条，请先在 Ctrl+K 的「复习与错题库」清理旧记录。`;
  if (count >= REVIEW_ITEMS_WARN_AT) return `复习与错题已用 ${count}/${REVIEW_ITEMS_LIMIT} 条，接近上限，可在 Ctrl+K 的「复习与错题库」清理旧记录。`;
  return undefined;
}

export function appendReview(home: Home, record: ReviewItem): Home {
  const items = home.reviewItems ?? [];
  if (items.length >= REVIEW_ITEMS_LIMIT) throw new Error('复习与错题记录已达到上限。请用 Ctrl+K 查找并清理旧记录。');
  return { ...home, reviewItems: [...items, record] };
}

export const defaultHome: Home = {
  name: '',
  habits: [{ id: 'read', title: '阅读' }, { id: 'practice', title: '做题' }, { id: 'review', title: '复盘' }],
  checkIns: {},
  timer: { mode: 'focus', seconds: focusDurations.focus, deadline: null, label: '' },
  focusHistory: {},
};

export function localDay(date: Date) {
  return [String(date.getFullYear()).padStart(4, '0'), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-');
}

export function learningAge(workspace: Workspace, today: string) {
  const explicit = workspace.home.welcome?.learningSince;
  const tracked = [
    ...Object.keys(workspace.home.checkIns),
    ...Object.keys(workspace.home.focusHistory),
    ...workspace.courses.flatMap(({ id }) => {
      const created = workspace.courseExplorer?.dates?.['course:' + id]?.created;
      return created ? [localDay(new Date(created))] : [];
    }),
  ].filter((date) => date <= today).sort()[0];
  const start = explicit ?? tracked;
  return start && start <= today ? Math.round((Date.parse(today) - Date.parse(start)) / 86_400_000) + 1 : undefined;
}

export function shiftDay(date: Date, days: number) {
  const result = new Date(date);
  result.setHours(12, 0, 0, 0);
  result.setDate(result.getDate() + days);
  return result;
}

export function streak(home: Home, now: Date) {
  let current = home.checkIns[localDay(now)]?.length ? now : shiftDay(now, -1);
  let days = 0;
  while (home.checkIns[localDay(current)]?.length) {
    days++;
    current = shiftDay(current, -1);
  }
  return days;
}

export function habitStreak(home: Home, id: string, now: Date) {
  const target = home.habits.find((habit) => habit.id === id)?.weeklyTarget ?? 1;
  let week = shiftDay(now, -((now.getDay() + 6) % 7));
  function count(start: Date, lastDay: string) {
    return Array.from({ length: 7 }, (_, index) => localDay(shiftDay(start, index)))
      .filter((day) => day <= lastDay && home.checkIns[day]?.includes(id)).length;
  }
  const progress = count(week, localDay(now));
  let weeks = Number(progress >= target);
  week = shiftDay(week, -7);
  while (count(week, localDay(now)) >= target) {
    weeks++;
    week = shiftDay(week, -7);
  }
  return { progress, target, weeks };
}

export function recordDay<T>(history: Record<string, T>, date: string, value: T) {
  const records = { ...history, [date]: value };
  const dates = Object.keys(records);
  if (dates.length > historyDayLimit) {
    for (const key of dates.sort().slice(0, dates.length - historyDayLimit)) delete records[key];
  }
  return records;
}

export function focusRemaining(timer: FocusTimer, now: number) {
  const cap = timer.durationSeconds ?? focusDurations[timer.mode];
  if (timer.deadline === null) return Math.min(cap, Math.max(0, Math.trunc(timer.seconds)));
  const remaining = Math.ceil((timer.deadline - now) / 1000);
  return Math.min(cap, Math.max(0, remaining));
}

export function stopwatchElapsed(stopwatch: NonNullable<HomeWidgetConfigs['stopwatch']>, now: number) {
  const { elapsedMs, startedAt } = stopwatch;
  const base = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(elapsedMs)));
  if (startedAt === null) return base;
  return Math.min(Number.MAX_SAFE_INTEGER, base + Math.max(0, Math.trunc(now - startedAt)));
}

export function finishFocus(home: Home, now: number, nextSessionId?: string): Home {
  const { timer, focusHistory } = home;
  if (timer.deadline === null || timer.deadline > now || (timer.sessionId && timer.sessionId === home.lastSettledSessionId)) return home;
  const date = localDay(new Date(timer.deadline));
  const { focusSettings } = home;
  const roundLimit = focusSettings?.roundsBeforeLongBreak ?? 4;
  const round = Math.min(timer.round ?? 1, roundLimit);
  const nextMode = timer.mode === 'focus' ? (round >= roundLimit ? 'long' : 'short') : 'focus';
  const auto = nextSessionId && now - timer.deadline <= 10_000
    && (timer.mode === 'focus' ? focusSettings?.autoStartBreak : focusSettings?.autoStartFocus);
  const duration = resolveFocusDurations(focusSettings)[nextMode];
  const focusMinutesByDay = home.focusMinutesByDay ?? {};
  const bucket = timer.courseId ?? 'unassigned';
  const minutes = Math.max(1, Math.round((timer.durationSeconds ?? resolveFocusDurations(focusSettings).focus) / 60));
  return {
    ...home,
    timer: auto ? { ...timer, mode: nextMode, durationSeconds: duration, seconds: duration,
      deadline: now + duration * 1000, sessionId: nextSessionId,
      round: timer.mode === 'short' ? Math.min(round + 1, roundLimit) : timer.mode === 'long' ? 1 : round }
      : { ...timer, deadline: null, seconds: 0 },
    ...(timer.sessionId ? { lastSettledSessionId: timer.sessionId } : {}),
    ...(timer.mode === 'focus' ? { focusMinutesByDay: recordDay(focusMinutesByDay, date, {
      ...focusMinutesByDay[date], [bucket]: Math.min(1440, (focusMinutesByDay[date]?.[bucket] ?? 0) + minutes),
    }) } : {}),
    focusHistory: timer.mode === 'focus' ? recordDay(focusHistory, date, Math.min(999, (focusHistory[date] ?? 0) + 1)) : focusHistory,
  };
}
