import { z } from 'zod';
import { idSchema, relativePathSchema, titleSchema } from './actions.ts';

export const builtinPlugins = {
  welcome: '首页欢迎横幅',
  sky: '昼夜流动天光',
  weather: '实时与手动天气',
  ambient: '专注环境音',
  habits: '习惯打卡',
  focus: '番茄钟',
  stopwatch: '计时器',
  quickLinks: '快捷入口',
  text: '学习备注',
  fileLibrary: '文件目录',
  tasks: '作业与任务',
  study: '手动学习进度',
} as const;

export type BuiltinPlugin = keyof typeof builtinPlugins;
const builtinSchema = z.enum(Object.keys(builtinPlugins) as [BuiltinPlugin, ...BuiltinPlugin[]]);

export const pluginPermissions = {
  'read:courses': '读取课程列表与分组',
  'read:tasks': '读取任务与截止日期',
  'read:habits': '读取习惯打卡与连胜',
  'read:focus': '读取番茄钟与专注统计',
  'read:sky': '读取当前天光时段与天气',
  'read:review': '读取复习清单与错题本',
  'action:navigate': '请求跳转到首页或指定课程',
  'write:tasks': '受控写入：创建课程任务',
  'write:habits': '受控写入：切换今日习惯打卡',
  'write:focus': '受控写入：启动专注番茄钟',
  'write:note-append': '受控写入：向课程备注追加内容',
} as const;
export type PluginPermission = keyof typeof pluginPermissions;
export const pluginPermissionKeys = Object.keys(pluginPermissions) as PluginPermission[];
const permissionSchema = z.enum(pluginPermissionKeys as [PluginPermission, ...PluginPermission[]]);

export const pluginSlots = ['home', 'course', 'banner'] as const;
export type PluginSlotKind = typeof pluginSlots[number];
export const pluginSlotLabels: Record<PluginSlotKind, string> = {
  home: '首页卡片',
  course: '课程组件',
  banner: '横幅胶囊',
};

export const pluginIcons = [
  'puzzle', 'sparkles', 'target', 'flame', 'book', 'clock',
  'check', 'chart', 'compass', 'heart', 'zap', 'feather',
] as const;
export type PluginIcon = typeof pluginIcons[number];

export const MAX_PLUGIN_PACKAGES = 32;
export const MAX_PLUGIN_CODE_CHARS = 48_000;

const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/u, '请输入 6 位十六进制颜色');
const safeHttpUrlSchema = z.string().max(1200).refine((value) => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}, '仅支持 http/https 链接');

const dataKeySchema = idSchema.refine((key) => !['__proto__', 'prototype', 'constructor'].includes(key), '字段名保留');
const fieldBase = { key: dataKeySchema, label: titleSchema };
const fieldSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...fieldBase, kind: z.literal('text'), default: z.string().max(500), maxLength: z.number().int().min(1).max(500).optional() }),
  z.strictObject({ ...fieldBase, kind: z.literal('textarea'), default: z.string().max(2000) }),
  z.strictObject({ ...fieldBase, kind: z.literal('number'), default: z.number().finite().min(-1e9).max(1e9) }),
  z.strictObject({ ...fieldBase, kind: z.literal('checkbox'), default: z.boolean() }),
  z.strictObject({ ...fieldBase, kind: z.literal('date'), default: z.union([z.literal(''), z.iso.date()]) }),
  z.strictObject({ ...fieldBase, kind: z.literal('color'), default: hexColorSchema }),
  z.strictObject({
    ...fieldBase,
    kind: z.literal('select'),
    default: z.string().max(120),
    options: z.array(z.strictObject({ value: z.string().min(1).max(120), label: z.string().min(1).max(120) })).min(1).max(24),
  }).refine(({ options, default: fallback }) => options.some(({ value }) => value === fallback), '默认值必须在选项内'),
]);
export type PluginField = z.infer<typeof fieldSchema>;

const pluginCommandSchema = z.strictObject({
  id: idSchema,
  title: z.string().trim().min(1).max(60),
  description: z.string().trim().max(120).optional(),
});
export type PluginCommandSpec = z.infer<typeof pluginCommandSchema>;

export const pluginPackageSchema = z.strictObject({
  format: z.literal('mlw-plugin'),
  apiVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  id: idSchema,
  name: titleSchema,
  version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/u, '版本号格式须为 x.y.z'),
  description: z.string().max(800),
  icon: z.enum(pluginIcons).optional(),
  slots: z.array(z.enum(pluginSlots)).min(1).max(pluginSlots.length)
    .refine((items) => new Set(items).size === items.length, '插件槽位重复').optional(),
  permissions: z.array(permissionSchema).max(pluginPermissionKeys.length)
    .refine((items) => new Set(items).size === items.length, '插件权限重复').optional(),
  commands: z.array(pluginCommandSchema).max(8)
    .refine((items) => new Set(items.map(({ id }) => id)).size === items.length, '插件命令 ID 重复').optional(),
  fields: z.array(fieldSchema).max(20),
  code: z.string().trim().min(1).max(MAX_PLUGIN_CODE_CHARS),
}).refine(({ fields }) => new Set(fields.map((field) => field.key)).size === fields.length, '插件字段名重复');
export type PluginPackage = z.infer<typeof pluginPackageSchema>;

const reservedDataKeys = new Set(['__proto__', 'prototype', 'constructor']);
const rawPluginValuesSchema = z.record(dataKeySchema, z.union([
  z.string().max(4000), z.number().finite().min(-1e9).max(1e9), z.boolean(),
])).refine((values) => Object.keys(values).length <= 64, '插件数据字段超过上限');

export const pluginValuesSchema = z.custom<Record<string, unknown>>(
  (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getOwnPropertyNames(value).every((key) => !reservedDataKeys.has(key)),
  '插件数据字段名无效',
).pipe(rawPluginValuesSchema);
export type PluginValues = z.infer<typeof pluginValuesSchema>;

const slotSchema = z.strictObject({ settings: pluginValuesSchema, state: pluginValuesSchema });
export const pluginSlotSchema = slotSchema;
export type PluginSlot = z.infer<typeof slotSchema>;

export const localPluginSourceSchema = z.strictObject({
  rootId: idSchema,
  folder: z.union([z.literal(''), relativePathSchema]),
  autoMountOnHome: z.boolean().optional(),
  seenIds: z.array(idSchema).max(128).optional(),
});

export const pluginLibrarySchema = z.strictObject({
  localPluginSource: localPluginSourceSchema.optional(),
  disabledBuiltins: z.array(builtinSchema).max(Object.keys(builtinPlugins).length)
    .refine((items) => new Set(items).size === items.length),
  packages: z.array(z.strictObject({
    manifest: pluginPackageSchema,
    enabled: z.boolean(),
    showOnHome: z.boolean(),
    showOnBanner: z.boolean().optional(),
    home: slotSchema,
    localOrigin: z.strictObject({
      rootId: idSchema,
      path: relativePathSchema,
      codeHash: z.string().regex(/^[a-f0-9]{64}$/u),
    }).optional(),
    approvedPermissions: z.array(permissionSchema).max(16).optional(),
  })).max(MAX_PLUGIN_PACKAGES).refine((items) => new Set(items.map(({ manifest }) => manifest.id)).size === items.length, '插件 ID 重复'),
});
export type PluginLibrary = z.infer<typeof pluginLibrarySchema>;
export type InstalledPlugin = PluginLibrary['packages'][number];

export const defaultPluginLibrary: PluginLibrary = { packages: [], disabledBuiltins: [] };

export const pluginWidgetConfigSchema = slotSchema.extend({ pluginId: idSchema });

export function pluginSupportsSlot(manifest: PluginPackage, slot: PluginSlotKind): boolean {
  const declared = manifest.slots ?? ['home', 'course'];
  return declared.includes(slot);
}

/** Returns built-in plugins required by `manifest.permissions` for spatial `inject` activation. */
export function pluginRequiredBuiltins(manifest: Pick<PluginPackage, 'permissions'>): BuiltinPlugin[] {
  const deps: BuiltinPlugin[] = [];
  for (const perm of manifest.permissions ?? []) {
    if (perm === 'read:tasks' && !deps.includes('tasks')) deps.push('tasks');
    if (perm === 'read:habits' && !deps.includes('habits')) deps.push('habits');
    if (perm === 'read:focus' && !deps.includes('focus')) deps.push('focus');
  }
  return deps;
}

/** Returns missing built-in plugin dependencies causing this plugin to hibernate (`waiting`). */
export function pluginMissingBuiltins(
  manifest: Pick<PluginPackage, 'permissions'>,
  disabledBuiltins: readonly BuiltinPlugin[],
): BuiltinPlugin[] {
  if (!disabledBuiltins.length) return [];
  const disabled = new Set(disabledBuiltins);
  return pluginRequiredBuiltins(manifest).filter((dep) => disabled.has(dep));
}

export function defaultSlot(plugin: PluginPackage): PluginSlot {
  return { settings: Object.fromEntries(plugin.fields.map(({ key, default: value }) => [key, value])), state: {} };
}

export function installPlugin(manifest: PluginPackage): InstalledPlugin {
  return {
    manifest,
    enabled: true,
    showOnHome: false,
    ...(manifest.slots?.includes('banner') ? { showOnBanner: true } : {}),
    home: defaultSlot(manifest),
  };
}

const toneSchema = z.enum(['accent', 'muted', 'danger']);
const buttonVariantSchema = z.enum(['default', 'primary', 'quiet']);

const listItemSchema = z.strictObject({
  title: z.string().min(1).max(200),
  meta: z.string().max(120).optional(),
  badge: z.string().max(40).optional(),
  checked: z.boolean().optional(),
  actionId: idSchema.optional(),
  payload: z.string().max(240).optional(),
});

const leafViewNode = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string().max(1200), muted: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('heading'), text: z.string().min(1).max(160) }),
  z.strictObject({ kind: z.literal('metric'), value: z.string().max(80), label: z.string().max(120) }),
  z.strictObject({
    kind: z.literal('button'),
    id: idSchema,
    label: titleSchema,
    variant: buttonVariantSchema.optional(),
    payload: z.string().max(240).optional(),
  }),
  z.strictObject({ kind: z.literal('badge'), text: z.string().min(1).max(60), tone: toneSchema.optional() }),
  z.strictObject({
    kind: z.literal('progress'),
    value: z.number().finite().min(0).max(100),
    label: z.string().max(120).optional(),
    detail: z.string().max(80).optional(),
  }),
  z.strictObject({
    kind: z.literal('ring'),
    value: z.number().finite().min(0).max(100),
    center: z.string().max(24).optional(),
    label: z.string().max(80).optional(),
  }),
  z.strictObject({
    kind: z.literal('list'),
    items: z.array(listItemSchema).max(24),
    empty: z.string().max(120).optional(),
  }),
  z.strictObject({
    kind: z.literal('sparkline'),
    values: z.array(z.number().finite().min(0).max(1e6)).min(2).max(31),
    label: z.string().max(120).optional(),
    caption: z.string().max(80).optional(),
  }),
  z.strictObject({
    kind: z.literal('input'),
    id: idSchema,
    label: z.string().max(80).optional(),
    placeholder: z.string().max(120).optional(),
    value: z.string().max(400).optional(),
    submitLabel: z.string().min(1).max(30).optional(),
  }),
  z.strictObject({ kind: z.literal('link'), label: z.string().min(1).max(120), url: safeHttpUrlSchema }),
  z.strictObject({ kind: z.literal('divider') }),
  z.strictObject({
    kind: z.literal('table'),
    columns: z.array(z.strictObject({ key: dataKeySchema, label: z.string().min(1).max(60) })).min(1).max(8),
    rows: z.array(z.record(dataKeySchema, z.union([z.string().max(240), z.number().finite()]))).max(60),
    sortable: z.boolean().optional(),
    searchable: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('chart'),
    chartType: z.enum(['line', 'bar', 'heatmap']),
    labels: z.array(z.string().max(40)).min(2).max(31),
    values: z.array(z.number().finite().min(0).max(1e6)).min(2).max(31),
    label: z.string().max(120).optional(),
    caption: z.string().max(80).optional(),
  }),
  z.strictObject({ kind: z.literal('markdown'), text: z.string().max(6000) }),
  z.strictObject({
    kind: z.literal('tabs'),
    tabs: z.array(z.strictObject({ id: idSchema, label: z.string().min(1).max(40), content: z.string().max(4000) })).min(1).max(8),
    defaultTab: idSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('calendar'),
    month: z.string().regex(/^\d{4}-\d{2}$/u),
    marks: z.record(z.iso.date(), z.number().int().min(0).max(4)),
    label: z.string().max(120).optional(),
  }),
  z.strictObject({
    kind: z.literal('timer'),
    deadline: z.number().int().positive(),
    label: z.string().max(120).optional(),
    mode: z.enum(['countdown', 'countup']).optional(),
  }),
]);
export type PluginLeafNode = z.infer<typeof leafViewNode>;

const viewNode = z.union([
  leafViewNode,
  z.strictObject({ kind: z.literal('row'), items: z.array(leafViewNode).min(1).max(10) }),
]);
export type PluginViewNode = z.infer<typeof viewNode>;

export const pluginIntentSchema = z.union([
  z.strictObject({ kind: z.literal('navigate'), target: z.literal('home') }),
  z.strictObject({ kind: z.literal('navigate'), target: z.literal('course'), courseId: idSchema }),
  z.strictObject({ kind: z.literal('write:task'), courseId: idSchema, title: z.string().trim().min(1).max(160), dueAt: z.iso.date().optional() }),
  z.strictObject({ kind: z.literal('write:habit'), habitId: idSchema, day: z.iso.date().optional() }),
  z.strictObject({ kind: z.literal('write:focus'), minutes: z.number().int().min(1).max(180), label: z.string().trim().max(120).optional(), courseId: idSchema.optional() }),
  z.strictObject({ kind: z.literal('write:note-append'), courseId: idSchema, text: z.string().trim().min(1).max(1000) }),
]);
export type PluginIntent = z.infer<typeof pluginIntentSchema>;

export function pluginIntentPermission(intent: PluginIntent): PluginPermission {
  switch (intent.kind) {
    case 'navigate': return 'action:navigate';
    case 'write:task': return 'write:tasks';
    case 'write:habit': return 'write:habits';
    case 'write:focus': return 'write:focus';
    case 'write:note-append': return 'write:note-append';
  }
}

export function pluginIntentAllowed(intent: PluginIntent, permissions?: readonly PluginPermission[]): boolean {
  return !!permissions?.includes(pluginIntentPermission(intent));
}

export const pluginBannerChipSchema = z.strictObject({
  text: z.string().trim().min(1).max(40),
  title: z.string().max(160).optional(),
});
export type PluginBannerChip = z.infer<typeof pluginBannerChipSchema>;

export const pluginResultSchema = z.strictObject({
  view: z.array(viewNode).max(40),
  state: pluginValuesSchema.optional(),
  bannerChip: pluginBannerChipSchema.nullable().optional(),
  toast: z.string().max(180).optional(),
  intent: pluginIntentSchema.optional(),
});
export type PluginResult = z.infer<typeof pluginResultSchema>;

export type PluginContextSlice = {
  courses?: { id: string; name: string; path: string[]; pendingTasks: number; doneTasks: number; isCurrent: boolean }[];
  tasks?: { id: string; title: string; status: 'todo' | 'doing' | 'done'; dueAt: string; courseId: string; courseName: string }[];
  habits?: {
    total: number;
    todayDone: number;
    streak: number;
    items: { id: string; title: string; doneToday: boolean }[];
    last7Days: number[];
  };
  focus?: {
    mode: 'focus' | 'short' | 'long';
    running: boolean;
    remainingSeconds: number;
    todaySessions: number;
    weeklySessions: number;
    last7Days: number[];
  };
  sky?: {
    phase: string;
    label: string;
    poem: string;
    dayProgress: number;
    weather?: string;
  };
  review?: {
    id: string;
    kind: 'review' | 'mistake';
    title: string;
    date: string;
    courseId?: string;
  }[];
};
