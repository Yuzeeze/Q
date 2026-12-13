import { useId, useState } from 'react';
import type { AiProviderPublic } from '../../../shared/ai.ts';
import type { Appearance } from '../../../shared/appearance.ts';
import { AppearancePanel } from './AppearancePanel.tsx';
import { AiSettingsPanel } from './AiSettingsPanel.tsx';
import { PluginPanel } from '../plugins/PluginPanel.tsx';
import { MAX_CONFIG_BYTES, workspaceSchema } from '../../../shared/workspace.ts';
import type { Workspace } from '../../../shared/workspace.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { message } from '../../services/api.ts';
import type { RootGrant } from '../../../shared/files.ts';
import { RootPanel } from './RootPanel.tsx';

export function exportConfig(workspace: Workspace) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(workspace, null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'learning-workspace.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const sections = { appearance: '外观', plugins: '插件', roots: '目录授权', ai: 'AI 助教', backup: '备份与恢复' } as const;
export type SettingsSection = keyof typeof sections;
const sectionKeys = Object.keys(sections) as SettingsSection[];

export function ConfigPanel({
  workspace, disabled, close, restore, roots, rootsError, refreshRoots, updateRoots,
  aiProviders, updateAiProviders, previewAppearance, initialSection, onImported,
}: {
  workspace: Workspace;
  disabled: boolean;
  close: () => void;
  restore: (workspace: Workspace) => Promise<boolean>;
  roots: RootGrant[];
  rootsError: string;
  refreshRoots: () => void;
  updateRoots: (roots: RootGrant[]) => void;
  aiProviders: AiProviderPublic[];
  updateAiProviders: (providers: AiProviderPublic[]) => void;
  previewAppearance: (value: Appearance | undefined) => void;
  initialSection: SettingsSection;
  onImported: (workspace: Workspace) => void;
}) {
  const id = useId();
  const [section, setSection] = useState(initialSection);
  const [candidate, setCandidate] = useState<Workspace>();
  const [fileName, setFileName] = useState('');
  const [error, setError] = useState('');
  function selectSection(next: SettingsSection) {
    if (next === section) return;
    setSection(next);
    setCandidate(undefined);
    setFileName('');
    setError('');
  }

  return <Dialog title="设置" onClose={close} className="settings-dialog">
    <div className="settings-nav" role="tablist" aria-label="设置分类">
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
        {section === 'plugins' && <PluginPanel library={workspace.plugins} disabled={disabled} save={(plugins) => restore({ ...workspace, plugins })} />}
        {section === 'roots' && <RootPanel roots={roots} loadError={rootsError} refresh={refreshRoots} update={updateRoots} />}
        {section === 'ai' && <AiSettingsPanel aiPrefs={workspace.ai} providers={aiProviders} disabled={disabled}
          savePrefs={(ai) => restore({ ...workspace, ai })} updateProviders={updateAiProviders} />}
        {section === 'backup' && <div className="form">
          <section className="panel">
            <h3>配置备份</h3>
            <button type="button" onClick={() => exportConfig(workspace)}>导出配置 JSON</button>
          </section>
          <section className="panel form">
            <h3>从配置恢复</h3>
            <label>选择 JSON 文件<input type="file" disabled={disabled} accept=".json,application/json" onChange={async (event) => {
              const file = event.target.files?.[0];
              setCandidate(undefined);
              setFileName('');
              setError('');
              if (!file) return;
              try {
                if (file.size > MAX_CONFIG_BYTES) throw new Error('配置文件超过 2 MiB。');
                const parsed = workspaceSchema.safeParse(JSON.parse((await file.text()).replace(/^\uFEFF/u, '')));
                if (!parsed.success) {
                  const issue = parsed.error.issues[0];
                  throw new Error('配置无效。' + issue.path.join('.') + ' · ' + issue.message);
                }
                setCandidate(parsed.data);
                setFileName(file.name);
              } catch (failure) {
                setError(message(failure));
              }
            }} /></label>
            {candidate && <>
              <p>{fileName} 校验通过，含 {candidate.courses.length} 门课程。</p>
              <button type="button" disabled={disabled} onClick={async () => {
                if (!window.confirm('以这份备份替换当前课程配置？当前有效配置会保留在磁盘备份中。')) return;
                if (await restore(candidate)) {
                  onImported(candidate);
                  close();
                } else setError('保存未成功，请关闭设置查看保存状态。');
              }}>确认导入</button>
            </>}
            {error && <p className="error" role="alert">{error}</p>}
          </section>
        </div>}
      </div>}
    </div>)}
  </Dialog>;
}
