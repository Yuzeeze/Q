import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';
import {
  ArrowRight, BookOpen, CalendarDays, CheckCircle2, ChevronDown, ChevronUp, Cloud, CloudDrizzle, CloudFog,
  CloudLightning, CloudMoon, CloudRain, CloudSnow, CloudSun, LayoutGrid, ListTodo,
  MoonStar, PencilLine, RefreshCw, Settings2, Sun, Sunrise, Sunset, Volume2, VolumeX, Wind,
} from 'lucide-react';
import { ambientAudio, ambientSoundIds } from '../../services/ambientAudio.ts';
import type { AmbientSoundId } from '../../services/ambientAudio.ts';
import { defaultHomeGrid, defaultWelcomeWeather, getHomeLayout, getHomePages, isHomeWidgetId, learningAge, localDay, MAX_HABITS, MAX_HOME_PAGE_CARDS, pluginHomeId, weatherConditions } from '../../../shared/home.ts';
import type { Home, HomeCardId, HomeCardInstance, HomeGridSettings, HomeInstanceId, HomePageConfig, WeatherCondition, WelcomeWeather } from '../../../shared/home.ts';
import { HomePageTabs } from './HomePageTabs.tsx';
import { useHomeHistory } from './useHomeHistory.ts';
import { builtinPlugins, pluginIntentAllowed, pluginMissingBuiltins, pluginSupportsSlot } from '../../../shared/plugins.ts';
import type { InstalledPlugin, PluginBannerChip, PluginIntent, PluginLibrary } from '../../../shared/plugins.ts';
import type { Course, Workspace } from '../../../shared/workspace.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { useSlidingPill } from '../../components/useSlidingPill.ts';
import { isPagesDemo, message } from '../../services/api.ts';
import { onCardSpotlightMove } from '../../services/useCardSpotlight.ts';
import { FocusCard } from './FocusCard.tsx';
import { HabitCard } from './HabitCard.tsx';
import { BannerPluginDialog, HomePluginCard } from '../plugins/HomePluginCard.tsx';
import { buildPluginContext } from '../plugins/contextBuilder.ts';
import { resolvePluginIcon } from '../plugins/pluginIcons.tsx';
import { cancelPluginJobs, isPluginCancelled, runPlugin } from '../plugins/runPlugin.ts';
import { HomeLayoutGrid } from './HomeLayoutEditor.tsx';
import type { HomeCardDefinition, HomeLayoutDraft } from './HomeLayoutEditor.tsx';
import type { HomeWidgetContext } from './HomeWidgetFrame.tsx';
import type { HomeWidgetConfigs } from '../../../shared/homeWidgets.ts';
import { extraHomeCards } from './homeWidgetRegistry.tsx';
import { applyWeatherToSky, formatMinuteClock, getWelcomeSky, localMinuteOfDay, resolveSkyBoundaries } from './welcomeSky.ts';
import type { SkyPhase, SkyTimeOptions, SolarSchedule } from './welcomeSky.ts';
import { fetchExtendedWeather, formatTemperature, useWelcomeWeather, weatherConditionMeta } from './welcomeWeather.ts';
import { WeatherSourceFields } from './WeatherSourceFields.tsx';
import { WeatherPopover } from './WeatherPopover.tsx';
import { WelcomeWallpaperFields } from './WelcomeWallpaperFields.tsx';
import { wallpaperImageUrl } from '../../services/fileApi.ts';
import './home.css';

const skyIcons: Record<SkyPhase, typeof Sunrise> = {
  dawn: Sunrise,
  morning: Sun,
  afternoon: Sun,
  dusk: Sunset,
  evening: CloudMoon,
  night: MoonStar,
};

const ambientSoundLabels: Record<AmbientSoundId, string> = {
  rain: '细雨',
  wind: '微风',
  fireplace: '炉火',
  pink: '粉红噪音',
  brown: '深沉棕噪',
  cafe: '咖啡馆',
};

const weatherIcons: Record<WeatherCondition, typeof Sun> = {
  clear: Sun,
  partly: CloudSun,
  cloudy: Cloud,
  fog: CloudFog,
  rain: CloudDrizzle,
  heavyRain: CloudRain,
  storm: CloudLightning,
  snow: CloudSnow,
  wind: Wind,
};

const rainDrops = [
  { left: 5, delay: -0.4, duration: 2.1, height: 34, width: 1.15, opacity: 0.56 },
  { left: 11, delay: -1.5, duration: 1.65, height: 46, width: 1.5, opacity: 0.78 },
  { left: 17, delay: -0.9, duration: 2.25, height: 28, width: 1.1, opacity: 0.48 },
  { left: 23, delay: -1.8, duration: 1.75, height: 42, width: 1.45, opacity: 0.72 },
  { left: 29, delay: -0.2, duration: 2.05, height: 32, width: 1.15, opacity: 0.54 },
  { left: 36, delay: -1.2, duration: 1.6, height: 48, width: 1.5, opacity: 0.8 },
  { left: 42, delay: -2.0, duration: 2.2, height: 30, width: 1.1, opacity: 0.5 },
  { left: 49, delay: -0.6, duration: 1.7, height: 44, width: 1.45, opacity: 0.74 },
  { left: 55, delay: -1.6, duration: 2.15, height: 34, width: 1.15, opacity: 0.56 },
  { left: 62, delay: -0.3, duration: 1.55, height: 50, width: 1.55, opacity: 0.82 },
  { left: 68, delay: -1.3, duration: 2.1, height: 30, width: 1.1, opacity: 0.52 },
  { left: 74, delay: -0.8, duration: 1.7, height: 44, width: 1.45, opacity: 0.76 },
  { left: 80, delay: -1.9, duration: 2.2, height: 32, width: 1.15, opacity: 0.54 },
  { left: 86, delay: -0.5, duration: 1.6, height: 46, width: 1.5, opacity: 0.78 },
  { left: 91, delay: -1.4, duration: 2.0, height: 36, width: 1.2, opacity: 0.6 },
  { left: 96, delay: -1.0, duration: 1.8, height: 40, width: 1.35, opacity: 0.68 },
  // Extra layer shown for heavyRain and storm
  { left: 8, delay: -0.7, duration: 1.25, height: 52, width: 1.6, opacity: 0.82 },
  { left: 20, delay: -1.1, duration: 1.15, height: 54, width: 1.55, opacity: 0.8 },
  { left: 33, delay: -0.35, duration: 1.3, height: 48, width: 1.5, opacity: 0.76 },
  { left: 45, delay: -0.95, duration: 1.1, height: 56, width: 1.65, opacity: 0.86 },
  { left: 58, delay: -0.15, duration: 1.25, height: 50, width: 1.55, opacity: 0.8 },
  { left: 71, delay: -0.8, duration: 1.15, height: 54, width: 1.6, opacity: 0.84 },
  { left: 83, delay: -0.5, duration: 1.2, height: 52, width: 1.55, opacity: 0.8 },
  { left: 94, delay: -1.05, duration: 1.3, height: 46, width: 1.45, opacity: 0.74 },
] as const;

const snowFlakes = [
  { left: 6, delay: -1.2, duration: 8.6, size: 5.2, drift: 16, opacity: 0.84 },
  { left: 13, delay: -4.8, duration: 9.8, size: 3.8, drift: -12, opacity: 0.68 },
  { left: 20, delay: -2.5, duration: 7.9, size: 6.0, drift: 18, opacity: 0.9 },
  { left: 27, delay: -6.1, duration: 10.4, size: 4.0, drift: -14, opacity: 0.7 },
  { left: 34, delay: -0.9, duration: 8.2, size: 5.4, drift: 14, opacity: 0.84 },
  { left: 41, delay: -3.7, duration: 9.4, size: 3.6, drift: -10, opacity: 0.64 },
  { left: 48, delay: -5.4, duration: 7.6, size: 6.4, drift: 20, opacity: 0.92 },
  { left: 55, delay: -1.8, duration: 10.2, size: 4.4, drift: -16, opacity: 0.76 },
  { left: 62, delay: -4.2, duration: 8.8, size: 5.5, drift: 14, opacity: 0.86 },
  { left: 69, delay: -2.9, duration: 9.1, size: 4.2, drift: -12, opacity: 0.72 },
  { left: 76, delay: -6.6, duration: 8.4, size: 5.8, drift: -15, opacity: 0.88 },
  { left: 82, delay: -0.5, duration: 9.6, size: 4.0, drift: 12, opacity: 0.7 },
  { left: 88, delay: -3.3, duration: 7.8, size: 6.2, drift: -18, opacity: 0.9 },
  { left: 94, delay: -7.1, duration: 10.6, size: 3.8, drift: 10, opacity: 0.68 },
  { left: 38, delay: -7.8, duration: 8.9, size: 4.8, drift: 14, opacity: 0.78 },
  { left: 66, delay: -1.4, duration: 9.3, size: 4.6, drift: -14, opacity: 0.76 },
] as const;

const starPoints = [
  { left: 46, top: 20, delay: -1.1, duration: 4.1, size: 3.2, glint: false },
  { left: 54, top: 34, delay: -0.6, duration: 3.8, size: 4.0, glint: true },
  { left: 61, top: 18, delay: -2.1, duration: 4.6, size: 2.8, glint: false },
  { left: 67, top: 44, delay: -3.2, duration: 4.3, size: 3.0, glint: false },
  { left: 72, top: 24, delay: -1.4, duration: 3.4, size: 4.4, glint: true },
  { left: 78, top: 38, delay: -3.0, duration: 5.0, size: 3.0, glint: false },
  { left: 83, top: 17, delay: -0.9, duration: 4.1, size: 3.6, glint: false },
  { left: 88, top: 32, delay: -2.5, duration: 4.4, size: 4.2, glint: true },
  { left: 93, top: 22, delay: -1.7, duration: 3.9, size: 2.8, glint: false },
  { left: 95, top: 48, delay: -0.3, duration: 4.8, size: 3.2, glint: false },
] as const;

function WeatherSkyEffects({ condition, phase }: { condition: WeatherCondition; phase: SkyPhase }) {
  const { atmosphere } = weatherConditionMeta[condition];
  if (atmosphere === 'rain' || atmosphere === 'storm') {
    const heavy = condition !== 'rain';
    const drops = heavy ? rainDrops : rainDrops.slice(0, 16);
    return <div className="welcome-weather-layer welcome-weather-rain" data-intensity={heavy ? 'heavy' : 'light'}>
      {atmosphere === 'storm' && <span className="welcome-weather-flash" />}
      {drops.map((drop, index) => <i key={index} style={{
        left: `${drop.left}%`,
        width: `${drop.width}px`,
        height: `${drop.height}px`,
        opacity: drop.opacity,
        animationDelay: `${drop.delay}s`,
        animationDuration: `${heavy ? (drop.duration * 0.78).toFixed(2) : drop.duration}s`,
      }} />)}
    </div>;
  }
  if (atmosphere === 'snow') {
    return <div className="welcome-weather-layer welcome-weather-snow">
      {snowFlakes.map((flake, index) => <i key={index} style={{
        left: `${flake.left}%`,
        width: `${flake.size}px`,
        height: `${flake.size}px`,
        opacity: flake.opacity,
        animationDelay: `${flake.delay}s`,
        animationDuration: `${flake.duration}s`,
        '--snow-drift': `${flake.drift}px`,
      } as CSSProperties} />)}
    </div>;
  }
  if (atmosphere === 'cloudy' || atmosphere === 'fog') {
    return <div className="welcome-weather-layer welcome-weather-mist" data-density={atmosphere}>
      <span className="welcome-mist-band welcome-mist-a" />
      <span className="welcome-mist-band welcome-mist-b" />
      <span className="welcome-mist-band welcome-mist-c" />
    </div>;
  }
  if (atmosphere === 'wind') {
    return <div className="welcome-weather-layer welcome-weather-wind">
      <i className="welcome-wind-a" />
      <i className="welcome-wind-b" />
      <i className="welcome-wind-c" />
      <i className="welcome-wind-d" />
    </div>;
  }
  if (condition === 'clear' && (phase === 'evening' || phase === 'night')) {
    return <div className="welcome-weather-layer welcome-weather-stars">
      {starPoints.map((star, index) => <i key={index} data-glint={star.glint ? 'true' : undefined} style={{
        left: `${star.left}%`,
        top: `${star.top}%`,
        width: `${star.size}px`,
        height: `${star.size}px`,
        animationDelay: `${star.delay}s`,
        animationDuration: `${star.duration}s`,
      }} />)}
    </div>;
  }
  return null;
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function greeting(now: Date, solar?: SolarSchedule) {
  const minute = now.getHours() * 60 + now.getMinutes();
  if (solar) {
    const b = resolveSkyBoundaries(solar);
    if (minute < b.dawnStart || minute >= b.nightStart) return '夜深了';
    if (minute < 12 * 60) return '早上好';
    if (minute < b.eveningStart) return '下午好';
    return '晚上好';
  }
  const hour = now.getHours();
  if (hour < 5 || hour >= 22) return '夜深了';
  if (hour < 12) return '早上好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

type SettingsTarget = 'all' | 'welcome' | 'habits';

export type BannerPluginChanges = {
  builtinToggles: Partial<Record<'sky' | 'weather' | 'ambient', boolean>>;
  packageUpdates: { id: string; enabled: boolean; showOnBanner: boolean }[];
  bannerOrder: string[];
};

function HomeForm({ home, target, plugins, bannerChips, managePlugins, inspectPlugin, close, submit, roots }: {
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

export function HomePage({ workspace, home, courses, current, disabled, select, save, saveSettings, updateHome, changePages, plugins, savePlugin, onPluginIntent, onToast, managePlugins, draft, layoutChanged, setDraft, saveLayout, roots, updateRoots, openFile, saveCourse }: {
  workspace: Workspace; home: Home; courses: Course[]; current?: Course; disabled: boolean;
  select: (id: string) => void; save: (data: Home) => Promise<boolean>;
  saveSettings?: (data: Home, pluginChanges?: BannerPluginChanges) => Promise<boolean>;
  plugins: PluginLibrary; savePlugin: (plugin: InstalledPlugin) => Promise<boolean>;
  onPluginIntent: (intent: PluginIntent) => void; onToast: (text: string) => void;
  managePlugins: () => void;
  draft?: HomeLayoutDraft;
  layoutChanged: boolean; setDraft: (next?: HomeLayoutDraft) => void;
  saveLayout: (pageId: string, cards: HomeCardInstance[], original: HomeCardInstance[], seeds: HomeLayoutDraft['seeds']) => Promise<boolean>;
  updateHome: (update: (latest: Home) => Home) => Promise<boolean>;
  changePages: (update: (pages: HomePageConfig[], active: string) => { pages: HomePageConfig[]; active: string }, navigation?: boolean) => Promise<boolean>;
  roots: HomeWidgetContext['roots']; updateRoots: HomeWidgetContext['updateRoots'];
  openFile: HomeWidgetContext['openFile']; saveCourse: HomeWidgetContext['saveCourse'];
}) {
  const [now, setNow] = useState(() => new Date());
  const [settings, setSettings] = useState<SettingsTarget>();
  const [weatherOpen, setWeatherOpen] = useState(false);
  const [activeBannerPlugin, setActiveBannerPlugin] = useState<{ id: string; tab: 'panel' | 'settings' }>();
  const [layoutError, setLayoutError] = useState('');
  const history = useHomeHistory<HomeCardInstance[]>(draft?.cards ?? []);
  const [bannerChips, setBannerChips] = useState<Record<string, PluginBannerChip | null>>({});
  const [bannerBusy, setBannerBusy] = useState<Record<string, boolean>>({});
  const mountedRef = useRef(true);
  const prevBannerKeysRef = useRef<Map<string, string>>(new Map());
  const bannerRunsRef = useRef<Map<string, symbol>>(new Map());
  const bannerQueuesRef = useRef<Map<string, Promise<void>>>(new Map());
  const latestHomeRef = useRef({ workspace, currentId: current?.id, weatherSummary: undefined as string | undefined, skyOptions: undefined as SkyTimeOptions | undefined, disabled, savePlugin, onToast, onPluginIntent });
  latestHomeRef.current = { workspace, currentId: current?.id, weatherSummary: undefined as string | undefined, skyOptions: undefined as SkyTimeOptions | undefined, disabled, savePlugin, onToast, onPluginIntent };
  const welcomePluginEnabled = !plugins.disabledBuiltins.includes('welcome');
  const skyPluginEnabled = !plugins.disabledBuiltins.includes('sky');
  const weatherPluginEnabled = !plugins.disabledBuiltins.includes('weather');
  const ambientPluginEnabled = !plugins.disabledBuiltins.includes('ambient');
  useEffect(() => {
    mountedRef.current = true;
    const keys = prevBannerKeysRef.current;
    return () => {
      mountedRef.current = false;
      for (const id of keys.keys()) cancelPluginJobs(`banner:${id}`);
      keys.clear();
    };
  }, []);
  useEffect(() => {
    const update = () => setNow(new Date());
    const interval = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  const upcoming = courses.flatMap((course) => course.tasks.filter((task) => task.status !== 'done').map((task) => ({ course, task })))
    .sort((a, b) => (a.task.dueAt || '9999-12-31').localeCompare(b.task.dueAt || '9999-12-31'));
  const pages = getHomePages(home, plugins);
  const page = pages.find(({ id }) => id === home.activePageId) ?? pages[0];
  const savedCards = page.cards;
  const cards = draft
    ? draft.cards
    : savedCards;

  const widgetContext: HomeWidgetContext = {
    roots, updateRoots, openFile, saveCourse, courses, disabled, now, selectCourse: select,
    getConfig: (kind) => home.widgets?.[kind],
    globalConfigs: home.widgets ?? {},
    rssPolicy: home.rssPolicy,
    saveRssPolicy: (rssPolicy) => updateHome((latest) => ({ ...latest, rssPolicy })),
    shortcutsDisplay: savedCards.find(({ id }) => id === 'shortcuts')?.shortcutsDisplay,
    saveShortcuts: (items, display) => updateHome((latest) => {
      const widgets = { ...latest.widgets, shortcuts: items };
      if (!display && !latest.pages) return { ...latest, widgets };
      const pages = getHomePages(latest, plugins).map((entry) => entry.id === page.id ? {
        ...entry, cards: entry.cards.map((card) => card.id === 'shortcuts' ? { ...card, shortcutsDisplay: display } : card),
      } : entry);
      return { ...latest, widgets, pages };
    }),
    save: (id, config) => updateHome((latest) => ({ ...latest, widgets: { ...latest.widgets, [id]: config } })),
  };
  const updateInstance = (id: HomeInstanceId, update: (card: HomeCardInstance) => HomeCardInstance) =>
    updateHome((latest) => ({
      ...latest,
      pages: latest.pages?.map((entry) => entry.id === page.id ? {
        ...entry, cards: entry.cards.map((card) => card.id === id ? update(card) : card),
      } : entry),
    }));
  const todayKey = localDay(now);
  const age = home.welcome?.showLearningAge ? learningAge(workspace, todayKey) : undefined;
  const wallpaper = home.welcome?.wallpaper;
  const wallpaperUrl = wallpaper?.kind === 'local' ? wallpaperImageUrl(wallpaper.location) : undefined;
  const weatherConfig = weatherPluginEnabled ? home.welcome?.weather : undefined;
  const liveWeather = useWelcomeWeather(weatherConfig);
  const activeCondition: WeatherCondition | undefined = weatherConfig?.enabled
    ? (weatherConfig.mode === 'manual' ? weatherConfig.condition : liveWeather.data?.condition)
    : undefined;
  const linkedCondition = skyPluginEnabled && weatherConfig?.enabled && weatherConfig.linkSky ? activeCondition : undefined;
  const ambientState = useSyncExternalStore(ambientAudio.subscribe, ambientAudio.getState);
  const [ambientOpen, setAmbientOpen] = useState(false);
  useEffect(() => {
    if (!ambientPluginEnabled && ambientOpen) setAmbientOpen(false);
  }, [ambientPluginEnabled, ambientOpen]);
  const suggestedAmbient = ambientAudio.suggestedSoundForWeather(activeCondition);
  const liveSolar: SolarSchedule | undefined = liveWeather.data?.sunriseMinute !== undefined && liveWeather.data?.sunsetMinute !== undefined
    ? { sunriseMinute: liveWeather.data.sunriseMinute, sunsetMinute: liveWeather.data.sunsetMinute }
    : undefined;
  const skyOptions: SkyTimeOptions | undefined = liveWeather.data && (liveSolar || liveWeather.data.utcOffsetSeconds !== undefined)
    ? { solar: liveSolar, utcOffsetSeconds: liveWeather.data.utcOffsetSeconds }
    : undefined;
  const deviceOffsetSeconds = -now.getTimezoneOffset() * 60;
  const sameTimezone = liveWeather.data?.utcOffsetSeconds === undefined
    || Math.abs(liveWeather.data.utcOffsetSeconds - deviceOffsetSeconds) < 60;
  const liveSky = getWelcomeSky(now, skyOptions);
  const sky = skyPluginEnabled ? applyWeatherToSky(liveSky, linkedCondition) : liveSky;
  const skyTooltip = (() => {
    const live = liveWeather.data;
    const sunNote = live?.sunrise && live?.sunset ? `（今日日出 ${live.sunrise} · 日落 ${live.sunset}）` : '';
    if (live && !sameTimezone) {
      return `${live.city}当地 ${formatMinuteClock(localMinuteOfDay(now, live.utcOffsetSeconds))} · ${sky.label} · ${sky.poem}${sunNote}`;
    }
    if (live && sunNote) return `${live.city}当地 · ${sky.label} · ${sky.poem}${sunNote}`;
    return `当地时间 · ${sky.label} · ${sky.poem}`;
  })();
  const SkyIcon = skyIcons[sky.phase];
  const dayPercent = Math.round(sky.dayProgress * 100);
  const formattedTime = timeFormat.format(now);
  const [clockHour = formattedTime, clockMinute = ''] = formattedTime.split(':');
  const clockSecond = home.welcome?.showSeconds ? String(now.getSeconds()).padStart(2, '0') : '';
  const goal = home.welcome?.showGoal && home.widgets?.countdown?.date ? home.widgets.countdown : undefined;
  const goalDays = goal ? Math.round((Date.parse(goal.date) - Date.parse(todayKey)) / 86_400_000) : 0;
  const welcomeSkyStyle = skyPluginEnabled ? ({
    '--sky-a': sky.colorA,
    '--sky-b': sky.colorB,
    '--sky-c': sky.colorC,
    '--day-progress': `${(sky.dayProgress * 100).toFixed(2)}%`,
  } as CSSProperties) : ({ '--day-progress': `${(sky.dayProgress * 100).toFixed(2)}%` } as CSSProperties);

  const weatherSummary = weatherConfig?.enabled
    ? (weatherConfig.mode === 'manual'
      ? [weatherConfig.note, weatherConditionMeta[weatherConfig.condition].label, formatTemperature(weatherConfig.temperature, weatherConfig.unit)].filter(Boolean).join(' ')
      : liveWeather.data ? `${liveWeather.data.city} ${liveWeather.data.label} ${liveWeather.data.temperature}°${liveWeather.data.unit === 'f' ? 'F' : 'C'}` : undefined)
    : undefined;

  latestHomeRef.current.weatherSummary = weatherSummary;
  latestHomeRef.current.skyOptions = skyOptions;

  const bannerPlugins = welcomePluginEnabled
    ? plugins.packages.filter((pkg) => pkg.enabled
      && pluginSupportsSlot(pkg.manifest, 'banner')
      && (pkg.showOnBanner ?? true)
      && pluginMissingBuiltins(pkg.manifest, plugins.disabledBuiltins).length === 0)
    : [];
  const bannerEntries = bannerPlugins.map((pkg) => {
    const ctx = buildPluginContext(workspace, pkg.manifest.permissions, { now, currentCourseId: current?.id, weatherSummary, skyOptions });
    const key = JSON.stringify({
      id: pkg.manifest.id,
      v: pkg.manifest.version,
      code: pkg.manifest.code,
      perms: pkg.manifest.permissions ?? [],
      home: pkg.home,
      ctx,
    });
    return { pkg, ctx, key };
  });
  const bannerSignature = bannerEntries.map((entry) => entry.key).join('\n');
  useEffect(() => {
    if (isPagesDemo) return;
    const activeIds = new Set(bannerEntries.map((entry) => entry.pkg.manifest.id));
    const prevKeys = prevBannerKeysRef.current;
    for (const staleId of [...prevKeys.keys()]) {
      if (!activeIds.has(staleId)) {
        prevKeys.delete(staleId);
        bannerRunsRef.current.delete(staleId);
        cancelPluginJobs(`banner:${staleId}`);
      }
    }
    setBannerChips((prev) => {
      const next: Record<string, PluginBannerChip | null> = {};
      for (const [k, v] of Object.entries(prev)) if (activeIds.has(k)) next[k] = v;
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
    for (const { pkg, ctx, key } of bannerEntries) {
      const id = pkg.manifest.id;
      if (prevKeys.get(id) === key) continue;
      prevKeys.set(id, key);
      const run = Symbol();
      bannerRunsRef.current.set(id, run);
      void runPlugin(pkg.manifest.code, pkg.home, null, {
        context: ctx,
        priority: 'background',
        coalesceKey: `banner:${id}`,
      }).then(
        (res) => {
          if (!mountedRef.current || bannerRunsRef.current.get(id) !== run) return;
          setBannerChips((prev) => ({ ...prev, [id]: res.bannerChip ?? null }));
        },
        (failure) => {
          if (!mountedRef.current || bannerRunsRef.current.get(id) !== run || isPluginCancelled(failure)) return;
          setBannerChips((prev) => ({ ...prev, [id]: null }));
        },
      ).finally(() => {
        if (bannerRunsRef.current.get(id) === run) bannerRunsRef.current.delete(id);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bannerSignature]);

  function triggerBannerClick(pluginId: string) {
    const previous = bannerQueuesRef.current.get(pluginId) ?? Promise.resolve();
    const run = previous.then(async () => {
      const snap = latestHomeRef.current;
      if (!mountedRef.current || snap.disabled) return;
      const pkg = snap.workspace.plugins.packages.find((entry) => entry.manifest.id === pluginId);
      if (!pkg || !pkg.enabled || !pluginSupportsSlot(pkg.manifest, 'banner') || !(pkg.showOnBanner ?? true)) return;
      if (snap.workspace.plugins.disabledBuiltins.includes('welcome')) return;
      if (pluginMissingBuiltins(pkg.manifest, snap.workspace.plugins.disabledBuiltins).length > 0) return;

      const beforeSlot = JSON.stringify(pkg.home);
      const beforeState = JSON.stringify(pkg.home.state);
      const beforeCode = pkg.manifest.code;
      setBannerBusy((prev) => ({ ...prev, [pluginId]: true }));
      try {
        const ctx = buildPluginContext(snap.workspace, pkg.manifest.permissions, {
          currentCourseId: snap.currentId,
          weatherSummary: snap.weatherSummary,
          skyOptions: snap.skyOptions,
        });
        const res = await runPlugin(beforeCode, pkg.home, 'banner-click', {
          context: ctx,
          priority: 'interactive',
        });
        const after = latestHomeRef.current;
        if (!mountedRef.current || after.disabled) return;
        const fresh = after.workspace.plugins.packages.find((entry) => entry.manifest.id === pluginId);
        if (!fresh || !fresh.enabled || fresh.manifest.code !== beforeCode) return;
        if (pluginMissingBuiltins(fresh.manifest, after.workspace.plugins.disabledBuiltins).length > 0) return;

        if (res.state && JSON.stringify(res.state) !== beforeState) {
          if (JSON.stringify(fresh.home) !== beforeSlot) {
            after.onToast('插件状态已发生并发变更，请重试。');
            return;
          }
          const saved = await after.savePlugin({ ...fresh, home: { ...fresh.home, state: res.state } });
          if (!mountedRef.current) return;
          if (!saved) {
            after.onToast('插件状态保存失败。');
            return;
          }
        }
        const post = latestHomeRef.current;
        if (!mountedRef.current) return;
        const postPkg = post.workspace.plugins.packages.find((entry) => entry.manifest.id === pluginId);
        if (!postPkg || !postPkg.enabled || postPkg.manifest.code !== beforeCode) return;
        setBannerChips((prev) => ({ ...prev, [pluginId]: res.bannerChip ?? null }));
        if (res.toast) post.onToast(res.toast);
        if (res.intent && pluginIntentAllowed(res.intent, postPkg.manifest.permissions)) {
          post.onPluginIntent(res.intent);
        }
      } catch (failure) {
        if (mountedRef.current && !isPluginCancelled(failure)) {
          latestHomeRef.current.onToast(message(failure));
        }
      } finally {
        if (mountedRef.current) {
          setBannerBusy((prev) => {
            if (!prev[pluginId]) return prev;
            const next = { ...prev };
            delete next[pluginId];
            return next;
          });
        }
      }
    });
    const settled = run.then(() => undefined, () => undefined);
    bannerQueuesRef.current.set(pluginId, settled);
    void settled.finally(() => {
      if (bannerQueuesRef.current.get(pluginId) === settled) bannerQueuesRef.current.delete(pluginId);
    });
  }

  const weatherBadge = (() => {
    if (!weatherConfig?.enabled) return null;
    if (weatherConfig.mode === 'manual') {
      const Icon = weatherIcons[weatherConfig.condition];
      const label = weatherConditionMeta[weatherConfig.condition].label;
      const temp = formatTemperature(weatherConfig.temperature, weatherConfig.unit);
      const parts = [weatherConfig.note, temp ? `${label} ${temp}` : label].filter(Boolean);
      return {
        icon: <Icon className="welcome-weather-icon" aria-hidden="true" />,
        text: parts.join(' · '),
        title: `手动天气：${parts.join(' · ')}（点击编辑）`,
        status: 'ready' as const,
        onClick: () => setSettings('welcome'),
      };
    }
    if (!weatherConfig.city.trim()) {
      return {
        icon: <CloudSun className="welcome-weather-icon" aria-hidden="true" />,
        text: '未设城市',
        title: '点击在欢迎横幅设置中填写城市',
        status: 'empty' as const,
        onClick: () => setSettings('welcome'),
      };
    }
    if (liveWeather.data) {
      const live = liveWeather.data;
      const Icon = live.condition === 'clear' && !live.isDay ? MoonStar
        : live.condition === 'partly' && !live.isDay ? CloudMoon
        : weatherIcons[live.condition];
      const unitLabel = live.unit === 'f' ? '°F' : '°C';
      const updated = timeFormat.format(new Date(live.fetchedAt));
      const feels = live.feelsLike !== undefined ? `（体感 ${live.feelsLike}${unitLabel}）` : '';
      const staleNote = liveWeather.error ? ` · 上次刷新失败：${liveWeather.error}` : '';
      return {
        icon: liveWeather.loading
          ? <RefreshCw className="welcome-weather-icon spinning" aria-hidden="true" />
          : <Icon className="welcome-weather-icon" aria-hidden="true" />,
        text: `${live.city} · ${live.label} ${live.temperature}${unitLabel}`,
        title: `${live.city} · ${live.label} ${live.temperature}${unitLabel}${feels} · 更新于 ${updated}${staleNote}（查看预报）`,
        status: 'ready' as const,
        onClick: () => setWeatherOpen(true),
      };
    }
    if (liveWeather.loading) {
      return {
        icon: <RefreshCw className="welcome-weather-icon spinning" aria-hidden="true" />,
        text: '获取天气…',
        title: `正在获取「${weatherConfig.city}」的实时天气`,
        status: 'loading' as const,
        onClick: () => setWeatherOpen(true),
      };
    }
    return {
      icon: <Cloud className="welcome-weather-icon" aria-hidden="true" />,
      text: '天气暂不可用',
      title: `${liveWeather.error || '暂时无法获取天气'}（查看详情）`,
      status: 'error' as const,
      onClick: () => setWeatherOpen(true),
    };
  })();

  const definitions = new Map<HomeCardId, HomeCardDefinition>([
    ['welcome', { title: '欢迎横幅', render: () => <section className="home-card home-welcome"
      data-sky={skyPluginEnabled ? sky.phase : 'static'}
      data-weather={linkedCondition} style={welcomeSkyStyle} aria-labelledby="home-welcome-title" onPointerMove={onCardSpotlightMove}>
      {(skyPluginEnabled || wallpaper) && <div className="welcome-sky" aria-hidden="true">
        {skyPluginEnabled && <>
          <span className="welcome-sky-orb welcome-sky-orb-a" />
          <span className="welcome-sky-orb welcome-sky-orb-b" />
          <span className="welcome-sky-orb welcome-sky-orb-c" />
        </>}
        {wallpaper && <div className="welcome-wallpaper" data-preset={wallpaper.kind === 'preset' ? wallpaper.preset : undefined}
          style={{ '--wallpaper-opacity': (home.welcome?.wallpaperOpacity ?? 40) / 100,
            '--wallpaper-tint': (home.welcome?.wallpaperTint ?? 25) + '%' } as CSSProperties}>
          {wallpaperUrl && <img key={wallpaperUrl} src={wallpaperUrl} alt="" onError={(event) => { event.currentTarget.hidden = true; }} />}
        </div>}
        {skyPluginEnabled && linkedCondition && <WeatherSkyEffects condition={linkedCondition} phase={sky.phase} />}
      </div>}
      <header className="home-card-header">
        <div className="home-card-heading">
          <span className="home-card-icon welcome-sky-icon"><SkyIcon aria-hidden="true" /></span>
          <h2 id="home-welcome-title">欢迎横幅</h2>
        </div>
        <div className="row welcome-header-tools">
          {bannerPlugins.map((pkg) => {
            const chip = bannerChips[pkg.manifest.id];
            if (!chip) return null;
            const ChipIcon = resolvePluginIcon(pkg.manifest.icon);
            return <button key={pkg.manifest.id} type="button" className="quiet-button welcome-sky-pill welcome-plugin-chip"
              aria-haspopup="dialog"
              disabled={disabled || !!bannerBusy[pkg.manifest.id]} data-busy={bannerBusy[pkg.manifest.id] ? 'true' : undefined}
              title={`${chip.title ?? pkg.manifest.name}（点击打开面板与参数设置；Shift+点击快捷触发）`}
              onClick={(event) => {
                if (event.shiftKey) triggerBannerClick(pkg.manifest.id);
                else setActiveBannerPlugin({ id: pkg.manifest.id, tab: 'panel' });
              }}>
              <ChipIcon className="welcome-weather-icon" aria-hidden="true" />
              <span>{chip.text}</span>
            </button>;
          })}
          {weatherBadge && <button type="button" className="quiet-button welcome-sky-pill welcome-weather-pill"
            aria-haspopup="dialog" data-status={weatherBadge.status} disabled={disabled} title={weatherBadge.title} onClick={weatherBadge.onClick}>
            {weatherBadge.icon}
            <span>{weatherBadge.text}</span>
          </button>}
          {ambientPluginEnabled && ambientState.supported && <button type="button" className="quiet-button welcome-sky-pill welcome-ambient-pill"
            aria-haspopup="dialog"
            data-active={ambientState.active ? 'true' : undefined}
            title={ambientState.active ? `正在播放：${ambientSoundLabels[ambientState.active]}（点击调节或关闭）`
              : suggestedAmbient ? `当前天气适合搭配「${ambientSoundLabels[suggestedAmbient]}」白噪音` : '开启专注环境音'}
            onClick={() => setAmbientOpen(true)}>
            {ambientState.active
              ? <Volume2 className="welcome-weather-icon" aria-hidden="true" />
              : <VolumeX className="welcome-weather-icon" aria-hidden="true" />}
            <span>{ambientState.active ? `${ambientSoundLabels[ambientState.active]}` : suggestedAmbient ? `听${ambientSoundLabels[suggestedAmbient]}` : '环境音'}</span>
          </button>}
          {skyPluginEnabled && <span className="welcome-sky-pill welcome-sky-status" title={skyTooltip}>
            <span className="welcome-sky-dot" aria-hidden="true" />
            <span>{sky.label}</span>
          </span>}
          <button type="button" className="quiet-button home-icon-button" aria-label="欢迎横幅设置" title="欢迎横幅设置"
            disabled={disabled} onClick={() => setSettings('welcome')}><Settings2 className="tool-icon" aria-hidden="true" /></button>
        </div>
      </header>
      <div className="home-welcome-body">
        <div className="welcome-intro">
          <h3>{greeting(now, sameTimezone ? liveSolar : undefined)}{home.name && <>，<span>{home.name}</span></>}</h3>
          {(home.welcome?.courseCount ?? true) && <p><BookOpen className="tool-icon" aria-hidden="true" />{courses.length} 门课程{skyPluginEnabled && <span className="welcome-poem" aria-hidden="true">· {sky.poem}</span>}</p>}
          {goal && <p className="welcome-goal"><CalendarDays className="tool-icon" aria-hidden="true" />
            {goal.title} · {goalDays === 0 ? '就是今天' : goalDays > 0 ? `还有 ${goalDays} 天` : `已过去 ${-goalDays} 天`}</p>}
          {age !== undefined && <p className="welcome-learning-age"><BookOpen className="tool-icon" aria-hidden="true" />学习第 {age} 天</p>}
          {current && <button type="button" className="welcome-continue" disabled={disabled} onClick={() => select(current.id)}>
            继续学习 <span className="welcome-course">{current.name}</span><ArrowRight className="tool-icon" aria-hidden="true" />
          </button>}
        </div>
        {(home.welcome?.clock ?? true) && <time className="welcome-clock" dateTime={todayKey + 'T' + formattedTime + (clockSecond ? ':' + clockSecond : '')}>
          <strong>{clockMinute ? <>{clockHour}<span className="clock-colon">:</span>{clockMinute}</> : formattedTime}
            {clockSecond && <small className="welcome-clock-seconds">:{clockSecond}</small>}</strong>
          <span><CalendarDays className="tool-icon" aria-hidden="true" />{dateFormat.format(now)}</span>
        </time>}
      </div>
      {skyPluginEnabled && <div className="welcome-day-track" aria-hidden="true" title={`今日已过 ${dayPercent}% · ${sky.label}（${sky.poem}）`}>
        <span className="welcome-day-fill" />
        <span className="welcome-day-marker" />
      </div>}
    </section> }],
    ['habits', { title: '习惯打卡', render: () =>
      <HabitCard home={home} now={now} disabled={disabled} save={save} edit={() => setSettings('habits')} /> }],
    ['focus', { title: '番茄钟', render: () => <FocusCard home={home} courses={courses} now={now} disabled={disabled} save={save} /> }],
    ['tasks', { title: '学习待办', render: () => <section className="home-card home-tasks" aria-labelledby="home-tasks-title" onPointerMove={onCardSpotlightMove}>
      <header className="home-card-header">
        <div className="home-card-heading">
          <span className="home-card-icon"><ListTodo aria-hidden="true" /></span>
          <h2 id="home-tasks-title">学习待办</h2>
        </div>
        <span className="home-card-meta">{upcoming.length} 项未完成</span>
      </header>
      {upcoming.length ? <ul className="plain-list home-task-list">{upcoming.slice(0, 5).map(({ course, task }) => {
        const urgency = task.dueAt ? (task.dueAt < todayKey ? 'overdue' : task.dueAt === todayKey ? 'today' : undefined) : undefined;
        return <li key={course.id + ':' + task.id}><button type="button" className="quiet-button" disabled={disabled} onClick={() => select(course.id)}>
          <span className="home-task-title">{urgency && <i className="home-task-dot" data-urgency={urgency} aria-hidden="true" />}{task.title}</span>
          <small>{course.name}{task.dueAt ? ' · ' + task.dueAt : ''}</small>
          <ArrowRight className="tool-icon" aria-hidden="true" />
        </button></li>;
      })}</ul> : <p className="muted home-task-empty"><CheckCircle2 className="tool-icon" aria-hidden="true" />暂无待办。</p>}
    </section> }],
    ...extraHomeCards(widgetContext),
  ]);
  if (plugins.disabledBuiltins.includes('quickLinks')) definitions.delete('shortcuts');
  if (plugins.disabledBuiltins.includes('tasks')) definitions.delete('kanban');
  for (const id of ['welcome', 'habits', 'focus', 'tasks', 'stopwatch'] as const) {
    if (plugins.disabledBuiltins.includes(id)) definitions.delete(id);
  }
  for (const plugin of plugins.packages) {
    if (plugin.enabled && pluginSupportsSlot(plugin.manifest, 'home')) {
      const missing = pluginMissingBuiltins(plugin.manifest, plugins.disabledBuiltins);
      const Icon = resolvePluginIcon(plugin.manifest.icon);
      const ctx = missing.length === 0
        ? buildPluginContext(workspace, plugin.manifest.permissions, { now, currentCourseId: current?.id, weatherSummary, skyOptions })
        : undefined;
      const canBanner = missing.length === 0 && welcomePluginEnabled
        && pluginSupportsSlot(plugin.manifest, 'banner') && (plugin.showOnBanner ?? true);
      definitions.set(pluginHomeId(plugin.manifest.id), {
        title: plugin.manifest.name,
        description: plugin.manifest.description,
        group: '插件',
        render: (instance?: HomeCardInstance) => missing.length > 0
          ? <section className="home-card" onPointerMove={onCardSpotlightMove}>
              <header className="home-card-header">
                <div className="home-card-heading">
                  <span className="home-card-icon"><Icon aria-hidden="true" /></span>
                  <h2>{plugin.manifest.name}</h2>
                </div>
                <span className="home-card-meta">已休眠</span>
              </header>
              <div className="home-plugin-body">
                <p className="muted">依赖的内置插件「{missing.map((id) => builtinPlugins[id]).join('、')}」已停用，当前已自动休眠。</p>
              </div>
            </section>
          : <HomePluginCard plugin={instance ? { ...plugin, home: instance.pluginSlot ?? { settings: {}, state: {} } } : plugin}
              disabled={disabled || (!!draft && !!instance && !savedCards.some(({ id }) => id === instance.id))} context={ctx}
              save={instance ? (next) => updateInstance(instance.id, (card) => ({ ...card, pluginSlot: next.home })) : savePlugin}
              onIntent={onPluginIntent} onToast={onToast}
              onBannerChip={canBanner && !instance
                ? (chip) => setBannerChips((prev) => ({ ...prev, [plugin.manifest.id]: chip }))
                : undefined} />,
      });
    }
  }

  const instanceDefinitions = new Map<HomeInstanceId, HomeCardDefinition>(definitions);
  for (const card of cards) {
    if (card.id === card.kind) continue;
    const source = definitions.get(card.kind);
    if (!source) continue;
    const saved = savedCards.find(({ id }) => id === card.id);
    const data = saved ?? draft?.seeds[card.id] ?? card;
    if (isHomeWidgetId(card.kind)) {
      const id = card.kind;
      const configs: HomeWidgetConfigs = { [id]: data.config };
      const instance = extraHomeCards({
        ...widgetContext,
        disabled: disabled || !saved,
        getConfig: (kind) => configs[kind],
        shortcutsDisplay: (saved ?? card).shortcutsDisplay,
        saveShortcuts: (items, display) => updateInstance(card.id, (latest) => ({ ...latest, config: items, shortcutsDisplay: display })),
        save: (_, config) => updateInstance(card.id, (latest) => ({ ...latest, config })),
      }).find(([kind]) => kind === id)?.[1];
      if (instance) instanceDefinitions.set(card.id, { ...instance, title: card.title ?? instance.title });
    } else {
      instanceDefinitions.set(card.id, { ...source, title: card.title ?? source.title,
        render: () => source.render({ ...card, pluginSlot: data.pluginSlot }) });
    }
  }

  function changeLayout(next: HomeCardInstance[], record = true) {
    if (!draft) return;
    if (record) history.push(next);
    setLayoutError('');
    setDraft({ ...draft, cards: next });
  }

  useLayoutEffect(() => {
    if (draft && history.present !== draft.cards) setDraft({ ...draft, cards: history.present });
  // The history cursor only changes for committed edits, undo and redo.
  }, [history.present]);

  useEffect(() => {
    if (!draft || disabled) return;
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)
        || event.key.toLowerCase() !== 'z' || document.querySelector('[role="dialog"]')
        || (event.target instanceof HTMLElement && (event.target.isContentEditable || !!event.target.closest('input, textarea, select')))) return;
      event.preventDefault();
      if (event.shiftKey) history.redo();
      else history.undo();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [draft, disabled, history]);

  function duplicateCard(card: HomeCardInstance) {
    if (!draft || cards.length >= MAX_HOME_PAGE_CARDS) return;
    const id = `card_${crypto.randomUUID()}` as const;
    const saved = savedCards.find((entry) => entry.id === card.id) ?? draft.seeds[card.id];
    const source = card.id === card.kind
      ? (isHomeWidgetId(card.kind) ? { config: home.widgets?.[card.kind] } : {
        pluginSlot: plugins.packages.find(({ manifest }) => pluginHomeId(manifest.id) === card.kind)?.home,
      }) : { config: saved?.config, pluginSlot: saved?.pluginSlot };
    const index = cards.indexOf(card) + 1;
    const next = [...cards.slice(0, index), { ...card, id }, ...cards.slice(index)];
    history.push(next);
    setDraft({ ...draft, cards: next,
      seeds: { ...draft.seeds, [id]: source } });
  }

  const grid = home.grid ?? defaultHomeGrid;
  function changeGrid<K extends keyof HomeGridSettings>(key: K, value: HomeGridSettings[K]) {
    void updateHome((latest) => ({ ...latest, grid: { ...(latest.grid ?? defaultHomeGrid), [key]: value } }));
  }

  return <div className="home-dashboard" data-density={grid.density} data-width={grid.width}>
    <header className="home-masthead">
      <h1>首页</h1>
      <div className="home-tools">
        {draft ? <>
          <select aria-label="首页布局密度" value={grid.density} disabled={disabled}
            onChange={(event) => changeGrid('density', event.target.value as HomeGridSettings['density'])}>
            <option value="compact">紧凑</option><option value="comfortable">舒适</option><option value="spacious">宽松</option>
          </select>
          <select aria-label="首页布局宽度" value={grid.width} disabled={disabled}
            onChange={(event) => changeGrid('width', event.target.value as HomeGridSettings['width'])}>
            <option value="standard">标准宽度</option><option value="wide">加宽</option><option value="full">占满宽度</option>
          </select>
          <button type="button" className="quiet-button" disabled={disabled || !history.canUndo} onClick={history.undo}>撤销布局</button>
          <button type="button" className="quiet-button" disabled={disabled || !history.canRedo} onClick={history.redo}>重做布局</button>
          <button type="button" className="quiet-button" disabled={disabled}
            onClick={() => changeLayout(getHomeLayout(undefined, plugins).map((card) => ({ ...card, kind: card.id })))}>恢复默认布局</button>
          <button type="button" disabled={disabled} onClick={() => { setLayoutError(''); setDraft(undefined); }}>取消</button>
          <button type="button" className="primary" disabled={disabled} onClick={async () => {
            setLayoutError('');
            if (!layoutChanged || await saveLayout(draft.pageId, cards, draft.original, draft.seeds)) setDraft(undefined);
            else setLayoutError('首页布局未能保存。请检查上方的保存状态。');
          }}>保存首页布局</button>
        </> : <>
          {current && (!definitions.has('welcome') || cards.find(({ id }) => id === 'welcome')?.hidden) &&
            <button type="button" className="quiet-button" disabled={disabled} onClick={() => select(current.id)}>
              继续学习 · {current.name}<ArrowRight className="tool-icon" aria-hidden="true" />
            </button>}
          <button type="button" className="quiet-button" onClick={managePlugins}>
            <LayoutGrid className="tool-icon" aria-hidden="true" />管理组件
          </button>
          <button type="button" className="quiet-button" disabled={disabled} onClick={() => setSettings('all')}>
            <Settings2 className="tool-icon" aria-hidden="true" />首页设置
          </button>
          <button type="button" className="home-edit-button" disabled={disabled} onClick={() => {
            const geometry = savedCards.map(({ config: _config, pluginSlot: _slot, ...card }) => card);
            history.reset(geometry);
            setDraft({ pageId: page.id, original: geometry, cards: geometry, seeds: {} });
          }}><PencilLine className="tool-icon" aria-hidden="true" />编辑首页</button>
        </>}
      </div>
    </header>
    <HomePageTabs pages={pages} active={page.id} disabled={disabled || !!settings} change={changePages} />
    {layoutError && <p className="error" role="alert">{layoutError}</p>}
    <HomeLayoutGrid key={page.id} cards={cards} definitions={instanceDefinitions} change={draft ? changeLayout : undefined} busy={disabled}
      duplicate={draft && cards.length < MAX_HOME_PAGE_CARDS ? duplicateCard : undefined} />
    {settings && <HomeForm home={home} target={settings} plugins={plugins} bannerChips={bannerChips}
      managePlugins={managePlugins} inspectPlugin={(id, tab) => setActiveBannerPlugin({ id, tab })}
      roots={roots} submit={saveSettings ?? ((next) => save(next))}
      close={() => setSettings(undefined)} />}
    {activeBannerPlugin && (() => {
      const targetPkg = plugins.packages.find((entry) => entry.manifest.id === activeBannerPlugin.id);
      if (!targetPkg) return null;
      const missing = pluginMissingBuiltins(targetPkg.manifest, plugins.disabledBuiltins);
      const canRun = targetPkg.enabled && missing.length === 0;
      const ctx = canRun
        ? buildPluginContext(workspace, targetPkg.manifest.permissions, { now, currentCourseId: current?.id, weatherSummary, skyOptions })
        : undefined;
      return <BannerPluginDialog
        key={`${targetPkg.manifest.id}:${activeBannerPlugin.tab}`}
        plugin={targetPkg}
        disabled={disabled}
        context={ctx}
        initialTab={activeBannerPlugin.tab}
        showBannerToggle={!settings}
        save={savePlugin}
        onIntent={onPluginIntent}
        onToast={onToast}
        onBannerChip={canRun && welcomePluginEnabled && (targetPkg.showOnBanner ?? true)
          ? (chip) => setBannerChips((prev) => ({ ...prev, [targetPkg.manifest.id]: chip }))
          : undefined}
        onOpenBannerSettings={!settings ? () => setSettings('welcome') : undefined}
        close={() => setActiveBannerPlugin(undefined)} />;
    })()}
    {weatherOpen && weatherConfig?.mode === 'auto' && <WeatherPopover {...liveWeather} now={now} saving={disabled}
      close={() => setWeatherOpen(false)} settings={() => { setWeatherOpen(false); setSettings('welcome'); }} />}
    {ambientPluginEnabled && ambientOpen && <Dialog title="专注环境音" onClose={() => setAmbientOpen(false)}>
      <div className="stack">
        <p className="muted">纯本地 Web Audio 实时合成白噪音，零网络请求，切换页面不断流。</p>
        {suggestedAmbient && ambientState.active !== suggestedAmbient && <div className="row">
          <button type="button" className="primary" onClick={() => ambientAudio.play(suggestedAmbient)}>
            按当前天气开启「{ambientSoundLabels[suggestedAmbient]}」
          </button>
        </div>}
        <div className="row">
          {ambientSoundIds.map((soundId) => {
            const active = ambientState.active === soundId;
            return <button key={soundId} type="button" aria-pressed={active}
              className={active ? 'primary' : undefined}
              onClick={() => active ? ambientAudio.stop() : ambientAudio.play(soundId)}>
              {ambientSoundLabels[soundId]}
            </button>;
          })}
        </div>
        <label>
          <span className="row">音量<span className="muted">{Math.round(ambientState.volume * 100)}%</span></span>
          <input type="range" min={0} max={100} value={Math.round(ambientState.volume * 100)}
            onChange={(event) => ambientAudio.setVolume(Number(event.target.value) / 100)} />
        </label>
        <div className="row">
          <button type="button" disabled={!ambientState.active} onClick={() => ambientAudio.stop()}>停止播放</button>
        </div>
      </div>
    </Dialog>}
  </div>;
}
