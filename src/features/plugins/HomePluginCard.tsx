import { useState } from 'react';
import { Settings2 } from 'lucide-react';
import { pluginSupportsSlot } from '../../../shared/plugins.ts';
import type { InstalledPlugin, PluginBannerChip, PluginContextSlice, PluginIntent, PluginValues } from '../../../shared/plugins.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { useSlidingPill } from '../../components/useSlidingPill.ts';
import { message } from '../../services/api.ts';
import { onCardSpotlightMove } from '../../services/useCardSpotlight.ts';
import { resolvePluginIcon } from './pluginIcons.tsx';
import { PluginFields, PluginWidget } from './PluginWidget.tsx';

export function BannerPluginDialog({
  plugin,
  disabled,
  context,
  initialTab = 'panel',
  showBannerToggle = true,
  save,
  onIntent,
  onBannerChip,
  onToast,
  onOpenBannerSettings,
  close,
}: {
  plugin: InstalledPlugin;
  disabled: boolean;
  context?: PluginContextSlice;
  initialTab?: 'panel' | 'settings';
  showBannerToggle?: boolean;
  save: (plugin: InstalledPlugin) => Promise<boolean>;
  onIntent?: (intent: PluginIntent) => void;
  onBannerChip?: (chip: PluginBannerChip | null) => void;
  onToast?: (text: string) => void;
  onOpenBannerSettings?: () => void;
  close: () => void;
}) {
  const { manifest, home } = plugin;
  const hasFields = manifest.fields.length > 0;
  const canRunPanel = plugin.enabled && context !== undefined;
  const hasHome = pluginSupportsSlot(manifest, 'home');
  const hasBanner = showBannerToggle && pluginSupportsSlot(manifest, 'banner');
  const [tab, setTab] = useState<'panel' | 'settings'>(!canRunPanel && hasFields ? 'settings' : hasFields ? initialTab : 'panel');
  const [settings, setSettings] = useState<PluginValues>(() => home.settings);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const pill = useSlidingPill<HTMLDivElement>("[aria-pressed='true']", tab);
  const blocked = disabled || busy;
  const shownOnBanner = plugin.showOnBanner ?? true;

  async function runSave(next: InstalledPlugin, okText: string, closeAfter = false) {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      if (!await save(next)) {
        setError('保存失败，请重试。');
        return false;
      }
      if (closeAfter) {
        onToast?.(okText);
        close();
      } else {
        setStatus(okText);
      }
      return true;
    } catch (failure) {
      setError(message(failure));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={manifest.name} className="plugin-quick-dialog" saving={busy} onClose={() => { if (!busy) close(); }}>
    <div className="form plugin-quick-body">
      {manifest.description && <p className="muted plugin-quick-desc">{manifest.description}</p>}
      {hasFields && canRunPanel && <div className="row plugin-quick-tabs">
        <div className="segmented" role="group" aria-label={manifest.name + '视图'} ref={pill.containerRef}
          data-pill={pill.ready ? 'ready' : undefined}>
          {pill.ready && <span className="sliding-pill" aria-hidden="true"
            data-animated={pill.animated || undefined} style={pill.pillStyle} />}
          <button type="button" aria-pressed={tab === 'panel'} onClick={() => { setError(''); setStatus(''); setTab('panel'); }}>
            交互面板
          </button>
          <button type="button" aria-pressed={tab === 'settings'} onClick={() => {
            setError('');
            setStatus('');
            setSettings(plugin.home.settings);
            setTab('settings');
          }}>
            参数配置
          </button>
        </div>
      </div>}
      {tab === 'panel' ? <div className="plugin-quick-panel">
        <PluginWidget manifest={manifest} slot={home} disabled={blocked} context={context}
          onBannerChip={onBannerChip} onToast={onToast}
          onIntent={(intent) => {
            if (intent.kind === 'navigate') close();
            onIntent?.(intent);
          }}
          saveState={(state) => save({ ...plugin, home: { ...plugin.home, state } })} />
      </div> : <form className="form" onSubmit={async (event) => {
        event.preventDefault();
        await runSave({ ...plugin, home: { ...plugin.home, settings } }, '插件参数已保存');
      }}>
        <PluginFields manifest={manifest} settings={settings} change={setSettings} />
        <div className="row">
          <button type="submit" disabled={blocked} className="primary">保存配置</button>
        </div>
      </form>}
      <div className="viewer-status-strip">
        {error && <span className="error" role="alert">{error}</span>}
        {status && <span className="muted" role="status">{status}</span>}
      </div>
      <footer className="row plugin-quick-footer">
        <div className="row plugin-quick-footer-start">
          {hasHome && <button type="button" className="quiet-button" disabled={blocked}
            onClick={() => void runSave(
              { ...plugin, showOnHome: !plugin.showOnHome },
              plugin.showOnHome ? '已移出首页卡片' : '已固定到首页卡片',
            )}>
            {plugin.showOnHome ? '移出首页' : '固定到首页'}
          </button>}
          {hasBanner && <button type="button" className="quiet-button" disabled={blocked}
            onClick={() => void runSave(
              { ...plugin, showOnBanner: !shownOnBanner },
              shownOnBanner ? `已隐藏「${manifest.name}」横幅胶囊` : `已在横幅显示「${manifest.name}」`,
              shownOnBanner,
            )}>
            {shownOnBanner ? '隐藏此胶囊' : '挂到横幅'}
          </button>}
        </div>
        {onOpenBannerSettings && <button type="button" className="quiet-button" disabled={blocked} onClick={() => {
          close();
          onOpenBannerSettings();
        }}>横幅设置</button>}
      </footer>
    </div>
  </Dialog>;
}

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
