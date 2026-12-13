import { useId, useRef, useState } from 'react';
import { z } from 'zod';
import { appearanceSchema } from '../../../shared/appearance.ts';
import type { Appearance } from '../../../shared/appearance.ts';
import { commitHomePages, getHomePages, homePageSchema } from '../../../shared/home.ts';
import { installPlugin, MAX_PLUGIN_PACKAGES, pluginPackageSchema } from '../../../shared/plugins.ts';
import { AppearancePanel } from './AppearancePanel.tsx';
import { PluginPanel } from '../plugins/PluginPanel.tsx';
import { MAX_CONFIG_BYTES, workspaceSchema } from '../../../shared/workspace.ts';
import type { Workspace } from '../../../shared/workspace.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { useSlidingPill } from '../../components/useSlidingPill.ts';
import type { LocalResource } from '../../services/actionRouter.tsx';
import type { RootGrant } from '../../../shared/files.ts';
import { RootPanel } from './RootPanel.tsx';
import { downloadJson } from '../../services/downloadJson.ts';
import { isPagesDemo } from '../../services/api.ts';
import { foldersToReconnect } from './folderReferences.ts';

const mlwPackSchema = z.strictObject({
  format: z.literal('mlw-pack'),
  version: z.literal(1),
  name: z.string().trim().min(1).max(80),
  exportedAt: z.string(),
  appearance: appearanceSchema,
  homePages: z.array(homePageSchema).min(1).max(12),
  plugins: z.array(pluginPackageSchema).max(MAX_PLUGIN_PACKAGES),
});
type MlwPack = z.infer<typeof mlwPackSchema>;

export function exportConfig(workspace: Workspace) {
  downloadJson('learning-workspace.json', workspace);
}

export function exportMlwPack(workspace: Workspace) {
  const pack: MlwPack = {
    format: 'mlw-pack',
    version: 1,
    name: workspace.home.name ? `${workspace.home.name} 的工作台` : 'My Learning Workspace 分享包',
    exportedAt: new Date().toISOString(),
    appearance: workspace.appearance,
    homePages: getHomePages(workspace.home, workspace.plugins),
    plugins: workspace.plugins.packages.map((pkg) => pkg.manifest),
  };
  downloadJson('workspace-share.mlwpack', pack);
}

const sections = { appearance: '外观', plugins: '插件', roots: '资料文件夹', backup: '备份与恢复' } as const;
export type SettingsSection = keyof typeof sections;
const sectionKeys = Object.keys(sections) as SettingsSection[];

export function ConfigPanel({ workspace, disabled, close, restore, roots, rootsError, refreshRoots, updateRoots, openFile, previewAppearance, initialSection, initialPluginTab, onImported }: {
  workspace: Workspace; disabled: boolean; close: () => void; restore: (workspace: Workspace) => Promise<boolean>;
  roots: RootGrant[]; rootsError: string; refreshRoots: () => void; updateRoots: (roots: RootGrant[]) => void;
  openFile: (file: LocalResource) => void;
  previewAppearance: (value: Appearance | undefined) => void;
  initialSection: SettingsSection;
  initialPluginTab?: 'manage' | 'presets' | 'studio' | 'kernel';
  onImported: (workspace: Workspace) => void;
}) {
  const id = useId();
  const fileRead = useRef(0);
  const [section, setSection] = useState(initialSection);
  const pill = useSlidingPill<HTMLDivElement>("[aria-selected='true']", section);
  const [candidate, setCandidate] = useState<Workspace>();
  const [packCandidate, setPackCandidate] = useState<MlwPack>();
  const [packStatus, setPackStatus] = useState('');
  const [fileName, setFileName] = useState('');
  const [error, setError] = useState('');
  function selectSection(next: SettingsSection) {
    if (next === section) return;
    fileRead.current++;
    setSection(next);
    setCandidate(undefined);
    setPackCandidate(undefined);
    setPackStatus('');
    setFileName('');
    setError('');
  }

  return <Dialog title="设置" onClose={close} className="settings-dialog">
    <div className="settings-nav" role="tablist" aria-label="设置分类" ref={pill.containerRef} data-pill={pill.ready ? 'ready' : undefined}>
      {pill.ready && <span className="sliding-pill" aria-hidden="true" data-animated={pill.animated || undefined} data-moving={pill.moving ? 'true' : undefined} style={pill.pillStyle} />}
      {sectionKeys.map((key, index) => <button type="button" key={key} className="quiet-button" role="tab"
        id={id + '-tab-' + key} aria-controls={id + '-panel-' + key} aria-selected={section === key}
        tabIndex={section === key ? 0 : -1} onClick={() => selectSection(key)}
        onKeyDown={(event) => {
          const last = sectionKeys.length - 1;
          let next: number;
          switch (event.key) {
            case 'ArrowLeft': next = index === 0 ? last : index - 1; break;
            case 'ArrowRight': next = index === last ? 0 : index + 1; break;
            case 'Home': next = 0; break;
            case 'End': next = last; break;
            default: return;
          }
          event.preventDefault();
          selectSection(sectionKeys[next]);
          document.getElementById(id + '-tab-' + sectionKeys[next])?.focus();
        }}>{sections[key]}</button>)}
    </div>
    {sectionKeys.map((key) => <div key={key} className="settings-content" role="tabpanel"
      id={id + '-panel-' + key} aria-labelledby={id + '-tab-' + key} hidden={key !== section} tabIndex={0}>
      {key === section && <div className="section-enter">
        {section === 'appearance' && <AppearancePanel value={workspace.appearance} disabled={disabled} preview={previewAppearance}
          save={(appearance) => restore({ ...workspace, appearance })} />}
        {section === 'plugins' && (isPagesDemo
          ? <p className="muted">自定义插件请在本机完整版中使用。</p>
          : <PluginPanel workspace={workspace} library={workspace.plugins} roots={roots} disabled={disabled}
              initialTab={initialPluginTab}
              applyWorkspace={restore}
              save={(plugins) => restore({ ...workspace, plugins })} />)}
        {section === 'roots' && <RootPanel roots={roots} loadError={rootsError} refresh={refreshRoots} update={updateRoots}
          openFile={openFile} missing={foldersToReconnect(workspace, roots)} />}
        {section === 'backup' && <div className="form">
          <section className="panel">
            <h3>保存一份备份</h3>
            <p className="muted">备份会记录课程、组件、任务和外观。电脑上的笔记和 PDF 请另外复制保存。</p>
            <button type="button" onClick={() => exportConfig(workspace)}>下载备份</button>
          </section>
          <section className="panel form">
            <h3>从备份恢复</h3>
            <p className="muted">选择以前从本工作台下载的备份。恢复后，可以在「资料文件夹」重新连接电脑上的原文件。</p>
            <label>选择备份文件<input type="file" disabled={disabled} accept=".json,application/json" onChange={async (event) => {
              const request = ++fileRead.current;
              const file = event.target.files?.[0];
              setCandidate(undefined);
              setFileName('');
              setError('');
              if (!file) return;
              if (file.size > MAX_CONFIG_BYTES) {
                setError('这份文件太大。请选一份从本工作台下载的备份。');
                return;
              }
              try {
                const parsed = workspaceSchema.safeParse(JSON.parse((await file.text()).replace(/^\uFEFF/u, '')));
                if (request !== fileRead.current) return;
                if (parsed.success) {
                  setCandidate(parsed.data);
                  setFileName(file.name);
                } else setError('无法识别这份备份。请试试本工作台下载的另一份备份。');
              } catch {
                if (request === fileRead.current) setError('打不开这份备份。请试试另一份备份文件。');
              }
            }} /></label>
            {candidate && <>
              <p><strong>{fileName}</strong> · {candidate.courses.length} 门课程</p>
              <button type="button" disabled={disabled} onClick={async () => {
                if (!window.confirm('用这份备份恢复工作台？它会替换现在的课程、任务、布局和外观。若想保留现在的设置，请先下载备份。')) return;
                if (await restore(candidate)) {
                  onImported(candidate);
                  close();
                } else setError('未能恢复。请关闭设置，查看工作台顶部的提示。');
              }}>用这份备份恢复</button>
            </>}
            {error && <p className="error" role="alert">{error}</p>}
          </section>
          <section className="panel form">
            <h3>.mlwpack 一键分享包</h3>
            <p className="muted">打包多页首页、外观和插件代码。首页和插件配置可能包含私人文字、目录引用或订阅地址，请在分享前检查文件内容。</p>
            <div className="row">
              <button type="button" onClick={() => exportMlwPack(workspace)}>导出 .mlwpack 分享包</button>
            </div>
            <label>导入 .mlwpack 分享包<input type="file" disabled={disabled} accept=".mlwpack,.json,application/json" onChange={async (event) => {
              const file = event.target.files?.[0];
              setPackCandidate(undefined);
              setPackStatus('');
              setError('');
              if (!file) return;
              if (file.size > MAX_CONFIG_BYTES) { setError('分享包文件过大。'); return; }
              try {
                const parsed = mlwPackSchema.safeParse(JSON.parse((await file.text()).replace(/^\uFEFF/u, '')));
                if (parsed.success) setPackCandidate(parsed.data);
                else setError('无法识别该 .mlwpack 文件。');
              } catch {
                setError('无法解析 .mlwpack 分享包。');
              }
            }} /></label>
            {packCandidate && <div className="stack">
              <p><strong>{packCandidate.name}</strong> · {packCandidate.homePages.length} 个首页标签 · {packCandidate.plugins.length} 个插件</p>
              <button type="button" className="primary" disabled={disabled} onClick={async () => {
                if (!window.confirm('应用该 .mlwpack 分享包？将更新外观和首页，并启用包内插件。插件可按声明权限读取或修改工作台数据，请确认来源可信。')) return;
                const existing = new Map(workspace.plugins.packages.map((pkg) => [pkg.manifest.id, pkg]));
                const mergedPackages = [...workspace.plugins.packages];
                for (const manifest of packCandidate.plugins) {
                  if (existing.has(manifest.id)) {
                    const idx = mergedPackages.findIndex((p) => p.manifest.id === manifest.id);
                    if (idx >= 0) mergedPackages[idx] = { ...mergedPackages[idx], manifest, enabled: true };
                  } else if (mergedPackages.length < MAX_PLUGIN_PACKAGES) {
                    mergedPackages.push(installPlugin(manifest));
                  }
                }
                const withPlugins: Workspace = {
                  ...workspace,
                  appearance: packCandidate.appearance,
                  plugins: { ...workspace.plugins, packages: mergedPackages },
                };
                const next = commitHomePages(withPlugins, packCandidate.homePages, packCandidate.homePages[0].id);
                if (await restore(next)) {
                  setPackCandidate(undefined);
                  setPackStatus('已成功应用 .mlwpack 分享包');
                } else setError('应用分享包失败。');
              }}>应用分享包</button>
            </div>}
            {packStatus && <p role="status" className="muted">{packStatus}</p>}
          </section>
        </div>}
      </div>}
    </div>)}
  </Dialog>;
}
