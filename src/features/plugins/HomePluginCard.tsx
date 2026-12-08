import { useState } from 'react';
import { Settings2 } from 'lucide-react';
import type { InstalledPlugin, PluginBannerChip, PluginContextSlice, PluginIntent, PluginValues } from '../../../shared/plugins.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { message } from '../../services/api.ts';
import { onCardSpotlightMove } from '../../services/useCardSpotlight.ts';
import { resolvePluginIcon } from './pluginIcons.tsx';
import { PluginFields, PluginWidget } from './PluginWidget.tsx';

export function HomePluginCard({ plugin, disabled, context, save, onIntent, onBannerChip, onToast }: {
  plugin: InstalledPlugin;
  disabled: boolean;
  context?: PluginContextSlice;
  save: (plugin: InstalledPlugin) => Promise<boolean>;
  onIntent?: (intent: PluginIntent) => void;
  onBannerChip?: (chip: PluginBannerChip | null) => void;
  onToast?: (text: string) => void;
}) {
  const { manifest, home } = plugin;
  const Icon = resolvePluginIcon(manifest.icon);
  const [settings, setSettings] = useState<PluginValues>();
  const [error, setError] = useState('');
  return <section className="home-card" onPointerMove={onCardSpotlightMove}>
    <header className="home-card-header">
      <div className="home-card-heading">
        <span className="home-card-icon"><Icon aria-hidden="true" /></span>
        <h2>{manifest.name}</h2>
      </div>
      <div className="row">
        {manifest.apiVersion === 2 && <span className="home-card-meta">v2</span>}
        {!!manifest.fields.length && <button type="button" className="quiet-button home-icon-button" disabled={disabled}
          aria-label={'配置' + manifest.name} title="配置组件"
          onClick={() => { setError(''); setSettings(home.settings); }}><Settings2 className="tool-icon" aria-hidden="true" /></button>}
      </div>
    </header>
    <div className="home-plugin-body">
      <PluginWidget manifest={manifest} slot={home} disabled={disabled || !!settings} context={context}
        onIntent={onIntent} onBannerChip={onBannerChip} onToast={onToast}
        saveState={(state) => save({ ...plugin, home: { ...home, state } })} />
    </div>
    {settings && <Dialog title={'配置' + manifest.name} onClose={() => setSettings(undefined)}>
      <form className="form" onSubmit={async (event) => {
        event.preventDefault();
        setError('');
        try {
          if (await save({ ...plugin, home: { ...home, settings } })) setSettings(undefined);
          else setError('保存失败。');
        } catch (failure) {
          setError(message(failure));
        }
      }}>
        <PluginFields manifest={manifest} settings={settings} change={setSettings} />
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" disabled={disabled} className="primary">保存配置</button>
      </form>
    </Dialog>}
  </section>;
}
