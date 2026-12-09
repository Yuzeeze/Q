import { z } from 'zod';
import { appearanceSchema, defaultAppearance } from './appearance.ts';
import { getHomeLayout, HOME_MAX_COLUMNS, HOME_MAX_HEIGHT, HOME_MIN_COLUMNS, HOME_MIN_HEIGHT, MAX_HOME_LAYOUT_ITEMS, MAX_HOME_PAGE_CARDS, pluginHomeId } from './home.ts';
import type { HomeCardId, HomeLayout } from './home.ts';
import { builtinPlugins } from './plugins.ts';
import type { BuiltinPlugin } from './plugins.ts';
import type { Workspace } from './workspace.ts';

const builtinKeys = Object.keys(builtinPlugins) as [BuiltinPlugin, ...BuiltinPlugin[]];

const presetCardSchema = z.strictObject({
  id: z.string().min(1).max(100),
  columns: z.number().int().min(HOME_MIN_COLUMNS).max(HOME_MAX_COLUMNS),
  height: z.number().int().min(HOME_MIN_HEIGHT).max(HOME_MAX_HEIGHT).optional(),
  hidden: z.boolean(),
});

export const workspacePresetSchema = z.strictObject({
  format: z.literal('mlw-preset'),
  version: z.literal(1),
  id: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(40),
  description: z.string().trim().max(240),
  appearance: appearanceSchema.partial().optional(),
  disabledBuiltins: z.array(z.enum(builtinKeys)).max(builtinKeys.length)
    .refine((items) => new Set(items).size === items.length, '停用插件重复'),
  homeLayout: z.array(presetCardSchema).max(MAX_HOME_LAYOUT_ITEMS)
    .refine((items) => new Set(items.map(({ id }) => id)).size === items.length, '首页卡片重复').optional(),
  linkWeatherSky: z.boolean().optional(),
});
export type WorkspacePreset = z.infer<typeof workspacePresetSchema>;

export const builtinPresets: readonly WorkspacePreset[] = [
  {
    format: 'mlw-preset',
    version: 1,
    id: 'balanced',
    name: '均衡学习台',
    description: '启用全部核心插件：流动天光横幅、习惯打卡、番茄钟与学习待办。',
    disabledBuiltins: [],
    homeLayout: [
      { id: 'welcome', columns: 12, hidden: false },
      { id: 'habits', columns: 12, hidden: false },
      { id: 'focus', columns: 6, hidden: false },
      { id: 'tasks', columns: 6, hidden: false },
    ],
    linkWeatherSky: true,
  },
  {
    format: 'mlw-preset',
    version: 1,
    id: 'deep-focus',
    name: '深度专注舱',
    description: '收起冗余信息，突出番茄钟、正计时器与当前待办，适合冲刺复习。',
    disabledBuiltins: [],
    homeLayout: [
      { id: 'welcome', columns: 12, hidden: false },
      { id: 'focus', columns: 8, hidden: false },
      { id: 'stopwatch', columns: 4, hidden: false },
      { id: 'tasks', columns: 12, hidden: false },
      { id: 'habits', columns: 12, hidden: true },
    ],
    linkWeatherSky: true,
  },
  {
    format: 'mlw-preset',
    version: 1,
    id: 'cs-workbench',
    name: 'CS 刷题看板',
    description: '把任务看板、快捷入口、习惯热力图与番茄钟拼成高效工程工作台。',
    disabledBuiltins: [],
    homeLayout: [
      { id: 'welcome', columns: 12, hidden: false },
      { id: 'kanban', columns: 12, hidden: false },
      { id: 'habits', columns: 8, hidden: false },
      { id: 'focus', columns: 4, hidden: false },
      { id: 'shortcuts', columns: 6, hidden: false },
      { id: 'tasks', columns: 6, hidden: false },
    ],
    linkWeatherSky: true,
  },
  {
    format: 'mlw-preset',
    version: 1,
    id: 'quiet-night',
    name: '极简夜读',
    description: '切换柔和夜读深色外观，只保留天光横幅、番茄钟与每日一言。',
    appearance: {
      background: '#201e23',
      accent: '#b89ff6',
      fontFamily: 'serif',
    },
    disabledBuiltins: [],
    homeLayout: [
      { id: 'welcome', columns: 12, hidden: false },
      { id: 'focus', columns: 7, hidden: false },
      { id: 'quote', columns: 5, hidden: false },
      { id: 'habits', columns: 12, hidden: true },
      { id: 'tasks', columns: 6, hidden: true },
    ],
    linkWeatherSky: true,
  },
];

export function exportWorkspacePreset(workspace: Workspace, name = '我的工作台组合', description = '由 My Learning Workspace 导出的插件与布局组合包（不含课程笔记与个人打卡记录）。'): WorkspacePreset {
  const layout = getHomeLayout(workspace.home.layout, workspace.plugins);
  return {
    format: 'mlw-preset',
    version: 1,
    id: 'custom-' + Date.now().toString(36),
    name: name.trim().slice(0, 40) || '我的工作台组合',
    description: description.trim().slice(0, 240),
    appearance: { ...defaultAppearance, ...workspace.appearance },
    disabledBuiltins: [...workspace.plugins.disabledBuiltins],
    homeLayout: layout.map(({ id, columns, height, hidden }) => ({
      id,
      columns,
      ...(height !== undefined ? { height } : {}),
      hidden,
    })),
    ...(workspace.home.welcome?.weather ? { linkWeatherSky: workspace.home.welcome.weather.linkSky } : {}),
  };
}

export function applyWorkspacePreset(workspace: Workspace, preset: WorkspacePreset, includeAppearance = true): Workspace {
  const pluginVisibility = new Map<string, boolean>();
  for (const item of preset.homeLayout ?? []) {
    if (item.id.startsWith('plugin:')) pluginVisibility.set(item.id, !item.hidden);
  }
  const nextPlugins = {
    ...workspace.plugins,
    disabledBuiltins: [...preset.disabledBuiltins],
    packages: pluginVisibility.size > 0
      ? workspace.plugins.packages.map((pkg) => {
          const explicit = pluginVisibility.get(pluginHomeId(pkg.manifest.id));
          return explicit === undefined || explicit === pkg.showOnHome ? pkg : { ...pkg, showOnHome: explicit };
        })
      : workspace.plugins.packages,
  };
  let nextLayout: HomeLayout | undefined = workspace.home.layout;
  if (preset.homeLayout) {
    const base = getHomeLayout(workspace.home.layout, nextPlugins);
    const known = new Map(base.map((card) => [card.id as string, card]));
    const ordered: HomeLayout = [];
    const seen = new Set<string>();
    for (const item of preset.homeLayout) {
      const existing = known.get(item.id);
      if (!existing || seen.has(item.id)) continue;
      seen.add(item.id);
      ordered.push({
        id: existing.id as HomeCardId,
        columns: item.columns,
        ...(item.height !== undefined ? { height: item.height } : {}),
        hidden: item.hidden,
      });
    }
    for (const card of base) {
      if (seen.has(card.id)) continue;
      ordered.push({ ...card, hidden: card.id.startsWith('plugin:') ? card.hidden : true });
    }
    nextLayout = ordered;
  }

  const nextWelcome = workspace.home.welcome?.weather && preset.linkWeatherSky !== undefined
    ? {
        ...workspace.home.welcome,
        weather: { ...workspace.home.welcome.weather, linkSky: preset.linkWeatherSky },
      }
    : workspace.home.welcome;

  return {
    ...workspace,
    appearance: includeAppearance && preset.appearance
      ? { ...workspace.appearance, ...preset.appearance }
      : workspace.appearance,
    plugins: nextPlugins,
    home: {
      ...workspace.home,
      ...(nextLayout ? { layout: nextLayout } : {}),
      ...(preset.homeLayout && nextLayout && workspace.home.pages ? {
        pages: workspace.home.pages.map((page, index) => {
          if (index !== 0) return page;
          const previous = new Map(page.cards.map((card) => [card.id, card]));
          const instances = page.cards.filter(({ id, kind }) => id !== kind);
          const canonical = nextLayout.slice(0, MAX_HOME_PAGE_CARDS - instances.length)
            .map((card) => ({ ...previous.get(card.id), ...card, kind: card.id }));
          return { ...page, cards: [...canonical, ...instances] };
        }),
      } : {}),
      ...(nextWelcome ? { welcome: nextWelcome } : {}),
    },
  };
}
