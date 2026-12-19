import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { defaultWelcomeWeather, localDay, MAX_HABITS, weatherConditions } from '../../../shared/home.ts';
import type { Home, WeatherCondition, WelcomeWeather } from '../../../shared/home.ts';
import { builtinPlugins, pluginMissingBuiltins, pluginSupportsSlot } from '../../../shared/plugins.ts';
import type { PluginBannerChip, PluginLibrary } from '../../../shared/plugins.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { useSlidingPill } from '../../components/useSlidingPill.ts';
import { isPagesDemo, message } from '../../services/api.ts';
import { resolvePluginIcon } from '../plugins/pluginIcons.tsx';
import type { HomeWidgetContext } from './HomeWidgetFrame.tsx';
import { fetchExtendedWeather, weatherConditionMeta } from './welcomeWeather.ts';
import { WeatherSourceFields } from './WeatherSourceFields.tsx';
import { WelcomeWallpaperFields } from './WelcomeWallpaperFields.tsx';

export type SettingsTarget = 'all' | 'welcome' | 'habits';

export type BannerPluginChanges = {
  builtinToggles: Partial<Record<'sky' | 'weather' | 'ambient', boolean>>;
  packageUpdates: { id: string; enabled: boolean; showOnBanner: boolean }[];
  bannerOrder: string[];
};

export function HomeForm({ home, target, plugins, bannerChips, managePlugins, inspectPlugin, close, submit, roots }: {
  home: Home; target: SettingsTarget;
  plugins: PluginLibrary;
  bannerChips: Record<string, PluginBannerChip | null>;
  managePlugins: () => void;
  inspectPlugin: (id: string, tab: 'panel' | 'settings') => void;
  close: () => void;
  submit: (next: Home, pluginChanges?: BannerPluginChanges) => Promise<boolean>;
  roots: HomeWidgetContext['roots'];
}) {
  const [name, setName] = useState(home.name);
  const [clock, setClock] = useState(home.welcome?.clock ?? true);
  const [courseCount, setCourseCount] = useState(home.welcome?.courseCount ?? true);
  const [showSeconds, setShowSeconds] = useState(home.welcome?.showSeconds ?? false);
  const [showGoal, setShowGoal] = useState(home.welcome?.showGoal ?? false);
  const [showLearningAge, setShowLearningAge] = useState(home.welcome?.showLearningAge ?? false);
  const [learningSince, setLearningSince] = useState(home.welcome?.learningSince ?? '');
  const [draftSkyEnabled, setDraftSkyEnabled] = useState(() => !plugins.disabledBuiltins.includes('sky'));
  const [draftWeatherPluginEnabled, setDraftWeatherPluginEnabled] = useState(() => !plugins.disabledBuiltins.includes('weather'));
  const [draftAmbientEnabled, setDraftAmbientEnabled] = useState(() => !plugins.disabledBuiltins.includes('ambient'));
  const bannerPackages = plugins.packages.filter((pkg) => pluginSupportsSlot(pkg.manifest, 'banner'));
  const packageById = new Map(bannerPackages.map((pkg) => [pkg.manifest.id, pkg]));
  const [bannerState, setBannerState] = useState(() => bannerPackages.map((pkg) => ({
    id: pkg.manifest.id,
    enabled: pkg.enabled,
    showOnBanner: pkg.showOnBanner ?? true,
  })));
  const effectiveDisabledBuiltins = Array.from(new Set([
    ...plugins.disabledBuiltins.filter((id) => id !== 'sky' && id !== 'weather' && id !== 'ambient'),
    ...(draftSkyEnabled ? [] : ['sky' as const]),
    ...(draftWeatherPluginEnabled ? [] : ['weather' as const]),
    ...(draftAmbientEnabled ? [] : ['ambient' as const]),
  ]));
  const activeBannerRows = bannerState.filter((item) => {
    const pkg = packageById.get(item.id);
    return !!pkg && item.enabled && pluginMissingBuiltins(pkg.manifest, effectiveDisabledBuiltins).length === 0;
  });
  const enabledBannerCount = activeBannerRows.length;
  const shownBannerCount = activeBannerRows.filter((item) => item.showOnBanner).length;
  const [wallpaper, setWallpaper] = useState({
    wallpaper: home.welcome?.wallpaper, wallpaperOpacity: home.welcome?.wallpaperOpacity, wallpaperTint: home.welcome?.wallpaperTint,
  });
  const [weather, setWeather] = useState<WelcomeWeather>(() => ({
    ...defaultWelcomeWeather,
    mode: isPagesDemo ? 'manual' : defaultWelcomeWeather.mode,
    ...home.welcome?.weather,
  }));
  const [probe, setProbe] = useState<{ kind: 'idle' | 'loading' | 'ok' | 'error'; text: string }>({ kind: 'idle', text: '' });
  const probeAbort = useRef<AbortController | null>(null);
  const cityInputRef = useRef<HTMLInputElement>(null);
  const modePill = useSlidingPill<HTMLDivElement>("[aria-pressed='true']", `${weather.enabled}:${weather.mode}`);
  const [habits, setHabits] = useState(home.habits);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => { probeAbort.current?.abort(); }, []);

  async function testWeather() {
    if (!weather.city.trim()) {
      setProbe({ kind: 'error', text: '请先在左侧输入城市名称或经纬度（例如 南京、上海）。' });
      cityInputRef.current?.focus();
      return;
    }
    probeAbort.current?.abort();
    const controller = new AbortController();
    probeAbort.current = controller;
    setProbe({ kind: 'loading', text: '正在查询…' });
    try {
      const live = await fetchExtendedWeather(weather, true, controller.signal);
      if (controller.signal.aborted) return;
      const unitLabel = live.unit === 'f' ? '°F' : '°C';
      const sunNote = live.sunrise && live.sunset ? `（日出 ${live.sunrise} · 日落 ${live.sunset}）` : '';
      setProbe({ kind: 'ok', text: `已获取：${live.city} · ${live.label} ${live.temperature}${unitLabel}${sunNote}` });
    } catch (failure) {
      if (controller.signal.aborted) return;
      setProbe({ kind: 'error', text: message(failure) });
    }
  }

  const title = target === 'all' ? '首页设置' : target === 'welcome' ? '欢迎横幅设置' : '习惯打卡设置';
  return <Dialog title={title} onClose={() => { if (!busy) close(); }}>
    <form className="form" onSubmit={async (event) => {
      event.preventDefault();
      if (target !== 'habits' && draftWeatherPluginEnabled && weather.enabled && weather.mode === 'auto' && !weather.city.trim()) {
        return setError('请填写城市名称或经纬度，或切换为「手动自定义」。');
      }
      const titles = habits.map(({ title }) => title.trim());
      if (titles.some((title) => !title)) return setError('请填写每项习惯的名称。');
      const ids = new Set(habits.map(({ id }) => id));
      const checkIns = Object.fromEntries(Object.entries(home.checkIns)
        .map(([date, values]) => [date, values.filter((id) => ids.has(id))] as const)
        .filter(([, values]) => values.length > 0));
      const cleanedWeather: WelcomeWeather = {
        ...weather,
        city: weather.city.trim(),
        temperature: weather.temperature.trim(),
        note: weather.note.trim(),
      };
      const keepWeather = cleanedWeather.enabled || Boolean(home.welcome?.weather);
      const nextWelcome = home.welcome || !clock || !courseCount || keepWeather || showSeconds || showGoal || showLearningAge || wallpaper.wallpaper
        ? { clock, courseCount, ...(showSeconds ? { showSeconds } : {}), ...(showGoal ? { showGoal } : {}),
          ...(showLearningAge ? { showLearningAge } : {}), ...(learningSince ? { learningSince } : {}),
          ...(wallpaper.wallpaper ? wallpaper : {}),
          ...(keepWeather ? { weather: cleanedWeather } : {}) }
        : undefined;
      setBusy(true);
      setError('');
      try {
        const pluginChanges: BannerPluginChanges | undefined = target === 'habits' ? undefined : {
          builtinToggles: {
            sky: draftSkyEnabled,
            weather: draftWeatherPluginEnabled,
            ambient: draftAmbientEnabled,
          },
          packageUpdates: bannerState.map(({ id, enabled, showOnBanner }) => ({ id, enabled, showOnBanner })),
          bannerOrder: bannerState.map(({ id }) => id),
        };
        if (await submit({
          ...home, name: name.trim(), welcome: nextWelcome,
          habits: habits.map((habit, index) => ({ ...habit, title: titles[index] })), checkIns,
        }, pluginChanges)) {
          close();
        } else setError('首页设置保存失败。');
      } catch (failure) {
        setError(message(failure));
      } finally {
        setBusy(false);
      }
    }}>
      {target !== 'habits' && <>
        <label>称呼（选填）<input value={name} maxLength={40} onChange={(event) => setName(event.target.value)} /></label>
        <div className="welcome-basic-checks">
          <label className="check"><input type="checkbox" checked={clock} onChange={(event) => setClock(event.target.checked)} />显示时钟</label>
          {clock && <label className="check"><input type="checkbox" checked={showSeconds} onChange={(event) => setShowSeconds(event.target.checked)} />显示秒数</label>}
          <label className="check"><input type="checkbox" checked={courseCount} onChange={(event) => setCourseCount(event.target.checked)} />显示课程数量</label>
          <label className="check"><input type="checkbox" checked={showGoal} onChange={(event) => setShowGoal(event.target.checked)} />显示学习目标倒计时</label>
          <label className="check"><input type="checkbox" checked={showLearningAge}
            onChange={(event) => setShowLearningAge(event.target.checked)} />显示学习龄</label>
        </div>
        {showLearningAge && <label>学习起始日（选填）<input type="date" value={learningSince} max={localDay(new Date())}
          onChange={(event) => setLearningSince(event.target.value)} /><small>留空时使用已有的课程创建、专注或打卡记录。</small></label>}
        <fieldset className="resource-form welcome-banner-controls">
          <legend>横幅胶囊与全局插件</legend>
          <div className="row welcome-banner-controls-head">
            <small className="muted">全局生效，与「设置 → 插件」和微内核同步，作用于所有首页标签页。</small>
            <button type="button" className="quiet-button" disabled={busy} onClick={() => {
              close();
              managePlugins();
            }}>打开插件中心</button>
          </div>
          <div className="welcome-banner-builtins">
            <label className="check">
              <input type="checkbox" checked={draftSkyEnabled} disabled={busy}
                onChange={(event) => setDraftSkyEnabled(event.target.checked)} />
              <span>昼夜流动天光</span>
            </label>
            <label className="check">
              <input type="checkbox" checked={draftWeatherPluginEnabled} disabled={busy}
                onChange={(event) => {
                  setDraftWeatherPluginEnabled(event.target.checked);
                  setError('');
                }} />
              <span>实时与手动天气</span>
            </label>
            <label className="check">
              <input type="checkbox" checked={draftAmbientEnabled} disabled={busy}
                onChange={(event) => setDraftAmbientEnabled(event.target.checked)} />
              <span>专注环境音</span>
            </label>
          </div>
          {bannerPackages.length > 0 ? <>
            <div className="row welcome-banner-plugin-bar">
              <small className="muted">已安装插件胶囊（显示 {shownBannerCount} / {bannerPackages.length}）</small>
              <div className="row welcome-banner-plugin-bulk">
                <button type="button" className="quiet-button" disabled={busy || shownBannerCount === enabledBannerCount}
                  onClick={() => setBannerState((prev) => prev.map((item) => {
                    const pkg = packageById.get(item.id);
                    const usable = !!pkg && item.enabled && pluginMissingBuiltins(pkg.manifest, effectiveDisabledBuiltins).length === 0;
                    return usable ? { ...item, showOnBanner: true } : item;
                  }))}>全部显示</button>
                <button type="button" className="quiet-button" disabled={busy || shownBannerCount === 0}
                  onClick={() => setBannerState((prev) => prev.map((item) => ({ ...item, showOnBanner: false })))}>
                  全部隐藏
                </button>
              </div>
            </div>
            <ul className="plain-list welcome-banner-plugin-list">
              {bannerState.map((item, index) => {
                const pkg = packageById.get(item.id);
                if (!pkg) return null;
                const Icon = resolvePluginIcon(pkg.manifest.icon);
                const chip = bannerChips[item.id];
                const missing = pluginMissingBuiltins(pkg.manifest, effectiveDisabledBuiltins);
                const canShow = item.enabled && missing.length === 0;
                return <li key={item.id} className="welcome-banner-plugin-item" data-disabled={!canShow ? 'true' : undefined}>
                  <div className="welcome-banner-plugin-main">
                    <label className="check">
                      <input type="checkbox" checked={item.showOnBanner} disabled={busy || !canShow}
                        onChange={(event) => setBannerState((prev) => prev.map((entry) =>
                          entry.id === item.id ? { ...entry, showOnBanner: event.target.checked } : entry))} />
                      <Icon className="tool-icon plugin-entry-icon" aria-hidden="true" />
                      <span>{pkg.manifest.name}</span>
                    </label>
                    {chip && canShow && item.showOnBanner && <span className="plugin-badge" data-tone="muted">{chip.text}</span>}
                    {!item.enabled && <span className="plugin-badge" data-tone="muted">已停用</span>}
                    {item.enabled && missing.length > 0 && <span className="plugin-badge" data-tone="muted">休眠 · 缺{missing.map((dep) => builtinPlugins[dep]).join('、')}</span>}
                  </div>
                  <div className="row welcome-banner-plugin-actions">
                    <button type="button" className="quiet-button" disabled={busy || index === 0}
                      aria-label={`上移 ${pkg.manifest.name}`} title="上移"
                      onClick={() => setBannerState((prev) => {
                        const next = [...prev];
                        [next[index - 1], next[index]] = [next[index], next[index - 1]];
                        return next;
                      })}><ChevronUp className="tool-icon" aria-hidden="true" /></button>
                    <button type="button" className="quiet-button" disabled={busy || index === bannerState.length - 1}
                      aria-label={`下移 ${pkg.manifest.name}`} title="下移"
                      onClick={() => setBannerState((prev) => {
                        const next = [...prev];
                        [next[index], next[index + 1]] = [next[index + 1], next[index]];
                        return next;
                      })}><ChevronDown className="tool-icon" aria-hidden="true" /></button>
                    <button type="button" className="quiet-button" disabled={busy || (!pkg.manifest.fields.length && (!pkg.enabled || pluginMissingBuiltins(pkg.manifest, plugins.disabledBuiltins).length > 0))}
                      aria-label={`调节 ${pkg.manifest.name}`} title="打开插件交互面板与参数设置"
                      onClick={() => inspectPlugin(item.id, pkg.enabled && pluginMissingBuiltins(pkg.manifest, plugins.disabledBuiltins).length === 0 ? 'panel' : 'settings')}>
                      调节
                    </button>
                    <button type="button" className="quiet-button" disabled={busy}
                      aria-label={`${item.enabled ? '停用' : '启用'} ${pkg.manifest.name}`}
                      onClick={() => setBannerState((prev) => prev.map((entry) =>
                        entry.id === item.id ? { ...entry, enabled: !entry.enabled } : entry))}>
                      {item.enabled ? '停用' : '启用'}
                    </button>
                  </div>
                </li>;
              })}
            </ul>
          </> : <p className="muted welcome-banner-empty">暂无已安装的横幅胶囊插件，可在「插件中心」按需安装。</p>}
        </fieldset>
        <WelcomeWallpaperFields value={wallpaper} change={(next) => setWallpaper({
          wallpaper: next.wallpaper, wallpaperOpacity: next.wallpaperOpacity, wallpaperTint: next.wallpaperTint,
        })} roots={roots} />
        {draftWeatherPluginEnabled && <label className="check"><input type="checkbox" checked={weather.enabled} onChange={(event) => {
          setWeather({ ...weather, enabled: event.target.checked });
          setError('');
        }} />显示天气</label>}
        {draftWeatherPluginEnabled && <div className="welcome-weather-collapse" data-open={weather.enabled ? 'true' : 'false'}
          inert={!weather.enabled} aria-hidden={!weather.enabled}>
          <div>
            <fieldset className="resource-form welcome-weather-fieldset">
              <legend>天气设置</legend>
              <div className="row welcome-weather-mode-row">
                <div className="segmented" role="group" aria-label="天气来源" ref={modePill.containerRef}
                  data-pill={modePill.ready ? 'ready' : undefined}>
                  {modePill.ready && <span className="sliding-pill" aria-hidden="true"
                    data-animated={modePill.animated || undefined} style={modePill.pillStyle} />}
                  <button type="button" aria-pressed={weather.mode === 'auto'} onClick={() => {
                    probeAbort.current?.abort();
                    setWeather({ ...weather, mode: 'auto' });
                    setProbe({ kind: 'idle', text: '' });
                    setError('');
                  }}>自动联网</button>
                  <button type="button" aria-pressed={weather.mode === 'manual'} onClick={() => {
                    probeAbort.current?.abort();
                    setWeather({ ...weather, mode: 'manual' });
                    setProbe({ kind: 'idle', text: '' });
                    setError('');
                  }}>手动自定义</button>
                </div>
                <label className="inline welcome-weather-unit">单位
                  <select aria-label="温度单位" value={weather.unit} onChange={(event) => {
                    probeAbort.current?.abort();
                    setWeather({ ...weather, unit: event.target.value as 'c' | 'f' });
                    setProbe({ kind: 'idle', text: '' });
                  }}>
                    <option value="c">°C</option>
                    <option value="f">°F</option>
                  </select>
                </label>
              </div>
              {weather.mode === 'auto' ? <>
                <div className="welcome-weather-city-row">
                  <label>城市或经纬度
                    <input ref={cityInputRef} value={weather.city} maxLength={40} placeholder="例如 南京、上海 或 31.23, 121.47"
                      onChange={(event) => {
                        probeAbort.current?.abort();
                        setWeather({ ...weather, city: event.target.value, resolved: undefined });
                        setProbe({ kind: 'idle', text: '' });
                        setError('');
                      }} />
                  </label>
                  <button type="button" disabled={busy || probe.kind === 'loading'}
                    onClick={() => { void testWeather(); }}>{probe.kind === 'loading' ? '查询中…' : '测试获取'}</button>
                </div>
                {probe.text && <p className={probe.kind === 'error' ? 'error welcome-weather-probe' : 'muted welcome-weather-probe'}
                  role={probe.kind === 'error' ? 'alert' : 'status'}>{probe.text}</p>}
                {!isPagesDemo && <WeatherSourceFields weather={weather} disabled={busy}
                  active={weather.enabled && weather.mode === 'auto'} change={(next) => {
                    probeAbort.current?.abort();
                    setWeather(next);
                    setProbe({ kind: 'idle', text: '' });
                    setError('');
                  }} />}
                <small className="muted">实时天气每 15 分钟更新。</small>
              </> : <>
                <div className="welcome-weather-manual-grid">
                  <label>天气状态
                    <select value={weather.condition} onChange={(event) =>
                      setWeather({ ...weather, condition: event.target.value as WeatherCondition })}>
                      {weatherConditions.map((code) => <option key={code} value={code}>{weatherConditionMeta[code].label}</option>)}
                    </select>
                  </label>
                  <label>温度（选填）
                    <input value={weather.temperature} maxLength={12} placeholder="例如 18 或 12~19"
                      onChange={(event) => setWeather({ ...weather, temperature: event.target.value })} />
                  </label>
                </div>
                <label>城市或短句（选填）
                  <input value={weather.note} maxLength={30} placeholder="例如 上海 或 窗外微雨"
                    onChange={(event) => setWeather({ ...weather, note: event.target.value })} />
                </label>
              </>}
              {draftSkyEnabled && <label className="check"><input type="checkbox" checked={weather.linkSky} onChange={(event) =>
                setWeather({ ...weather, linkSky: event.target.checked })} />柔和联动横幅天光氛围（含微雨 / 微雪 / 雾霭细节）</label>}
            </fieldset>
          </div>
        </div>}
      </>}
      {target !== 'welcome' && <fieldset className="resource-form">
        <legend>打卡习惯</legend>
        {habits.map((habit, index) => <div className="habit-form-row" key={habit.id}>
          <label>习惯 {index + 1}<input maxLength={25} required value={habit.title} onChange={(event) =>
            setHabits(habits.map((entry) => entry.id === habit.id ? { ...entry, title: event.target.value } : entry))} /></label>
          <label>每周目标<select value={habit.weeklyTarget ?? ''} onChange={(event) =>
            setHabits(habits.map((entry) => entry.id === habit.id
              ? { ...entry, weeklyTarget: event.target.value ? Number(event.target.value) : undefined } : entry))}>
            <option value="">不设目标</option>
            {[1, 2, 3, 4, 5, 6, 7].map((count) => <option key={count} value={count}>{count} 天</option>)}
          </select></label>
          <button type="button" onClick={() => {
            if (Object.values(home.checkIns).some((entry) => entry.includes(habit.id))
              && !window.confirm('保存后会同时移除这项习惯的历史记录。继续移除？')) return;
            setHabits(habits.filter((entry) => entry.id !== habit.id));
          }}>移除</button>
        </div>)}
        <button type="button" disabled={habits.length >= MAX_HABITS} onClick={() => setHabits([...habits, { id: crypto.randomUUID(), title: '' }])}>添加习惯</button>
      </fieldset>}
      {error && <p role="alert" className="error">{error}</p>}
      <button type="submit" className="primary" disabled={busy}>保存首页设置</button>
    </form>
  </Dialog>;
}
