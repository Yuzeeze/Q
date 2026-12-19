import { memo, useMemo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';
import { ArrowRight, BookOpen, CalendarDays, CheckCircle2, Cloud, CloudDrizzle, CloudFog, CloudLightning, CloudMoon, CloudRain, CloudSnow, CloudSun, LayoutGrid, ListTodo, MoonStar, PencilLine, RefreshCw, Settings2, Sun, Sunrise, Sunset, Volume2, VolumeX, Wind } from 'lucide-react';
import { ambientAudio, ambientSoundIds } from '../../services/ambientAudio.ts';
import type { AmbientSoundId } from '../../services/ambientAudio.ts';
import { defaultHomeGrid, getHomeLayout, getHomePages, isHomeWidgetId, learningAge, localDay, MAX_HOME_PAGE_CARDS, pluginHomeId } from '../../../shared/home.ts';
import type { Home, HomeCardId, HomeCardInstance, HomeGridSettings, HomeInstanceId, HomePageConfig, WeatherCondition } from '../../../shared/home.ts';
import { HomePageTabs } from './HomePageTabs.tsx';
import { useHomeHistory } from './useHomeHistory.ts';
import { builtinPlugins, pluginIntentAllowed, pluginMissingBuiltins, pluginSupportsSlot } from '../../../shared/plugins.ts';
import type { InstalledPlugin, PluginBannerChip, PluginIntent, PluginLibrary } from '../../../shared/plugins.ts';
import type { Course, Workspace } from '../../../shared/workspace.ts';
import { Dialog } from '../../components/Dialog.tsx';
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
import { formatTemperature, useWelcomeWeather, weatherConditionMeta } from './welcomeWeather.ts';
import { WeatherPopover } from './WeatherPopover.tsx';
import { wallpaperImageUrl } from '../../services/fileApi.ts';
import { WeatherSkyEffects as WeatherLayer } from './WeatherSkyEffects.tsx';
import { HomeForm, type SettingsTarget, type BannerPluginChanges } from './HomeForm.tsx';
export type { BannerPluginChanges } from './HomeForm.tsx';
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

const WeatherSkyEffects = memo(WeatherLayer);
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
  const skyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sky = skyRef.current;
    if (!sky) return;
    let visible = true;
    const update = () => { sky.toggleAttribute('data-paused', document.hidden || !visible); };
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; update(); });
    observer.observe(sky);
    document.addEventListener('visibilitychange', update);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', update); };
  }, [home.activePageId, plugins.disabledBuiltins, home.welcome]);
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
    const update = () => { if (!document.hidden) setNow(new Date()); };
    const interval = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  const upcoming = useMemo(() => courses.flatMap((course) => course.tasks.filter((task) => task.status !== 'done').map((task) => ({ course, task })))
    .sort((a, b) => (a.task.dueAt || '9999-12-31').localeCompare(b.task.dueAt || '9999-12-31')), [courses]);
  const pages = useMemo(() => getHomePages(home, plugins), [home, plugins]);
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
      {(skyPluginEnabled || wallpaper) && <div ref={skyRef} className="welcome-sky" aria-hidden="true">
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
