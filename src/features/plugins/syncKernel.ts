import { homeWidgetCatalog, homeWidgetIds } from '../../../shared/homeWidgets.ts';
import { builtinPlugins, pluginRequiredBuiltins, pluginSupportsSlot } from '../../../shared/plugins.ts';
import type { BuiltinPlugin } from '../../../shared/plugins.ts';
import { builtinPresets } from '../../../shared/presets.ts';
import type { WorkspacePreset } from '../../../shared/presets.ts';
import type { Workspace } from '../../../shared/workspace.ts';
import { workspaceKernel } from './kernel.ts';
import type { KernelPluginDef } from './kernel.ts';

export type KernelHostActions = {
  goHome: () => void;
  toggleSidebar: () => void;
  openSettings: (section: 'appearance' | 'plugins' | 'roots' | 'backup', pluginTab?: 'manage' | 'presets' | 'studio' | 'kernel') => void;
  openNewCourse: () => void;
  applyPreset: (preset: WorkspacePreset) => void;
  runPluginCommand: (pluginId: string, commandId: string) => void;
};

const builtinVersion = '2.0.0';

export function buildKernelDefinitions(
  workspace: Workspace,
  actionsRef: { current: KernelHostActions },
): KernelPluginDef[] {
  const disabled = new Set<BuiltinPlugin>(workspace.plugins.disabledBuiltins);
  const defs: KernelPluginDef[] = [];

  // 1. Core workspace shell plugin (commands & core services)
  defs.push({
    id: 'core:shell',
    name: '工作台宿主导航',
    kind: 'core',
    version: builtinVersion,
    signature: 'core:shell:v2',
    setup: (ctx) => {
      ctx.provide('navigation', { enabled: true });
      ctx.provide('courses', { enabled: true });
      ctx.command({ id: 'home', title: '回到首页', description: '切换到学习工作台首页', group: '导航', keywords: ['home', 'index', 'shouye'], run: () => actionsRef.current.goHome() });
      ctx.command({ id: 'sidebar', title: '收起 / 展开左侧课程栏', description: '平滑切换侧边栏显示', group: '工作台', keywords: ['sidebar', 'rail', 'celan'], run: () => actionsRef.current.toggleSidebar() });
      ctx.command({ id: 'new-course', title: '新建课程', description: '创建一个新的课程工作台', group: '工作台', keywords: ['course', 'add', 'create'], run: () => actionsRef.current.openNewCourse() });
      ctx.command({ id: 'appearance', title: '打开外观与玻璃设置', description: '切换主题配色、字体与弹窗透明度', group: '工作台', keywords: ['theme', 'color', 'font', 'glass'], run: () => actionsRef.current.openSettings('appearance') });
      ctx.command({ id: 'plugins', title: '打开插件中心', description: '管理内置与第三方插件', group: '插件', keywords: ['plugin', 'extension', 'chajian'], run: () => actionsRef.current.openSettings('plugins', 'manage') });
      ctx.command({ id: 'studio', title: '打开插件工坊（创造模式）', description: '在线编写、沙箱预览并热安装自定义插件', group: '插件', keywords: ['studio', 'creator', 'code', 'dsh', 'gongfang'], run: () => actionsRef.current.openSettings('plugins', 'studio') });
      ctx.command({ id: 'kernel', title: '查看微内核拓扑与事件', description: '检视运行中的插件、服务依赖与事件流', group: '插件', keywords: ['kernel', 'cordis', 'topology', 'service'], run: () => actionsRef.current.openSettings('plugins', 'kernel') });
    },
  });

  // 2. Preset composition plugin (DSH cordis.yml-style switchable workspace profiles)
  defs.push({
    id: 'core:presets',
    name: '配置预设引擎',
    kind: 'core',
    version: builtinVersion,
    signature: 'core:presets:v2',
    setup: (ctx) => {
      ctx.provide('presets', { count: builtinPresets.length });
      for (const preset of builtinPresets) {
        ctx.command({
          id: 'preset-' + preset.id,
          title: '切换预设 · ' + preset.name,
          description: preset.description,
          group: '预设',
          keywords: ['preset', 'layout', 'mode', preset.id],
          run: () => actionsRef.current.applyPreset(preset),
        });
      }
    },
  });

  // 3. Built-in toggleable feature plugins (spatial provide/inject + temporal LIFO unload)
  const coreMeta: Record<BuiltinPlugin, { service?: string; slots?: string[]; dependsOn?: string[] }> = {
    welcome: { service: 'banner', slots: ['home.card'] },
    sky: { service: 'sky', slots: ['sky.engine'], dependsOn: ['banner'] },
    weather: { service: 'weather', slots: ['banner.chip'], dependsOn: ['banner'] },
    ambient: { service: 'ambient', slots: ['banner.chip'], dependsOn: ['banner'] },
    habits: { service: 'habits', slots: ['home.card'] },
    focus: { service: 'focus', slots: ['home.card'] },
    stopwatch: { service: 'stopwatch', slots: ['home.card'] },
    quickLinks: { service: 'quickLinks', slots: ['course.widget', 'home.card'] },
    text: { slots: ['course.widget'] },
    fileLibrary: { service: 'files', slots: ['course.widget'] },
    tasks: { service: 'tasks', slots: ['course.widget', 'home.card'] },
    study: { slots: ['course.widget'] },
  };

  for (const [id, name] of Object.entries(builtinPlugins) as [BuiltinPlugin, string][]) {
    if (disabled.has(id)) continue;
    const meta = coreMeta[id];
    defs.push({
      id: `core:${id}`,
      name,
      kind: 'core',
      version: builtinVersion,
      signature: `core:${id}:v2`,
      setup: (ctx) => {
        if (meta.service) ctx.provide(meta.service, { id });
        if (meta.dependsOn?.length) {
          ctx.inject(meta.dependsOn, (inner) => {
            for (const slot of meta.slots ?? []) inner.slot(slot, id, { builtin: id });
          });
        } else {
          for (const slot of meta.slots ?? []) ctx.slot(slot, id, { builtin: id });
        }
        if (id === 'weather') {
          // Weather atmospheric sky tinting activates automatically only when `sky` service is mounted.
          ctx.inject(['sky'], (inner) => {
            inner.slot('sky.modifier', 'weather-atmosphere', { id: 'weather' });
          });
        }
      },
    });
  }

  // 4. Built-in composable home widgets
  for (const widgetId of homeWidgetIds) {
    if (widgetId === 'stopwatch' && disabled.has('stopwatch')) continue;
    if (widgetId === 'shortcuts' && disabled.has('quickLinks')) continue;
    if (widgetId === 'kanban' && disabled.has('tasks')) continue;
    const info = homeWidgetCatalog[widgetId];
    defs.push({
      id: `widget:${widgetId}`,
      name: info.title,
      kind: 'widget',
      version: builtinVersion,
      signature: `widget:${widgetId}:v2`,
      setup: (ctx) => {
        if (widgetId === 'kanban') {
          ctx.inject(['tasks'], (inner) => { inner.slot('home.card', widgetId, info); });
        } else if (widgetId === 'shortcuts') {
          ctx.inject(['quickLinks'], (inner) => { inner.slot('home.card', widgetId, info); });
        } else {
          ctx.slot('home.card', widgetId, info);
        }
      },
    });
  }

  // 5. Third-party sandboxed mlw-plugin packages (v1 & v2)
  for (const pkg of workspace.plugins.packages) {
    if (!pkg.enabled) continue;
    const { manifest } = pkg;
    const permDeps = pluginRequiredBuiltins(manifest);
    const sig = JSON.stringify({
      v: manifest.version,
      n: manifest.name,
      s: manifest.slots,
      p: manifest.permissions,
      c: manifest.commands,
      h: pkg.showOnHome,
      b: pkg.showOnBanner,
      code: manifest.code,
    });
    const pluginId = manifest.id;
    defs.push({
      id: `sandbox:${pluginId}`,
      name: manifest.name,
      kind: 'sandbox',
      version: manifest.version,
      signature: sig,
      setup: (ctx) => {
        const registerAll = (target: typeof ctx) => {
          if (pluginSupportsSlot(manifest, 'home')) target.slot('home.card', `plugin:${pluginId}`, { pluginId });
          if (pluginSupportsSlot(manifest, 'course')) target.slot('course.widget', `plugin:${pluginId}`, { pluginId });
          if (pluginSupportsSlot(manifest, 'banner') && (pkg.showOnBanner ?? true)) {
            target.inject(['banner'], (bannerCtx) => {
              bannerCtx.slot('banner.chip', `plugin:${pluginId}`, { pluginId });
            });
          }
          for (const cmd of manifest.commands ?? []) {
            target.command({
              id: cmd.id,
              title: cmd.title,
              description: cmd.description ?? `插件：${manifest.name}`,
              group: '插件',
              keywords: [pluginId, manifest.name, cmd.id],
              run: () => actionsRef.current.runPluginCommand(pluginId, cmd.id),
            });
          }
        };
        if (permDeps.length > 0) ctx.inject(permDeps, (inner) => registerAll(inner));
        else registerAll(ctx);
      },
    });
  }

  return defs;
}

export function syncWorkspaceKernel(workspace: Workspace, actionsRef: { current: KernelHostActions }) {
  workspaceKernel.reconcile(buildKernelDefinitions(workspace, actionsRef));
}
