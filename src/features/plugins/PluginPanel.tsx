import { useState } from 'react';
import { builtinPlugins, installPlugin, pluginPackageSchema } from '../../../shared/plugins.ts';
import type { BuiltinPlugin, InstalledPlugin, PluginLibrary, PluginPackage } from '../../../shared/plugins.ts';
import { message } from '../../services/api.ts';
import { bundledPlugins } from './bundled.ts';

function downloadPlugin(manifest: PluginPackage) {
  const blob = new Blob([JSON.stringify(manifest, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = manifest.id + '.mlw-plugin.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function PluginPanel({ library, disabled, save }: {
  library: PluginLibrary; disabled: boolean; save: (next: PluginLibrary) => Promise<boolean>;
}) {
  const [candidate, setCandidate] = useState<PluginPackage>();
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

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

  const blocked = disabled || busy;
  const entry = candidate && library.packages.find(({ manifest }) => manifest.id === candidate.id);
  function updatePackage(plugin: InstalledPlugin, status: string) {
    return apply({ ...library, packages: library.packages.map((item) => item.manifest.id === plugin.manifest.id ? plugin : item) }, status);
  }

  return <div className="form plugin-panel">
    <section className="panel form">
      <h3>本地插件包</h3>
      <label>导入插件 JSON<input type="file" accept=".json,application/json" disabled={blocked} onChange={async (event) => {
        const file = event.target.files?.[0];
        setCandidate(undefined);
        setFeedback('');
        setError('');
        if (!file) return;
        try {
          if (file.size > 160_000) throw new Error('插件包超过文件大小限制。');
          const parsed = pluginPackageSchema.safeParse(JSON.parse((await file.text()).replace(/^\uFEFF/u, '')));
          if (!parsed.success) throw new Error('插件包格式无效。' + parsed.error.issues[0].path.join('.'));
          setCandidate(parsed.data);
        } catch (failure) {
          setError(message(failure));
        }
      }} /></label>
      {candidate && <div>
        <strong>{candidate.name}</strong> <small className="muted">{candidate.id} · {candidate.version}</small>
        {candidate.description && <p>{candidate.description}</p>}
        <button type="button" className="primary" disabled={blocked || (!entry && library.packages.length >= 16)} onClick={async () => {
          const ok = entry ? await updatePackage({ ...entry, manifest: candidate }, '插件已替换')
            : await apply({ ...library, packages: [...library.packages, installPlugin(candidate)] }, '插件已安装');
          if (ok) setCandidate(undefined);
        }}>{entry ? '替换同 ID 插件' : '安装插件'}</button>
      </div>}
      {error && <p className="error" role="alert">{error}</p>}
      {feedback && <p className="muted" role="status">{feedback}</p>}
    </section>

    <section className="panel">
      <h3>附带插件</h3>
      <ul className="plain-list plugin-entries">{bundledPlugins.map((manifest) => {
        const alreadyInstalled = library.packages.some((item) => item.manifest.id === manifest.id);
        return <li key={manifest.id}>
          <div><strong>{manifest.name}</strong><p className="muted">{manifest.description}</p></div>
          <div className="row">
            <button type="button" disabled={blocked || alreadyInstalled || library.packages.length >= 16}
              onClick={() => void apply({ ...library, packages: [...library.packages, installPlugin(manifest)] }, '插件已安装')}>
              {alreadyInstalled ? '已安装' : '安装 ' + manifest.name}
            </button>
            <button type="button" className="quiet-button" onClick={() => downloadPlugin(manifest)}>下载插件包</button>
          </div>
        </li>;
      })}</ul>
    </section>

    <section className="panel">
      <h3>已安装</h3>
      {library.packages.length === 0 && <p className="muted">尚未安装额外插件。</p>}
      <ul className="plain-list plugin-entries">{library.packages.map((plugin) => <li key={plugin.manifest.id}>
        <div><strong>{plugin.manifest.name}</strong> <small className="muted">{plugin.manifest.id} · {plugin.manifest.version}</small></div>
        <div className="row">
          <label className="check"><input type="checkbox" checked={plugin.enabled} disabled={blocked} onChange={(event) => {
            void updatePackage({ ...plugin, enabled: event.target.checked }, '插件状态已保存');
          }} />启用</label>
          <button type="button" disabled={blocked || !plugin.enabled} onClick={() => {
            void updatePackage({ ...plugin, showOnHome: !plugin.showOnHome }, '首页配置已保存');
          }}>{plugin.showOnHome ? '移出首页' : '添加到首页'}</button>
          <button type="button" disabled={blocked} className="danger-button" onClick={() => {
            if (window.confirm('卸载「' + plugin.manifest.name + '」？首页实例及其数据会移除。课程组件仍会保留，重新安装同 ID 后可恢复显示。')) {
              void apply({ ...library, packages: library.packages.filter((item) => item !== plugin) }, '插件已卸载');
            }
          }}>卸载</button>
        </div>
      </li>)}</ul>
    </section>

    <section className="panel">
      <h3>内置插件</h3>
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
  </div>;
}
