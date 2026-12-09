import { DEMO_ROOT_ID } from '../../../shared/files.ts';
import type { RootGrant } from '../../../shared/files.ts';
import type { Resource } from '../../../shared/actions.ts';
import type { Workspace } from '../../../shared/workspace.ts';
import { isHomeWidgetId } from '../../../shared/home.ts';
import type { HomeWidgetConfigs } from '../../../shared/homeWidgets.ts';

export function foldersToReconnect(workspace: Workspace, connected: RootGrant[]) {
  const available = new Set([DEMO_ROOT_ID, ...connected.map(({ id }) => id)]);
  const missing = new Map<string, Set<string>>();

  function record(rootId: string | undefined, label: string) {
    if (!rootId || available.has(rootId)) return;
    const labels = missing.get(rootId) ?? new Set<string>();
    labels.add(label);
    missing.set(rootId, labels);
  }

  function shortcuts(items: Resource[], scope: string) {
    for (const item of items) {
      if (item.kind === 'markdown' || item.kind === 'pdf') record(item.rootId, scope + ' · ' + item.path);
    }
  }

  for (const course of workspace.courses) {
    for (const widget of course.widgets) {
      if (widget.type === 'fileLibrary') record(widget.config.rootId, course.name + ' · ' + (widget.config.folder || widget.title));
      if (widget.type === 'quickLinks') shortcuts(widget.config.items, course.name);
    }
  }
  function homeWidgets(widgets: HomeWidgetConfigs, scope: string) {
    if (widgets.media?.defaultClipDir) record(widgets.media.defaultClipDir.rootId, scope + ' · RSS 剪藏');
    shortcuts(widgets.shortcuts ?? [], scope);
    for (const item of [widgets.recent, widgets.stats, widgets.onthisday]) {
      if (item) record(item.rootId, scope + ' · ' + (item.folder || '笔记组件'));
    }
    for (const item of [widgets.note?.location, widgets.quote?.note]) {
      if (item) record(item.rootId, scope + ' · ' + item.path);
    }
    for (const item of [widgets.duowei, widgets.annotations, widgets.wechat]) {
      if (item) record(item.rootId, scope + ' · ' + item.source);
      if (item?.watch) record(item.watch.rootId, scope + ' · ' + (item.watch.folder || '实时目录'));
    }
  }
  if (workspace.home.widgets) homeWidgets(workspace.home.widgets, '首页');
  const wallpaper = workspace.home.welcome?.wallpaper;
  if (wallpaper?.kind === 'local') record(wallpaper.location.rootId, '首页壁纸 · ' + wallpaper.location.path);
  for (const page of workspace.home.pages ?? []) {
    for (const card of page.cards) {
      if (card.config !== undefined && isHomeWidgetId(card.kind)) {
        homeWidgets({ [card.kind]: card.config }, page.title);
      }
    }
  }
  const localSource = workspace.plugins.localPluginSource;
  if (localSource) record(localSource.rootId, '本地插件 · ' + localSource.folder);
  for (const plugin of workspace.plugins.packages) {
    if (plugin.localOrigin) record(plugin.localOrigin.rootId, '本地插件 · ' + plugin.manifest.name);
  }
  return [...missing].map(([id, labels]) => ({ id, labels: [...labels] }));
}
