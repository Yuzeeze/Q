import { useState, useSyncExternalStore } from 'react';
import { Activity, Code2, Layers, Package, ShieldCheck } from 'lucide-react';
import {
  builtinPlugins, installPlugin, MAX_PLUGIN_PACKAGES,
  pluginPackageSchema, pluginPermissions, pluginSupportsSlot,
} from '../../../shared/plugins.ts';
import type { BuiltinPlugin, InstalledPlugin, PluginLibrary, PluginPackage, PluginValues } from '../../../shared/plugins.ts';
import { applyWorkspacePreset, builtinPresets, exportWorkspacePreset, workspacePresetSchema } from '../../../shared/presets.ts';
import type { WorkspacePreset } from '../../../shared/presets.ts';
import type { Workspace } from '../../../shared/workspace.ts';
import type { RootGrant } from '../../../shared/files.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { useSlidingPill } from '../../components/useSlidingPill.ts';
import { message } from '../../services/api.ts';
import { downloadJson } from '../../services/downloadJson.ts';
import { bundledCategoryLabels, bundledPluginCategories, bundledPlugins } from './bundled.ts';
import type { BundledPluginCategory } from './bundled.ts';
import { workspaceKernel } from './kernel.ts';
import { resolvePluginIcon } from './pluginIcons.tsx';
import { PluginStudio } from './PluginStudio.tsx';
import { PluginFields } from './PluginWidget.tsx';

type PluginTab = 'manage' | 'presets' | 'studio' | 'kernel';

const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

export function PluginPanel({ workspace, library, roots = [], disabled, save, applyWorkspace, initialTab = 'manage' }: {
  workspace: Workspace;
  library: PluginLibrary;
  roots?: RootGrant[];
  disabled: boolean;
  save: (next: PluginLibrary) => Promise<boolean>;
  applyWorkspace: (next: Workspace) => Promise<boolean>;
  initialTab?: PluginTab;
}) {
  const [subTab, setSubTab] = useState<PluginTab>(initialTab);
  const subPill = useSlidingPill<HTMLDivElement>("[aria-pressed='true']", subTab);
  const [category, setCategory] = useState<'all' | BundledPluginCategory>('all');
  const [editingManifest, setEditingManifest] = useState<PluginPackage>();
  const [configuring, setConfiguring] = useState<{ id: string; values: PluginValues }>();
  const [candidate, setCandidate] = useState<PluginPackage>();
  const [presetCandidate, setPresetCandidate] = useState<WorkspacePreset>();
  const [presetName, setPresetName] = useState('我的学习工作台');
  const [includeAppearance, setIncludeAppearance] = useState(true);
  const [localRootId, setLocalRootId] = useState(library.localPluginSource?.rootId ?? roots[0]?.id ?? '');
  const [localFolder, setLocalFolder] = useState(library.localPluginSource?.folder ?? '');
  const [autoMountOnHome, setAutoMountOnHome] = useState(library.localPluginSource?.autoMountOnHome ?? true);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const kernelSnapshot = useSyncExternalStore(
    (listener) => workspaceKernel.subscribe(listener),
    () => workspaceKernel.inspect(),
  );

  async function apply(next: PluginLibrary, status: string) {
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      if (!await save(next)) {
        setError('插件设置保存失败。');
        return false;
      }
      setFeedback(status);
      return true;
    } catch (failure) {
      setError(message(failure));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function runPreset(preset: WorkspacePreset) {
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const next = applyWorkspacePreset(workspace, preset, includeAppearance);
      if (!await applyWorkspace(next)) {
        setError('预设组合保存失败。');
        return false;
      }
      workspaceKernel.emit('preset:applied', { id: preset.id }, 'presets', preset.name);
      setFeedback(`已应用组合「${preset.name}」（课程、任务与打卡记录已完整保留）`);
      return true;
    } catch (failure) {
      setError(message(failure));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const blocked = disabled || busy;
  const installedIds = new Set(library.packages.map(({ manifest }) => manifest.id));
  const entry = candidate && library.packages.find(({ manifest }) => manifest.id === candidate.id);

  function updatePackage(plugin: InstalledPlugin, status: string) {
    return apply({ ...library, packages: library.packages.map((item) => item.manifest.id === plugin.manifest.id ? plugin : item) }, status);
  }

  function upsertManifest(manifest: PluginPackage) {
    const existing = library.packages.find((item) => item.manifest.id === manifest.id);
    if (existing) {
      return updatePackage({
        ...existing,
        manifest,
        ...(manifest.slots?.includes('banner') && existing.showOnBanner === undefined ? { showOnBanner: true } : {}),
      }, '插件已替换');
    }
    return apply({ ...library, packages: [...library.packages, installPlugin(manifest)] }, '插件已安装');
  }

  return <div className="form plugin-panel" data-busy={busy ? 'true' : undefined}>
    <div className="row plugin-subnav-wrap">
      <div className="segmented plugin-subnav" role="group" aria-label="插件中心分区"
        ref={subPill.containerRef} data-pill={subPill.ready ? 'ready' : undefined}>
        {subPill.ready && <span className="sliding-pill" aria-hidden="true"
          data-animated={subPill.animated || undefined} style={subPill.pillStyle} />}
        <button type="button" aria-pressed={subTab === 'manage'} onClick={() => setSubTab('manage')}>
          <Package className="tool-icon" aria-hidden="true" />插件管理
        </button>
        <button type="button" aria-pressed={subTab === 'presets'} onClick={() => setSubTab('presets')}>
          <Layers className="tool-icon" aria-hidden="true" />预设组合
        </button>
        <button type="button" aria-pressed={subTab === 'studio'} onClick={() => setSubTab('studio')}>
          <Code2 className="tool-icon" aria-hidden="true" />插件工坊
        </button>
        <button type="button" aria-pressed={subTab === 'kernel'} onClick={() => setSubTab('kernel')}>
          <Activity className="tool-icon" aria-hidden="true" />内核拓扑
        </button>
      </div>
      <small className="muted plugin-kernel-pill" title="Cordis 风格微内核运行态统计">
        {kernelSnapshot.plugins.length} 插件 · {kernelSnapshot.services.length} 服务 · {kernelSnapshot.commands.length} 命令
      </small>
    </div>

    <div className="viewer-status-strip">
      {error && <span className="error" role="alert">{error}</span>}
      {feedback && <span className="muted" role="status">{feedback}</span>}
    </div>

    {subTab === 'manage' && <>
      <section className="panel">
        <div className="row plugin-studio-bar">
          <h3>可以安装的插件（{bundledPlugins.length}）</h3>
          <div className="row" role="group" aria-label="按分类筛选插件">
            {(['all', 'plan', 'review', 'insight', 'tool'] as const).map((cat) => {
              const count = cat === 'all'
                ? bundledPlugins.length
                : bundledPlugins.filter((m) => bundledPluginCategories[m.id] === cat).length;
              return <button key={cat} type="button" className={category === cat ? '' : 'quiet-button'}
                aria-pressed={category === cat} onClick={() => setCategory(cat)}>
                {bundledCategoryLabels[cat]} {count}
              </button>;
            })}
          </div>
        </div>
        <p className="muted">插件运行于无网隔离沙箱，可按声明挂载到首页卡片、课程组件、横幅胶囊与 Ctrl+K 命令面板。</p>
        <ul className="plain-list plugin-entries">{bundledPlugins
          .filter((manifest) => category === 'all' || bundledPluginCategories[manifest.id] === category)
          .map((manifest) => {
          const alreadyInstalled = installedIds.has(manifest.id);
          const Icon = resolvePluginIcon(manifest.icon);
          return <li key={manifest.id}>
            <div className="plugin-entry-info">
              <div className="row plugin-entry-title">
                <Icon className="tool-icon plugin-entry-icon" aria-hidden="true" />
                <strong>{manifest.name}</strong>
                {manifest.apiVersion === 2 && <span className="plugin-badge" data-tone="accent">v2</span>}
                {manifest.slots?.includes('course') && manifest.apiVersion === 2 && <span className="plugin-badge" data-tone="muted">课程</span>}
                {manifest.slots?.includes('banner') && <span className="plugin-badge" data-tone="muted">横幅胶囊</span>}
                {!!manifest.commands?.length && <span className="plugin-badge" data-tone="muted">命令</span>}
              </div>
              <p className="muted">{manifest.description}</p>
              {manifest.permissions && manifest.permissions.length > 0 && <div className="row plugin-perm-row">
                <ShieldCheck className="tool-icon" aria-hidden="true" />
                {manifest.permissions.map((perm) => <small key={perm} className="muted">{pluginPermissions[perm]}</small>)}
              </div>}
            </div>
            <div className="row">
              <button type="button" disabled={blocked || alreadyInstalled || library.packages.length >= MAX_PLUGIN_PACKAGES}
                onClick={() => void apply({ ...library, packages: [...library.packages, installPlugin(manifest)] }, '插件已安装')}>
                {alreadyInstalled ? '已安装' : '安装 ' + manifest.name}
              </button>
              <button type="button" className="quiet-button" onClick={() => downloadJson(manifest.id + '.mlw-plugin.json', manifest)}>下载插件文件</button>
            </div>
          </li>;
        })}</ul>
      </section>

      <section className="panel">
        <h3>已安装的插件</h3>
        {library.packages.length === 0 && <p className="muted">安装后的插件会出现在这里，也可以去「插件工坊」现场写一个。</p>}
        <ul className="plain-list plugin-entries">{library.packages.map((plugin) => {
          const hasBanner = pluginSupportsSlot(plugin.manifest, 'banner');
          const hasHome = pluginSupportsSlot(plugin.manifest, 'home');
          const Icon = resolvePluginIcon(plugin.manifest.icon);
          return <li key={plugin.manifest.id}>
            <div className="plugin-entry-info">
              <div className="row plugin-entry-title">
                <Icon className="tool-icon plugin-entry-icon" aria-hidden="true" />
                <strong>{plugin.manifest.name}</strong>
                <small className="muted">版本 {plugin.manifest.version}</small>
                {plugin.manifest.apiVersion === 2 && <span className="plugin-badge" data-tone="accent">v2</span>}
              </div>
              <small className="muted">
                {plugin.manifest.permissions?.length
                  ? '权限：' + plugin.manifest.permissions.map((p) => pluginPermissions[p]).join(' · ')
                  : '零权限纯离线沙箱'}
              </small>
            </div>
            <div className="row">
              <label className="check"><input type="checkbox" checked={plugin.enabled} disabled={blocked} onChange={(event) => {
                void updatePackage({ ...plugin, enabled: event.target.checked }, '插件状态已保存');
              }} />启用</label>
              {hasHome && <button type="button" disabled={blocked || !plugin.enabled} onClick={() => {
                void updatePackage({ ...plugin, showOnHome: !plugin.showOnHome }, '首页配置已保存');
              }}>{plugin.showOnHome ? '移出首页' : '添加到首页'}</button>}
              {hasBanner && <button type="button" className="quiet-button" disabled={blocked || !plugin.enabled} onClick={() => {
                void updatePackage({ ...plugin, showOnBanner: !(plugin.showOnBanner ?? true) }, '横幅胶囊已更新');
              }}>{(plugin.showOnBanner ?? true) ? '隐藏横幅' : '挂到横幅'}</button>}
              {plugin.manifest.fields.length > 0 && <button type="button" className="quiet-button" disabled={blocked} onClick={() => {
                setConfiguring({ id: plugin.manifest.id, values: { ...plugin.home.settings } });
              }}>参数配置</button>}
              <button type="button" className="quiet-button" disabled={blocked} onClick={() => {
                setEditingManifest(plugin.manifest);
                setSubTab('studio');
              }}>编辑源码</button>
              <button type="button" disabled={blocked} className="danger-button" onClick={() => {
                if (window.confirm('卸载「' + plugin.manifest.name + '」？它在首页的卡片和记录会被移除。以后重新安装这个插件，可以继续使用课程里的卡片。')) {
                  void apply({ ...library, packages: library.packages.filter((item) => item !== plugin) }, '插件已卸载');
                }
              }}>卸载</button>
            </div>
          </li>;
        })}</ul>
      </section>

      <section className="panel">
        <h3>自带功能</h3>
        <p className="muted">万物皆插件：取消勾选会从微内核热卸载该核心插件及其关联服务/槽位（如停用「天气」后横幅胶囊与色偏同步收回）。</p>
        <div className="builtin-plugin-list">
          {Object.entries(builtinPlugins).map(([id, name]) => {
            const key = id as BuiltinPlugin;
            return <label className="check" key={id}><input type="checkbox" disabled={blocked}
              checked={!library.disabledBuiltins.includes(key)} onChange={(event) => {
                const disabledBuiltins = event.target.checked ? library.disabledBuiltins.filter((item) => item !== key) : [...library.disabledBuiltins, key];
                void apply({ ...library, disabledBuiltins }, '插件状态已保存');
              }} />{name}</label>;
          })}
        </div>
      </section>

      <section className="panel form">
        <h3>本地插件目录（热重载）</h3>
        <p className="muted">绑定授权资料文件夹内的插件目录后，在 VS Code 中修改 <code>.mlw-plugin.json</code> 或插件包目录保存即自动热重载，仍运行在隔离沙箱内。</p>
        {roots.length ? <>
          <div className="appearance-fields">
            <label>授权目录<select value={localRootId || roots[0].id} disabled={blocked}
              onChange={(event) => setLocalRootId(event.target.value)}>
              {roots.map((root) => <option key={root.id} value={root.id}>{root.label}</option>)}
            </select></label>
            <label>子目录（可选，留空为根目录）<input type="text" value={localFolder} disabled={blocked}
              placeholder="例如 plugins" onChange={(event) => setLocalFolder(event.target.value)} /></label>
          </div>
          <label className="check">
            <input type="checkbox" checked={autoMountOnHome} disabled={blocked}
              onChange={(event) => setAutoMountOnHome(event.target.checked)} />
            新插件首次保存时自动挂载到首页（保存即上桌）
          </label>
          <div className="row">
            <button type="button" className="primary" disabled={blocked} onClick={() => {
              const targetRoot = localRootId || roots[0]?.id;
              if (!targetRoot) return;
              const cleanedFolder = localFolder.trim().replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
              void apply({
                ...library,
                localPluginSource: {
                  rootId: targetRoot,
                  folder: cleanedFolder,
                  autoMountOnHome,
                  seenIds: library.localPluginSource?.seenIds,
                },
              }, '已绑定本地插件热重载目录');
            }}>保存热重载目录</button>
            {library.localPluginSource && <button type="button" className="quiet-button" disabled={blocked} onClick={() => {
              const { localPluginSource: _removed, ...rest } = library;
              void apply(rest, '已解绑本地插件目录');
            }}>解除绑定</button>}
          </div>
        </> : <p className="muted">请先在「资料文件夹」中授权至少一个目录。</p>}
      </section>

      <details className="panel settings-details">
        <summary>从本机安装插件</summary>
        <div className="form">
          <p className="muted">手上已有工作台插件文件（支持 v1 / v2 / v3）时，在这里选择文件，再点「安装插件」。</p>
          <label>选择插件文件<input type="file" accept=".json,application/json" disabled={blocked} onChange={async (event) => {
            const file = event.target.files?.[0];
            setCandidate(undefined);
            setFeedback('');
            setError('');
            if (!file) return;
            try {
              if (file.size > 240_000) throw new Error('这个插件文件太大，无法安装。');
              const parsed = pluginPackageSchema.safeParse(JSON.parse((await file.text()).replace(/^\uFEFF/u, '')));
              if (!parsed.success) throw new Error('这个文件不是工作台能安装的插件。');
              setCandidate(parsed.data);
            } catch (failure) {
              setError(failure instanceof SyntaxError ? '打不开这个插件文件。请选择工作台的插件文件。' : message(failure));
            }
          }} /></label>
          {candidate && <div className="form">
            <div>
              <strong>{candidate.name}</strong> <small className="muted">v{candidate.version} · API v{candidate.apiVersion}</small>
              {candidate.description && <p>{candidate.description}</p>}
              <small className="muted">
                {candidate.permissions?.length
                  ? '申请权限：' + candidate.permissions.map((p) => pluginPermissions[p]).join(' · ')
                  : '零权限纯离线沙箱'}
              </small>
            </div>
            <button type="button" className="primary" disabled={blocked || (!entry && library.packages.length >= MAX_PLUGIN_PACKAGES)} onClick={async () => {
              if (await upsertManifest(candidate)) setCandidate(undefined);
            }}>{entry ? '更新已安装的插件' : '安装插件'}</button>
          </div>}
        </div>
      </details>
    </>}

    {subTab === 'presets' && <>
      <section className="panel form">
        <h3>配置即组合 · 内置工作台预设</h3>
        <p className="muted">一键切换插件启停与首页卡片编排；你的课程、笔记、任务和打卡历史绝对不会被覆盖。</p>
        <label className="check"><input type="checkbox" checked={includeAppearance}
          onChange={(event) => setIncludeAppearance(event.target.checked)} />同时应用预设中的外观配色（如有）</label>
        <ul className="plain-list plugin-entries">{builtinPresets.map((preset) => <li key={preset.id}>
          <div>
            <strong>{preset.name}</strong>
            <p className="muted">{preset.description}</p>
          </div>
          <button type="button" disabled={blocked} onClick={() => void runPreset(preset)}>应用组合</button>
        </li>)}</ul>
      </section>

      <section className="panel form">
        <h3>导出 / 导入组合包（.mlw-preset.json）</h3>
        <p className="muted">把当前插件开关、首页布局与主题配色打包分享或备份，不含任何个人隐私数据。</p>
        <div className="welcome-weather-city-row">
          <label>组合包名称<input value={presetName} maxLength={40}
            onChange={(event) => setPresetName(event.target.value)} /></label>
          <button type="button" onClick={() => {
            const pack = exportWorkspacePreset(workspace, presetName);
            downloadJson((presetName.trim() || 'workspace') + '.mlw-preset.json', pack);
            setFeedback('已导出组合包文件。');
          }}>导出当前组合</button>
        </div>
        <label>导入组合包<input type="file" accept=".json,application/json" disabled={blocked} onChange={async (event) => {
          const file = event.target.files?.[0];
          setPresetCandidate(undefined);
          setError('');
          if (!file) return;
          try {
            if (file.size > 160_000) throw new Error('组合包文件过大。');
            const parsed = workspacePresetSchema.safeParse(JSON.parse((await file.text()).replace(/^\uFEFF/u, '')));
            if (!parsed.success) throw new Error('无法识别这份工作台组合包。');
            setPresetCandidate(parsed.data);
          } catch (failure) {
            setError(failure instanceof SyntaxError ? '组合包 JSON 格式无效。' : message(failure));
          }
        }} /></label>
        {presetCandidate && <div className="row">
          <span><strong>{presetCandidate.name}</strong> · <small className="muted">{presetCandidate.description}</small></span>
          <button type="button" className="primary" disabled={blocked} onClick={async () => {
            if (await runPreset(presetCandidate)) setPresetCandidate(undefined);
          }}>应用此组合包</button>
        </div>}
      </section>
    </>}

    {subTab === 'studio' && <PluginStudio
      workspace={workspace}
      initialManifest={editingManifest}
      installedIds={installedIds}
      disabled={blocked}
      canInstallNew={library.packages.length < MAX_PLUGIN_PACKAGES}
      onInstall={upsertManifest} />}

    {subTab === 'kernel' && <>
      <section className="panel form">
        <h3>微内核运行态（Cordis 风格时空可组合）</h3>
        <p className="muted">所有内置能力、首页组件与第三方沙箱插件均通过统一 Context 注册服务、槽位与命令，停用时按 LIFO 逆序自动回收全部副作用。</p>
        <dl className="home-widget-metrics">
          <div><dt>已挂载插件</dt><dd>{kernelSnapshot.plugins.length}</dd></div>
          <div><dt>活跃服务</dt><dd>{kernelSnapshot.services.length}</dd></div>
          <div><dt>注册命令</dt><dd>{kernelSnapshot.commands.length}</dd></div>
          <div><dt>快照版本</dt><dd>#{kernelSnapshot.revision}</dd></div>
        </dl>
        <div>
          <small className="muted">已提供服务目录（可供下游插件 inject）</small>
          <div className="row plugin-service-row">
            {kernelSnapshot.services.map((svc) => <span key={svc} className="plugin-badge" data-tone="accent">{svc}</span>)}
          </div>
        </div>
      </section>

      <section className="panel">
        <h3>已挂载节点</h3>
        <ul className="plain-list plugin-kernel-list">{kernelSnapshot.plugins.map((record) => <li key={record.id}>
          <div>
            <strong>{record.name}</strong> <small className="muted">{record.id} · v{record.version}</small>
            {record.waitingFor.length > 0 && <small className="muted">等待依赖：{record.waitingFor.join(', ')}</small>}
            {record.error && <small className="error">{record.error}</small>}
          </div>
          <div className="row">
            <span className="plugin-badge" data-tone="muted">{record.kind === 'core' ? '核心' : record.kind === 'widget' ? '组件' : '沙箱'}</span>
            <span className="plugin-badge" data-tone={record.status === 'active' ? 'accent' : record.status === 'error' ? 'danger' : 'muted'}>
              {record.status === 'active' ? '运行中' : record.status === 'waiting' ? '休眠等待' : '异常'}
            </span>
            <small className="muted">{record.slotCount} 槽 / {record.commandCount} 令</small>
          </div>
        </li>)}</ul>
      </section>

      <section className="panel">
        <h3>最近内核事件</h3>
        <ul className="plain-list plugin-trace-list">{kernelSnapshot.events.slice(0, 12).map((evt, idx) => <li key={idx}>
          <small className="muted">{timeFormat.format(new Date(evt.at))}</small>
          <code>{evt.event}</code>
          <span>{evt.detail ?? evt.source ?? ''}</span>
        </li>)}</ul>
      </section>
    </>}
    {configuring && (() => {
      const target = library.packages.find((item) => item.manifest.id === configuring.id);
      if (!target) return null;
      return <Dialog title={'配置' + target.manifest.name} saving={busy} onClose={() => { if (!busy) setConfiguring(undefined); }}>
        <form className="form" onSubmit={async (event) => {
          event.preventDefault();
          if (await updatePackage({ ...target, home: { ...target.home, settings: configuring.values } }, `已保存「${target.manifest.name}」参数`)) {
            setConfiguring(undefined);
          }
        }}>
          <PluginFields manifest={target.manifest} settings={configuring.values}
            change={(values) => setConfiguring({ id: target.manifest.id, values })} />
          <div className="row">
            <button type="submit" className="primary" disabled={blocked}>保存配置</button>
          </div>
        </form>
      </Dialog>;
    })()}
  </div>;
}
