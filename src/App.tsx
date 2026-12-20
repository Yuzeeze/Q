import { lazy, Suspense, useMemo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { PanelLeftClose, PanelLeftOpen, Search, Volume2, X } from 'lucide-react';
import type { AiAnchor } from '../shared/ai.ts';
import type { StudioDocumentRef } from './features/studio/studioDocuments.ts';
import { ambientAudio, ambientSoundLabels } from './services/ambientAudio.ts';
import { defaultAppearance, resolveEffectiveAppearance } from '../shared/appearance.ts';
import type { Appearance } from '../shared/appearance.ts';
import { builtinPlugins, installPlugin, MAX_PLUGIN_PACKAGES, pluginIntentAllowed, pluginMissingBuiltins } from '../shared/plugins.ts';
import type { InstalledPlugin, PluginIntent } from '../shared/plugins.ts';
import { scanLocalPlugins } from './services/fileApi.ts';
import { useRootWatch } from './services/watchClient.ts';
import { applyWorkspacePreset } from '../shared/presets.ts';
import { applyQuickCapture } from '../shared/applyQuickCapture.ts';
import type { QuickCaptureIntent } from '../shared/quickCapture.ts';
import { appendReview, commitHomePages, getHomePages, localDay, resolveFocusDurations, reviewCapacityNotice } from '../shared/home.ts';
import { FocusDaemon } from './features/home/FocusDaemon.tsx';
import { FocusCompleteBar } from './features/home/FocusCompleteBar.tsx';
import type { ReviewItem, FocusTimer, Home, HomeCardInstance, HomePageConfig } from '../shared/home.ts';
import { useHomeLayoutDrafts } from './features/home/useHomeLayoutDrafts.ts';
import type { RootGrant } from '../shared/files.ts';
import { Dialog } from './components/Dialog.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { LiquidGlassEngine } from './components/LiquidGlassEngine.tsx';
import { QuickJump } from './components/QuickJump.tsx';
import type { LocalResource } from './services/actionRouter.tsx';
import type { Course, Workspace } from '../shared/workspace.ts';
import { replaceCourse } from '../shared/workspace.ts';
import { CourseForm } from './features/courses/CourseForm.tsx';
import { CoursePage } from './features/courses/CoursePage.tsx';
import { CourseSidebar } from './features/courses/CourseSidebar.tsx';
import { applyCourseTreeAction, canCopyInto, recordCourseDates } from './features/courses/courseExplorer.ts';
import type { CourseTreeAction } from './features/courses/courseExplorer.ts';
import { useLayoutDrafts } from './features/courses/layoutDrafts.ts';
import { HomePage } from './features/home/HomePage.tsx';
import { buildPluginContext } from './features/plugins/contextBuilder.ts';
import { workspaceKernel } from './features/plugins/kernel.ts';
import { runPlugin } from './features/plugins/runPlugin.ts';
import { syncWorkspaceKernel } from './features/plugins/syncKernel.ts';
import type { KernelHostActions } from './features/plugins/syncKernel.ts';
import { exportConfig } from './features/settings/exportConfig.ts';
import type { SettingsSection } from './features/settings/ConfigPanel.tsx';
import { appearanceVariables } from './features/settings/appearanceStyle.ts';
import { isPagesDemo, message, requestRoots } from './services/api.ts';
import { followInCurrentPage, routeHref } from './services/navigation.ts';
import { useWorkspaceRoute } from './services/useWorkspaceRoute.ts';
import { useWorkspace } from './services/useWorkspace.ts';
import { createPdfPositionQueue } from './services/pdfPositionQueue.ts';
import { useBeforeUnloadWarning } from './services/useBeforeUnloadWarning.ts';
import { platform } from './platform/adapter.ts';

const NoteViewer = lazy(() => import('./features/notes/NoteViewer.tsx'));
const PdfViewer = lazy(() => import('./features/pdf/PdfViewer.tsx'));
const ConfigPanel = lazy(() => import('./features/settings/ConfigPanel.tsx').then(m => ({ default: m.ConfigPanel })));
const loadStudio = () => import('./features/studio/StudyStudio.tsx');
const LazyStudio = lazy(loadStudio);
let readyStudio: Awaited<ReturnType<typeof loadStudio>>['default'] | undefined;
function StudyStudio(props: React.ComponentProps<typeof LazyStudio>) {
  // Pin the implementation for this opening, even if prefetch completes mid-session.
  const [Panel] = useState(() => readyStudio ?? LazyStudio);
  return <Panel {...props} />;
}
const narrowScreen = '(max-width: 760px)';

export function App() {
  const state = useWorkspace();
  useEffect(() => {
    if (isPagesDemo || !state.workspace || document.hidden || !window.requestIdleCallback) return;
    const handle = requestIdleCallback(() => {
      void loadStudio().then(module => { readyStudio = module.default; }).catch(() => undefined);
    });
    return () => cancelIdleCallback(handle);
  }, [Boolean(state.workspace)]);
  const { route, navigate, courseHref } = useWorkspaceRoute(state.workspace);
  const layouts = useLayoutDrafts();
  const workspace = state.workspace;
  const { homePageId, homeDraft, homeChanged, activePageChanged, setHomeDraft, clearHomeDrafts } =
    useHomeLayoutDrafts(workspace, state.saving, state.draft);
  useBeforeUnloadWarning(homeChanged || layouts.changed);
  const [form, setForm] = useState<Course | 'new'>();
  const [newCourseFolder, setNewCourseFolder] = useState<string[]>();
  const [viewer, setViewer] = useState<LocalResource & { initialPage?: number; initialHeading?: string; initialAnchor?: AiAnchor; initialAnchorNonce?: number }>();
  const [roots, setRoots] = useState<RootGrant[]>([]);
  const [rootsError, setRootsError] = useState('');
  const refreshRoots = useCallback(() => {
    void requestRoots().then(
      (values) => { setRoots(values); setRootsError(''); },
      (failure) => setRootsError(message(failure)),
    );
  }, []);
  useEffect(refreshRoots, [refreshRoots]);

  const [settings, setSettings] = useState<SettingsSection>();
  const [pluginTab, setPluginTab] = useState<'manage' | 'presets' | 'studio' | 'kernel'>('manage');
  const [toast, setToast] = useState('');
  const [captureUndo, setCaptureUndo] = useState<{ label: string; undo: (latest: Workspace) => Workspace }>();
  const [quickReview, setQuickReview] = useState<NonNullable<Home['reviewItems']>[number]>();
  const [focusCompleted, setFocusCompleted] = useState<FocusTimer>();
  const [jump, setJump] = useState(false);
  const [studioOpen, setStudioOpen] = useState(false);
  const [studioDoc, setStudioDoc] = useState<StudioDocumentRef>();
  const studioDirtyNotesRef = useRef<string[]>([]);
  const [appearancePreview, setAppearancePreview] = useState<Appearance>();
  const [rail, setRail] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const [narrow, setNarrow] = useState(() => window.matchMedia(narrowScreen).matches);
  const [localError, setLocalError] = useState('');
  const [scrolled, setScrolled] = useState(false);
  const [pdfSaveState, setPdfSaveState] = useState({ pending: false, failed: false, pendingCount: 0 });
  const main = useRef<HTMLElement>(null);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const commitTransformRef = useRef(state.commitTransform);
  commitTransformRef.current = state.commitTransform;
  const pdfQueueRef = useRef<ReturnType<typeof createPdfPositionQueue> | null>(null);
  if (!pdfQueueRef.current) {
    pdfQueueRef.current = createPdfPositionQueue({
      commitBatch: (update) => commitTransformRef.current(update, 'pdf-position'),
      debounceMs: 500,
      onStateChange: setPdfSaveState,
    });
  }
  const pdfQueue = pdfQueueRef.current;

  useBeforeUnloadWarning(pdfSaveState.pending || pdfSaveState.failed);

  useEffect(() => {
    const onBeforeClose = (event: Event) => {
      const detail = (event as CustomEvent<Promise<void>[]>).detail;
      if (!Array.isArray(detail)) return;
      detail.push(pdfQueue.flushForClose());
    };
    window.addEventListener('q-before-close', onBeforeClose);
    return () => {
      window.removeEventListener('q-before-close', onBeforeClose);
    };
  }, [pdfQueue]);

  useEffect(() => {
    pdfQueue.revive();
    return () => {
      void pdfQueue.flush();
      pdfQueue.dispose();
    };
  }, [pdfQueue]);

  const [solarTick, setSolarTick] = useState(0);
  const rawAppearance = appearancePreview ?? workspace?.appearance ?? defaultAppearance;
  useEffect(() => {
    if (!rawAppearance.autoSolarTheme) return;
    const id = window.setInterval(() => setSolarTick((tick) => tick + 1), 60_000);
    return () => window.clearInterval(id);
  }, [rawAppearance.autoSolarTheme]);
  const weatherCoords = workspace?.home.welcome?.weather?.resolved;
  const appearance = useMemo(() => resolveEffectiveAppearance(
    rawAppearance,
    new Date(),
    weatherCoords?.latitude !== undefined && weatherCoords?.longitude !== undefined
      ? { latitude: weatherCoords.latitude, longitude: weatherCoords.longitude }
      : undefined,
  ).appearance, [rawAppearance, solarTick, weatherCoords?.latitude, weatherCoords?.longitude]);
  const home = route.page !== 'course';
  const disabled = (state.savingReason === 'changes' || (!state.savingReason && !!state.draft));
  const saveStatus = state.savingReason === 'changes' ? '正在保存…'
    : state.draft && !state.savingReason ? '有未保存的更改'
      : layouts.changed || homeChanged ? '有布局草稿' : '已保存';
  const selectedId = route.page === 'course' ? route.id ?? workspace?.activeCourseId : workspace?.activeCourseId;
  const course = workspace?.courses.find((entry) => entry.id === selectedId && !entry.archived);
  const drawerOpen = narrow && drawer;
  const sidebar = narrow ? drawer : rail;

  useEffect(() => {
    const media = window.matchMedia(narrowScreen);
    const update = () => {
      setNarrow(media.matches);
      if (!media.matches) setDrawer(false);
    };
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === 'Escape' && drawerOpen) {
        event.preventDefault();
        setDrawer(false);
        requestAnimationFrame(() => sidebarToggle.current?.focus());
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k'
        && !form && !viewer && !settings && !jump && !drawerOpen && workspace) {
        event.preventDefault();
        setJump(true);
      }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, [form, viewer, settings, jump, drawerOpen, workspace]);

  useEffect(() => { setDrawer(false); }, [home, selectedId]);
  useLayoutEffect(() => {
    if (main.current) main.current.scrollTop = 0;
    setScrolled(false);
  }, [home, selectedId]);
  useLayoutEffect(() => {
    const root = document.documentElement;
    const varMap = appearanceVariables(appearance);
    const variables = Object.entries(varMap);
    for (const [name, value] of variables) root.style.setProperty(name, value);
    root.dataset.liquid = appearance.liquidGlass ? 'true' : 'false';
    root.dataset.scheme = varMap['--scheme'];
    return () => {
      for (const [name] of variables) root.style.removeProperty(name);
      delete root.dataset.liquid;
      delete root.dataset.scheme;
    };
  }, [appearance]);

  useEffect(() => {
    if (home || settings || !workspace || !course || state.saving || state.draft || workspace.activeCourseId === course.id) return;
    const timer = window.setTimeout(() => {
      void state.commitTransform((latest) => latest.activeCourseId === course.id ? latest :
        { ...latest, activeCourseId: course.id }, 'course-navigation').catch((failure) => setLocalError(message(failure)));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [home, settings, workspace, course, state.saving, state.draft, state.commit]);

  function perform(next: Workspace) {
    setLocalError('');
    return state.commit(next).catch((failure) => {
      setLocalError(message(failure));
      return false;
    });
  }

  const kernelSnapshot = useSyncExternalStore(
    (listener) => workspaceKernel.subscribe(listener),
    () => workspaceKernel.inspect(),
  );
  const ambientState = useSyncExternalStore(ambientAudio.subscribe, ambientAudio.getState);
  const ambientPluginEnabled = !workspace?.plugins.disabledBuiltins.includes('ambient');
  useEffect(() => {
    if (!ambientPluginEnabled && ambientState.active) ambientAudio.stop();
  }, [ambientPluginEnabled, ambientState.active]);
  const latestAppRef = useRef<{ workspace?: Workspace; courseId?: string; disabled: boolean }>({ disabled: false });
  latestAppRef.current = { workspace, courseId: course?.id, disabled };
  const commandQueuesRef = useRef<Map<string, Promise<void>>>(new Map());
  const hostActionsRef = useRef<KernelHostActions>({
    goHome: () => undefined,
    toggleSidebar: () => undefined,
    openSettings: () => undefined,
    openNewCourse: () => undefined,
    applyPreset: () => undefined,
    runPluginCommand: () => undefined,
  });
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(''), 3000);
    return () => window.clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (!captureUndo) return;
    const timer = window.setTimeout(() => setCaptureUndo(undefined), 6000);
    return () => window.clearTimeout(timer);
  }, [captureUndo]);
  const localPluginSource = workspace?.plugins.localPluginSource;
  const syncLocalPlugins = useCallback(async (silent = false) => {
    const snap = latestAppRef.current;
    const currentWorkspace = snap.workspace;
    const source = currentWorkspace?.plugins.localPluginSource;
    if (!currentWorkspace || !source || snap.disabled || isPagesDemo) return;
    try {
      const scanned = await scanLocalPlugins(source.rootId, source.folder);
      let updatedCount = 0;
      let addedCount = 0;
      const saved = await state.commitTransform((latest) => {
        const currentSource = latest.plugins.localPluginSource;
        if (!currentSource || currentSource.rootId !== source.rootId || currentSource.folder !== source.folder) return latest;
        const existingMap = new Map(latest.plugins.packages.map((pkg) => [pkg.manifest.id, pkg]));
        const seen = new Set(currentSource.seenIds ?? []);
        let nextPackages = [...latest.plugins.packages];
        let changed = false;
        for (const item of scanned.plugins) {
          const prev = existingMap.get(item.manifest.id);
          if (prev) {
            if (prev.localOrigin?.codeHash === item.hash && prev.localOrigin?.path === item.path) continue;
            nextPackages = nextPackages.map((entry) => entry.manifest.id === item.manifest.id ? {
              ...entry,
              manifest: item.manifest,
              localOrigin: { rootId: currentSource.rootId, path: item.path, codeHash: item.hash },
            } : entry);
            updatedCount++;
            changed = true;
          } else if (nextPackages.length < MAX_PLUGIN_PACKAGES) {
            const firstSeen = !seen.has(item.manifest.id);
            seen.add(item.manifest.id);
            const installed: InstalledPlugin = {
              ...installPlugin(item.manifest),
              showOnHome: firstSeen && !!currentSource.autoMountOnHome,
              localOrigin: { rootId: currentSource.rootId, path: item.path, codeHash: item.hash },
            };
            nextPackages.push(installed);
            addedCount++;
            changed = true;
          }
        }
        if (!changed) return latest;
        return {
          ...latest,
          plugins: {
            ...latest.plugins,
            localPluginSource: { ...currentSource, seenIds: Array.from(seen).slice(-128) },
            packages: nextPackages,
          },
        };
      });
      if (saved && (updatedCount > 0 || addedCount > 0)) {
        workspaceKernel.emit('plugin:hot-reload', { updatedCount, addedCount }, 'local-plugins',
          `热重载 ${updatedCount} 更新 / ${addedCount} 新增`);
        if (!silent) setToast(`本地插件热重载完成：${addedCount ? `新增 ${addedCount} 个` : ''}${addedCount && updatedCount ? '，' : ''}${updatedCount ? `更新 ${updatedCount} 个` : ''}`);
      }
    } catch {
      // Ignore transient watch scan errors while user is editing.
    }
  }, [state]);

  const localSyncTimerRef = useRef<number | undefined>(undefined);
  useRootWatch(localPluginSource?.rootId, localPluginSource?.folder ?? '', () => {
    window.clearTimeout(localSyncTimerRef.current);
    localSyncTimerRef.current = window.setTimeout(() => { void syncLocalPlugins(false); }, 350);
  });
  useEffect(() => () => { window.clearTimeout(localSyncTimerRef.current); }, []);
  useEffect(() => {
    if (!localPluginSource) return;
    void syncLocalPlugins(true);
  }, [localPluginSource?.rootId, localPluginSource?.folder, syncLocalPlugins]);

  useEffect(() => {
    if (!workspace) return;
    syncWorkspaceKernel(workspace, hostActionsRef);
  }, [workspace]);

  if (!workspace) return <main className="loading">
    <h1>My Learning Workspace</h1>
    {state.error ? <>
      <p role="alert" className="error">{state.error}</p>
      <button type="button" onClick={() => void state.reload()}>重新读取</button>
    </> : <p role="status">正在读取本地配置…</p>}
  </main>;

  const { courses } = workspace;
  const available = courses.filter((entry) => !entry.archived);
  const siblings = course ? available.filter((entry) => entry.navigationPath.join('/') === course.navigationPath.join('/')) : [];
  const siblingIndex = course ? siblings.indexOf(course) : -1;

  function closeDrawer(restore = true) {
    if (!drawerOpen) return;
    setDrawer(false);
    requestAnimationFrame(() => restore ? sidebarToggle.current?.focus() : main.current?.focus({ preventScroll: true }));
  }

  const updateHome = (update: (latest: Home) => Home) => state.commitTransform((latest) => {
    const home = update(latest.home);
    return home === latest.home ? latest : { ...latest, home };
  });

  const saveHomeLayout = (pageId: string, cards: HomeCardInstance[], original: HomeCardInstance[],
    seeds: Record<string, Pick<HomeCardInstance, 'config' | 'pluginSlot'>>) =>
    state.commitTransform((latest) => {
      const pages = getHomePages(latest.home, latest.plugins);
      const page = pages.find(({ id }) => id === pageId);
      if (!page) return latest;
      const existing = new Map(page.cards.map((card) => [card.id, card]));
      const originalVisibility = new Map(original.map(({ id, hidden }) => [id, hidden]));
      const edited = new Set(cards.map(({ id }) => id));
      const merged = cards.map((card): HomeCardInstance => {
        const current = existing.get(card.id);
        const data = current ?? seeds[card.id];
        const hidden = current && card.id.startsWith('plugin:') && originalVisibility.get(card.id) === card.hidden
          ? current.hidden : card.hidden;
        return { ...card, hidden, ...(data?.config === undefined ? {} : { config: data.config }),
          ...(data?.pluginSlot === undefined ? {} : { pluginSlot: data.pluginSlot }),
          shortcutsDisplay: current ? current.shortcutsDisplay : card.shortcutsDisplay };
      });
      if (page === pages[0]) merged.push(...page.cards.filter(({ id }) => !edited.has(id) && id.startsWith('plugin:')));
      return commitHomePages(latest, pages.map((entry) => entry === page ? { ...entry, cards: merged } : entry),
        latest.home.activePageId ?? pages[0].id);
    });

  const changeHomePages = (update: (pages: HomePageConfig[], active: string) => { pages: HomePageConfig[]; active: string },
    navigation = false) => state.commitTransform((latest) => {
    const pages = getHomePages(latest.home, latest.plugins);
    const next = update(pages, latest.home.activePageId ?? pages[0].id);
    if (navigation) return latest.home.pages && next.active !== latest.home.activePageId
      ? { ...latest, home: { ...latest.home, activePageId: next.active } } : latest;
    return commitHomePages(latest, next.pages, next.active);
  }, navigation ? 'page-navigation' : 'changes');

  function confirmStudioLeave(actionLabel: string): boolean {
    if (!studioOpen || studioDirtyNotesRef.current.length === 0) return true;
    const names = studioDirtyNotesRef.current.join('、');
    const ok = window.confirm(`当前有未保存的笔记草稿（${names}）。确定放弃未保存修改并${actionLabel}吗？`);
    if (ok) studioDirtyNotesRef.current = [];
    return ok;
  }

  function showHome() {
    if (!home && !confirmStudioLeave('返回首页')) return;
    navigate({ page: 'home' });
    closeDrawer(false);
  }

  function selectCourse(id: string) {
    if (!available.some((entry) => entry.id === id)) return;
    if ((home || id !== course?.id) && !confirmStudioLeave('切换课程')) return;
    navigate({ page: 'course', id });
    closeDrawer(false);
  }

  async function handleTreeAction(action: CourseTreeAction) {
    if (disabled || !workspace) return false;
    const next = applyCourseTreeAction(workspace, action);
    if (next === workspace) return action.type === 'rename';
    if (!await perform(recordCourseDates(next, workspace))) return false;
    if (action.type === 'purge') {
      for (const id of workspace.courseExplorer?.trash.find((entry) => entry.id === action.id)?.courses ?? []) layouts.discard(id);
    }
    // The rendered workspace already reflects the saved tree before falling back to another course.
    if (action.type === 'trash' && !home && course && !next.courses.some(({ id, archived }) => id === course.id && !archived)) {
      navigate(next.activeCourseId ? { page: 'course', id: next.activeCourseId } : { page: 'home' }, true);
    }
    return true;
  }

  const saveCourse = (next: Course) => state.commit(recordCourseDates(replaceCourse(workspace, next), workspace));

  async function capture(intent: QuickCaptureIntent) {
    let result: ReturnType<typeof applyQuickCapture> | undefined;
    let failure: unknown;
    const id = crypto.randomUUID();
    const saved = await state.commitTransform((latest) => {
      try {
        result = applyQuickCapture(latest, intent, new Date(), id);
        return recordCourseDates(result.workspace, latest);
      } catch (error) {
        failure = error;
        throw error;
      }
    });
    if (failure) throw failure;
    if (saved && result) setCaptureUndo({ label: result.label, undo: result.undo });
    return saved;
  }
  const saveHomePlugin = (plugin: InstalledPlugin) => {
    const base = latestAppRef.current.workspace ?? workspace;
    return state.commit({ ...base, plugins: {
      ...base.plugins,
      packages: base.plugins.packages.map((entry) => entry.manifest.id === plugin.manifest.id ? plugin : entry),
    } });
  };
  const viewingPosition = viewer && workspace.pdfPositions.find(({ rootId, path }) => rootId === viewer.rootId && path === viewer.path);
  const addAnchor = async (kind: ReviewItem['kind'], title: string, anchor?: NonNullable<ReviewItem['anchor']>) => {
    let committedCount = 0;
    const saved = await updateHome(latest => {
      const next = appendReview(latest, {
        id: 'rev_' + crypto.randomUUID(), kind, title, date: localDay(new Date()),
        ...(course ? { courseId: course.id } : {}), ...(anchor ? { anchor } : {}),
      });
      committedCount = next.reviewItems?.length ?? 0;
      return next;
    });
    if (saved) {
      const capacity = reviewCapacityNotice(committedCount);
      setToast((kind === 'review'
        ? (anchor ? '已锚定并加入复习清单' : '已加入复习清单，可在 Ctrl+K 检索')
        : (anchor ? '已锚定并记入错题本' : '已记入错题本，可在 Ctrl+K 检索'))
        + (capacity ? ` ${capacity}` : ''));
    } else {
      setToast('这条记录未能保存，已有记录不受影响。请重试，或检查 300 条上限与工作区状态。');
    }
    return saved;
  };
  const closeViewer = () => {
    void pdfQueue.flush();
    setViewer(undefined);
  };

  const handlePluginIntent = (intent: PluginIntent) => {
    if (intent.kind === 'navigate') {
      if (intent.target === 'home') {
        showHome();
        return;
      }
      if (intent.courseId && available.some((entry) => entry.id === intent.courseId)) {
        selectCourse(intent.courseId);
      }
      return;
    }
    if (disabled) return;
    if (intent.kind === 'write:task') {
      const taskId = `tsk_${crypto.randomUUID()}`;
      const dueAt = intent.dueAt ?? localDay(new Date());
      void state.commitTransform((latest) => {
        const target = latest.courses.find((entry) => !entry.archived && entry.id === intent.courseId);
        if (!target) return latest;
        return replaceCourse(latest, {
          ...target,
          tasks: [...target.tasks, { id: taskId, title: intent.title, notes: '', dueAt, status: 'todo', resourceId: null }],
        });
      }).then((saved) => {
        if (!saved) return;
        workspaceKernel.emit('plugin:write', { kind: intent.kind, courseId: intent.courseId }, 'plugin-intent', intent.title);
        setCaptureUndo({
          label: `插件已创建任务：${intent.title}`,
          undo: (latest) => {
            const target = latest.courses.find((entry) => entry.id === intent.courseId);
            if (!target || !target.tasks.some((t) => t.id === taskId)) return latest;
            return replaceCourse(latest, { ...target, tasks: target.tasks.filter((t) => t.id !== taskId) });
          },
        });
      });
      return;
    }
    if (intent.kind === 'write:habit') {
      const day = intent.day ?? localDay(new Date());
      let wasDone = false;
      void updateHome((latest) => {
        if (!latest.habits.some((h) => h.id === intent.habitId)) return latest;
        const list = latest.checkIns[day] ?? [];
        wasDone = list.includes(intent.habitId);
        const nextList = wasDone ? list.filter((id) => id !== intent.habitId) : [...list, intent.habitId];
        const nextCheckIns = { ...latest.checkIns };
        if (nextList.length) nextCheckIns[day] = nextList;
        else delete nextCheckIns[day];
        return { ...latest, checkIns: nextCheckIns };
      }).then((saved) => {
        if (!saved) return;
        workspaceKernel.emit('plugin:write', { kind: intent.kind, habitId: intent.habitId, day }, 'plugin-intent', day);
        setCaptureUndo({
          label: wasDone ? '插件已取消习惯打卡' : '插件已记录习惯打卡',
          undo: (latest) => {
            const list = latest.home.checkIns[day] ?? [];
            const has = list.includes(intent.habitId);
            if (has === wasDone) return latest;
            const restored = wasDone ? [...list, intent.habitId] : list.filter((id) => id !== intent.habitId);
            const nextCheckIns = { ...latest.home.checkIns };
            if (restored.length) nextCheckIns[day] = restored;
            else delete nextCheckIns[day];
            return { ...latest, home: { ...latest.home, checkIns: nextCheckIns } };
          },
        });
      });
      return;
    }
    if (intent.kind === 'write:focus') {
      const seconds = intent.minutes * 60;
      const sessionId = `fs_${crypto.randomUUID()}`;
      const prevTimer = workspace.home.timer;
      void updateHome((latest) => {
        if (latest.timer.deadline !== null) return latest;
        return {
          ...latest,
          timer: {
            mode: 'focus',
            seconds,
            durationSeconds: seconds,
            deadline: Date.now() + seconds * 1000,
            label: intent.label ?? '',
            sessionId,
            ...(intent.courseId ? { courseId: intent.courseId } : {}),
          },
        };
      }).then((saved) => {
        if (!saved) return;
        workspaceKernel.emit('plugin:write', { kind: intent.kind, minutes: intent.minutes }, 'plugin-intent', `${intent.minutes} 分钟`);
        setCaptureUndo({
          label: `插件已启动 ${intent.minutes} 分钟专注`,
          undo: (latest) => latest.home.timer.sessionId === sessionId ? { ...latest, home: { ...latest.home, timer: prevTimer } } : latest,
        });
      });
      return;
    }
    if (intent.kind === 'write:note-append') {
      const stamp = `[${localDay(new Date())}] ${intent.text}`;
      void state.commitTransform((latest) => {
        const target = latest.courses.find((entry) => !entry.archived && entry.id === intent.courseId);
        if (!target) return latest;
        const textWidget = target.widgets.find((w) => w.type === 'text');
        if (!textWidget) return latest;
        const prevContent = textWidget.config.text;
        const nextContent = prevContent ? `${prevContent}\n${stamp}` : stamp;
        return replaceCourse(latest, {
          ...target,
          widgets: target.widgets.map((w) => w.type === 'text' && w.id === textWidget.id
            ? { ...w, config: { text: nextContent } } : w),
        });
      }).then((saved) => {
        if (!saved) return;
        workspaceKernel.emit('plugin:write', { kind: intent.kind, courseId: intent.courseId }, 'plugin-intent', intent.text.slice(0, 40));
        setCaptureUndo({
          label: '插件已向课程备注追加内容',
          undo: (latest) => {
            const target = latest.courses.find((entry) => entry.id === intent.courseId);
            const textWidget = target?.widgets.find((w) => w.type === 'text');
            if (!target || !textWidget || !textWidget.config.text.endsWith(stamp)) return latest;
            const trimmed = textWidget.config.text.slice(0, textWidget.config.text.length - stamp.length).replace(/\n$/u, '');
            return replaceCourse(latest, {
              ...target,
              widgets: target.widgets.map((w) => w.type === 'text' && w.id === textWidget.id
                ? { ...w, config: { text: trimmed } } : w),
            });
          },
        });
      });
    }
  };
  hostActionsRef.current = {
    goHome: showHome,
    toggleSidebar: () => (narrow ? setDrawer(!drawer) : setRail(!rail)),
    openSettings: (section, tab) => {
      if (tab) setPluginTab(tab);
      setSettings(section);
    },
    openNewCourse: () => {
      setNewCourseFolder(home ? undefined : course?.navigationPath);
      setForm('new');
    },
    applyPreset: (preset) => {
      if (disabled) return;
      void perform(applyWorkspacePreset(workspace, preset, true)).then((ok) => {
        if (ok) {
          clearHomeDrafts();
          workspaceKernel.emit('preset:applied', { id: preset.id }, 'core:presets', preset.name);
          setToast(`已切换预设：${preset.name}`);
        }
      });
    },
    runPluginCommand: (pluginId, commandId) => {
      const previous = commandQueuesRef.current.get(pluginId) ?? Promise.resolve();
      const run = previous.then(async () => {
        const snap = latestAppRef.current;
        const currentWorkspace = snap.workspace;
        if (!currentWorkspace) return;
        const pkg = currentWorkspace.plugins.packages.find((entry) => entry.manifest.id === pluginId);
        if (!pkg || !pkg.enabled) {
          setToast('插件已停用或卸载。');
          return;
        }
        const missing = pluginMissingBuiltins(pkg.manifest, currentWorkspace.plugins.disabledBuiltins);
        if (missing.length > 0) {
          setToast(`插件已休眠，请先启用「${missing.map((id) => builtinPlugins[id]).join('、')}」。`);
          return;
        }
        const beforeSlot = JSON.stringify(pkg.home);
        const beforeState = JSON.stringify(pkg.home.state);
        const beforeCode = pkg.manifest.code;
        try {
          const ctx = buildPluginContext(currentWorkspace, pkg.manifest.permissions, { currentCourseId: snap.courseId });
          const res = await runPlugin(beforeCode, pkg.home, commandId, { context: ctx, priority: 'interactive' });
          const after = latestAppRef.current;
          const afterWorkspace = after.workspace;
          if (!afterWorkspace) return;
          const fresh = afterWorkspace.plugins.packages.find((entry) => entry.manifest.id === pluginId);
          if (!fresh || !fresh.enabled || fresh.manifest.code !== beforeCode) {
            setToast('插件已更新或停用，本次命令结果已忽略。');
            return;
          }
          if (pluginMissingBuiltins(fresh.manifest, afterWorkspace.plugins.disabledBuiltins).length > 0) return;

          if (res.state && JSON.stringify(res.state) !== beforeState) {
            if (after.disabled || JSON.stringify(fresh.home) !== beforeSlot) {
              setToast('插件状态已变更或正在保存，请重试命令。');
              return;
            }
            const saved = await state.commit({
              ...afterWorkspace,
              plugins: {
                ...afterWorkspace.plugins,
                packages: afterWorkspace.plugins.packages.map((entry) => entry.manifest.id === pluginId
                  ? { ...fresh, home: { ...fresh.home, state: res.state! } }
                  : entry),
              },
            });
            if (!saved) {
              setToast('插件状态保存失败。');
              return;
            }
          }
          workspaceKernel.emit('plugin:command', { pluginId, commandId }, `sandbox:${pluginId}`, `${fresh.manifest.name} · ${commandId}`);
          setToast(res.toast || `已执行：${fresh.manifest.name}`);
          if (res.intent && pluginIntentAllowed(res.intent, fresh.manifest.permissions)) {
            handlePluginIntent(res.intent);
          }
        } catch (failure) {
          setToast(message(failure));
        }
      });
      const settled = run.then(() => undefined, () => undefined);
      commandQueuesRef.current.set(pluginId, settled);
      void settled.finally(() => {
        if (commandQueuesRef.current.get(pluginId) === settled) commandQueuesRef.current.delete(pluginId);
      });
    },
  };

  const transientSaving = state.saving && state.savingReason === 'changes' && !state.error && !state.conflict;
  return <div className="workbench" data-saving={transientSaving ? 'true' : undefined}>
    <LiquidGlassEngine enabled={!!appearance.liquidGlass} />
    <a className="skip-link" href="#workspace-main" tabIndex={drawerOpen ? -1 : undefined} onClick={(event) => {
      event.preventDefault();
      main.current?.focus();
    }}>跳到主内容</a>
    <header className="app-header" data-scrolled={scrolled ? 'true' : undefined} inert={drawerOpen}>
      <div className="masthead-start">
        <button ref={sidebarToggle} type="button" className="sidebar-toggle" aria-controls="course-sidebar" aria-expanded={sidebar}
          aria-label={sidebar ? '收起课程' : '展开课程'} title={sidebar ? '收起课程' : '展开课程'}
          onClick={() => narrow ? setDrawer(!drawer) : setRail(!rail)}>
          <span className="sidebar-toggle-icon" data-open={sidebar ? 'true' : 'false'} aria-hidden="true">
            <PanelLeftClose className="tool-icon icon-close" />
            <PanelLeftOpen className="tool-icon icon-open" />
          </span>
        </button>
        <a href={routeHref({ page: 'home' })} className="brand" aria-label="My Learning Workspace 首页" onClick={(event) => {
          if (followInCurrentPage(event)) showHome();
        }}>
          <span aria-hidden="true" className="brand-mark"><i /><i /><i /></span>
          <strong>My Learning Workspace</strong>
        </a>
      </div>
      <button type="button" className="jump-trigger" aria-label="快速跳转" aria-keyshortcuts="Control+K Meta+K" onClick={() => setJump(true)}>
        <Search className="tool-icon" aria-hidden="true" />
        <span className="jump-label">快速跳转</span><kbd>Ctrl K</kbd>
      </button>
      <div className="masthead-end">
        {!isPagesDemo && <button type="button" aria-label="精读画布" aria-expanded={studioOpen} onClick={() => {
          if (studioOpen && !confirmStudioLeave('退出精读画布')) return;
          setStudioDoc(undefined);
          setStudioOpen(!studioOpen);
        }}>精读画布</button>}
        {ambientPluginEnabled && ambientState.active && <button type="button" className="quiet-button topbar-ambient-pill"
          title={`正在播放环境音「${ambientSoundLabels[ambientState.active]}」，点击停止`}
          onClick={() => ambientAudio.stop()}>
          <Volume2 className="tool-icon" aria-hidden="true" />
          <span>{ambientSoundLabels[ambientState.active]}</span>
        </button>}
        <FocusDaemon timer={workspace.home.timer} disabled={disabled} compact={!home || scrolled} settle={updateHome}
          onComplete={(timer) => {
            if (timer.mode === 'focus') workspaceKernel.emit('focus:completed', undefined, 'core:focus', '完成 1 次专注');
            setFocusCompleted(timer);
          }} />
        {isPagesDemo && <small className="muted" title="更改只保存在当前浏览器">在线体验版</small>}
        <span aria-live="polite" className="save-status" data-pending={saveStatus !== '已保存'}>{saveStatus}</span>
        <button type="button" className="quiet-button settings-trigger" onClick={() => { setPluginTab('manage'); setSettings('appearance'); }}>设置</button>
        {platform.isDesktop && <button type="button" className="quiet-button settings-trigger app-exit-button"
          aria-label="退出应用" title="保存并退出应用" onClick={() => {
            void platform.closeWindow().catch(() => setToast('退出失败，请重试。'));
          }}><X className="tool-icon" aria-hidden="true" /></button>}
      </div>
    </header>
    <div className={'shell' + (sidebar ? '' : ' sidebar-hidden')} data-drawer={drawerOpen}>
      {narrow && <button type="button" className="drawer-shade" tabIndex={-1} inert={!drawerOpen}
        aria-hidden={!drawerOpen} aria-label="关闭课程导航" onClick={() => closeDrawer()} />}
      <CourseSidebar visible={sidebar} courses={courses} current={course} home={home} disabled={disabled} drawer={drawerOpen}
        draftIds={[...layouts.drafts.keys()]} close={() => closeDrawer()}
        explorer={workspace.courseExplorer} act={handleTreeAction} courseHref={courseHref}
        openHome={showHome} add={(folder) => {
          setNewCourseFolder(folder === undefined ? undefined : folder ? folder.split('/') : []);
          closeDrawer(false);
          setForm('new');
        }} select={selectCourse}
        edit={(entry) => {
          if (disabled) return;
          selectCourse(entry.id);
          setForm(entry);
        }}
        canDrop={(items, target, copy) => {
          if (disabled) return false;
          if (copy) return canCopyInto(workspace, items, target);
          try { return applyCourseTreeAction(workspace, { type: 'move', items, target }) !== workspace; }
          catch { return false; }
        }}
        restore={async (entry) => {
          if (await perform({ ...replaceCourse(workspace, { ...entry, archived: false }), activeCourseId: entry.id })) {
            navigate({ page: 'course', id: entry.id });
            closeDrawer(false);
          }
        }} />
      <main className="workspace" ref={main} id="workspace-main" tabIndex={-1} inert={drawerOpen}
        onScroll={(event) => {
          const next = event.currentTarget.scrollTop > 8;
          setScrolled((current) => current === next ? current : next);
        }}>
        {(state.error || localError) && <section className="panel error" role="alert">
          <p>{state.error || localError}</p>
          {state.draft && <div className="row">
            <button type="button" onClick={() => exportConfig(state.draft!)}>导出未保存配置</button>
            {!state.conflict && <button type="button" disabled={state.saving} onClick={() => {
              void perform(state.draft!).then((ok) => { if (ok && pdfQueue.hasPending) void pdfQueue.flush(); });
            }}>重试保存</button>}
            <button type="button" disabled={state.saving} onClick={() => {
              if (window.confirm('放弃未保存的配置并重新读取磁盘？')) {
                pdfQueue.clear();
                void state.reload();
              }
            }}>重新读取磁盘</button>
          </div>}
        </section>}
        {home ? <HomePage key={homePageId} workspace={workspace} home={workspace.home} courses={available} current={course} disabled={disabled}
          select={selectCourse} layoutChanged={activePageChanged}
          managePlugins={() => { setPluginTab('manage'); setSettings('plugins'); }} save={(next) => {
            const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== workspace.home[key as keyof Home]));
            return updateHome((latest) => ({ ...latest, ...changes }));
          }}
          saveSettings={(nextHome, pluginChanges) => {
            const homeChanges = Object.fromEntries(
              Object.entries(nextHome).filter(([key, value]) => value !== workspace.home[key as keyof Home]),
            );
            return state.commitTransform((latest) => {
              const updatedHome = Object.keys(homeChanges).length > 0 ? { ...latest.home, ...homeChanges } : latest.home;
              if (!pluginChanges) {
                return updatedHome === latest.home ? latest : { ...latest, home: updatedHome };
              }
              const disabledSet = new Set(latest.plugins.disabledBuiltins);
              for (const [key, enabled] of Object.entries(pluginChanges.builtinToggles) as [('sky' | 'weather' | 'ambient'), boolean | undefined][]) {
                if (enabled === undefined) continue;
                if (enabled) disabledSet.delete(key);
                else disabledSet.add(key);
              }
              const nextDisabledBuiltins = Array.from(disabledSet);
              const updateMap = new Map(pluginChanges.packageUpdates.map((item) => [item.id, item]));
              const updatedPackages = latest.plugins.packages.map((pkg) => {
                const patch = updateMap.get(pkg.manifest.id);
                if (!patch) return pkg;
                const prevShow = pkg.showOnBanner ?? true;
                const nextShow = patch.showOnBanner === prevShow ? pkg.showOnBanner : patch.showOnBanner;
                if (patch.enabled === pkg.enabled && nextShow === pkg.showOnBanner) return pkg;
                return { ...pkg, enabled: patch.enabled, ...(nextShow === undefined ? {} : { showOnBanner: nextShow }) };
              });
              const bannerOrder = new Map(pluginChanges.bannerOrder.map((id, index) => [id, index]));
              const orderedBanner = updatedPackages
                .filter((pkg) => bannerOrder.has(pkg.manifest.id))
                .sort((a, b) => (bannerOrder.get(a.manifest.id) ?? 0) - (bannerOrder.get(b.manifest.id) ?? 0));
              let cursor = 0;
              const nextPackages = updatedPackages.map((pkg) =>
                bannerOrder.has(pkg.manifest.id) ? orderedBanner[cursor++] : pkg);
              const nextPlugins = {
                ...latest.plugins,
                disabledBuiltins: nextDisabledBuiltins,
                packages: nextPackages,
              };
              const homeUnchanged = updatedHome === latest.home;
              const pluginsUnchanged = nextDisabledBuiltins.length === latest.plugins.disabledBuiltins.length
                && nextDisabledBuiltins.every((id, index) => id === latest.plugins.disabledBuiltins[index])
                && nextPackages.length === latest.plugins.packages.length
                && nextPackages.every((pkg, index) => {
                  const prev = latest.plugins.packages[index];
                  return prev && pkg.manifest.id === prev.manifest.id
                    && pkg.enabled === prev.enabled
                    && pkg.showOnBanner === prev.showOnBanner;
                });
              if (homeUnchanged && pluginsUnchanged) return latest;
              return { ...latest, home: updatedHome, plugins: nextPlugins };
            });
          }}
          plugins={workspace.plugins} savePlugin={saveHomePlugin} onPluginIntent={handlePluginIntent} onToast={setToast}
          draft={homeDraft} setDraft={setHomeDraft}
          roots={roots} updateRoots={setRoots} openFile={setViewer} saveCourse={saveCourse}
          saveLayout={saveHomeLayout} updateHome={updateHome} changePages={changeHomePages} />
          : course ? <CoursePage key={course.id} course={course} disabled={disabled} fontSize={appearance.fontSize}
            context={{
              workspace, course, courses, roots, updateRoots: setRoots, plugins: workspace.plugins, disabled,
              selectCourse, onPluginIntent: handlePluginIntent, onToast: setToast, saveCourse, openFile: setViewer,
              openWeb: platform.isDesktop && !isPagesDemo ? (item) => {
                setViewer(undefined);
                setStudioDoc({ kind: 'web', resourceId: item.id, url: item.url, title: item.title });
                setStudioOpen(true);
              } : undefined,
            }}
            editCourse={() => setForm(course)} saveCourse={saveCourse} showHome={showHome}
            draft={layouts.drafts.get(course.id)} startLayout={() => layouts.begin(course)} editLayout={(widgets) => layouts.edit(course.id, widgets)}
            undoLayout={() => layouts.undo(course.id)} closeLayout={() => layouts.discard(course.id)}
            openStudio={!isPagesDemo ? () => { setStudioDoc(undefined); setStudioOpen(true); } : undefined}
            canMoveUp={siblingIndex > 0} canMoveDown={siblingIndex < siblings.length - 1}
            shiftCourse={(shift) => {
              const other = siblings[siblingIndex + shift];
              if (!other) return;
              const index = courses.indexOf(course);
              const next = courses.indexOf(other);
              const list = [...courses];
              [list[index], list[next]] = [other, course];
              void perform({ ...workspace, courses: list });
            }}
            archive={async () => {
              if (!window.confirm('归档「' + course.name + '」？可从侧栏恢复。')) return;
              const index = available.indexOf(course);
              const next = available[index + 1] ?? available[index - 1];
              if (await perform({ ...replaceCourse(workspace, { ...course, archived: true }), activeCourseId: next?.id ?? null })) {
                layouts.discard(course.id);
                navigate(next ? { page: 'course', id: next.id } : { page: 'home' }, true);
              }
            }}
          /> : <section className="empty">
            <h1>{route.id ? '课程不可用' : '暂无活动课程'}</h1>
            {route.id && <p>这门课程可能已归档。可从侧栏打开其他课程。</p>}
            <button type="button" onClick={showHome}>返回首页</button>
          </section>}
      </main>
    </div>
    {studioOpen && !isPagesDemo && (
      <ErrorBoundary
        fallback={
          <div className="studio-shell">
            <div className="studio-empty-reader" role="alert">
              <h3>精读画布遇到渲染异常</h3>
              <p>已拦截异常以避免整窗白屏。你可以返回课程页或重新进入精读画布。</p>
              <div className="studio-empty-actions">
                <button type="button" className="primary" onClick={() => {
                  void pdfQueue.flush();
                  studioDirtyNotesRef.current = [];
                  setStudioOpen(false);
                }}>返回课程</button>
              </div>
            </div>
          </div>
        }
      >
        <Suspense fallback={<div className="studio-shell"><p className="studio-doc-empty">正在进入精读画布…</p></div>}>
          <StudyStudio
            course={home ? undefined : course}
            roots={roots}
            pdfPositions={workspace.pdfPositions}
            initialDoc={studioDoc}
            appOccluded={jump || Boolean(settings) || Boolean(form) || Boolean(quickReview) || Boolean(viewer)}
            onOpenQuickJump={() => setJump(true)}
            onDirtyNotesChange={(titles) => { studioDirtyNotesRef.current = titles; }}
            onRememberPdf={(rootId, path, page) => {
              // The workspace writer serializes edits. Always retain the latest page.
              void pdfQueue.schedule(rootId, path, page);
            }}
            onAddAnchor={addAnchor}
            onExit={() => {
              void pdfQueue.flush();
              studioDirtyNotesRef.current = [];
              setStudioOpen(false);
            }}
          />
        </Suspense>
      </ErrorBoundary>
    )}
    {jump && <QuickJump courses={available} commands={kernelSnapshot.commands} currentId={course?.id} reviews={workspace.home.reviewItems ?? []}
      capture={capture} openReview={setQuickReview}
      openFile={(hit) => setViewer({ id: crypto.randomUUID(), rootId: hit.rootId, path: hit.path, title: hit.title, kind: hit.kind, icon: '' })}
      close={() => setJump(false)} select={(id) => {
      selectCourse(id);
      requestAnimationFrame(() => main.current?.focus({ preventScroll: true }));
    }} />}
    {quickReview && <Dialog title={quickReview.kind === 'review' ? '复习记录' : '错题记录'} onClose={() => setQuickReview(undefined)}>
      <div className="stack">
        <p>{quickReview.title}</p>
        <time className="muted" dateTime={quickReview.date}>{quickReview.date}</time>
        <button type="button" disabled={disabled} onClick={async () => {
          if (!window.confirm('删除这条记录？原始资料不会改变。')) return;
          if (await updateHome(latest => {
            const items = latest.reviewItems ?? [];
            const index = items.findIndex(item => item.id === quickReview.id);
            if (index < 0 || JSON.stringify(items[index]) !== JSON.stringify(quickReview)) throw Error('记录已变更，请重新打开。');
            return { ...latest, reviewItems: items.filter((_, i) => i !== index) };
          })) setQuickReview(undefined);
        }}>删除这条记录</button>
        {quickReview.anchor && <div className="panel stack">
          <small className="muted">
            学习锚点：{quickReview.anchor.title}
            {quickReview.anchor.kind === 'pdf' && quickReview.anchor.page ? ` · 第 ${quickReview.anchor.page} 页` : ''}
            {quickReview.anchor.kind === 'markdown' && quickReview.anchor.heading ? ` · ${quickReview.anchor.heading}` : ''}
          </small>
          {quickReview.anchor.excerpt && <p className="muted preserve-lines">{quickReview.anchor.excerpt}</p>}
          <div className="row">
            <button type="button" className="primary" onClick={() => {
              const anchor = quickReview.anchor!;
              setQuickReview(undefined);
              setViewer({
                id: crypto.randomUUID(),
                rootId: anchor.location.rootId,
                path: anchor.location.path,
                title: anchor.title,
                kind: anchor.kind,
                icon: '',
                initialPage: anchor.page,
                initialHeading: anchor.heading,
              });
            }}>跳回原处</button>
          </div>
        </div>}
      </div>
    </Dialog>}
    {form && <CourseForm initial={form === 'new' ? undefined : form} courses={courses}
      folders={workspace.courseExplorer?.folders}
      defaultFolder={newCourseFolder ?? (home ? undefined : course?.navigationPath)} close={() => setForm(undefined)} save={async (next) => {
        const saved = await (form === 'new'
          ? state.commit(recordCourseDates({ ...workspace, courses: [...courses, next], activeCourseId: next.id }, workspace))
          : saveCourse(next));
        if (saved && form === 'new') navigate({ page: 'course', id: next.id });
        return saved;
      }} />}
    {settings && <ErrorBoundary fallback={<Dialog title="设置" className="settings-dialog" onClose={() => setSettings(undefined)}>
      <p className="error" role="alert">无法打开设置。可关闭此窗口，保存工作区更改后重试。</p>
    </Dialog>}>
      <Suspense fallback={<Dialog title="设置" className="settings-dialog" onClose={() => setSettings(undefined)}>
        <p role="status">正在加载设置…</p>
      </Dialog>}>
        <ConfigPanel workspace={workspace} close={() => setSettings(undefined)} restore={state.commit} disabled={disabled}
          initialSection={settings} initialPluginTab={pluginTab} onImported={(imported) => {
            clearHomeDrafts();
            layouts.clear();
            if (!home) navigate(imported.activeCourseId ? { page: 'course', id: imported.activeCourseId } : { page: 'home' }, true);
          }} roots={roots} rootsError={rootsError} updateRoots={setRoots} refreshRoots={refreshRoots}
          openFile={setViewer} previewAppearance={setAppearancePreview} />
      </Suspense>
    </ErrorBoundary>}
    {viewer && <ErrorBoundary key={viewer.kind + ':' + viewer.rootId + '/' + viewer.path}
      fallback={<Dialog title={viewer.title} className="reader-dialog" onClose={closeViewer}>
        <p className="error" role="alert">无法打开阅读器。可关闭此窗口，或保存工作区更改后刷新页面重试。</p>
      </Dialog>}>
      <Suspense fallback={<Dialog title={viewer.title} className="reader-dialog" onClose={closeViewer}>
        <p role="status">正在加载阅读器…</p>
      </Dialog>}>
        {viewer.kind === 'markdown'
          ? <NoteViewer location={viewer} title={viewer.title} initialHeading={viewer.initialHeading}
            initialAnchor={viewer.initialAnchor} initialAnchorNonce={viewer.initialAnchorNonce}
            courseContext={course ? { id: course.id, name: course.name } : undefined}
            onAddAnchor={addAnchor}
            onOpenAnchor={(anchor) => {
              if (roots.length > 0 && !roots.some((root) => root.id === anchor.rootId)) {
                setLocalError('该定位指向的资料文件夹已撤销授权，请先在「设置 → 资料文件夹」重新连接。');
                return;
              }
              setViewer({
                id: crypto.randomUUID(),
                kind: anchor.kind,
                rootId: anchor.rootId,
                path: anchor.path,
                title: anchor.title,
                icon: '',
                ...(anchor.page ? { initialPage: anchor.page } : {}),
                ...(anchor.heading ? { initialHeading: anchor.heading } : {}),
                initialAnchor: anchor,
                initialAnchorNonce: Date.now(),
              });
            }}
            onOpenStudio={!isPagesDemo ? () => {
              const target: StudioDocumentRef = { kind: 'markdown', rootId: viewer.rootId, path: viewer.path, title: viewer.title };
              setViewer(undefined);
              setStudioDoc(target);
              setStudioOpen(true);
            } : undefined}
            close={closeViewer} />
          : <PdfViewer location={viewer} title={viewer.title} lastPage={viewer.initialPage ?? viewingPosition?.page ?? 1}
            initialAnchor={viewer.initialAnchor} initialAnchorNonce={viewer.initialAnchorNonce}
            courseContext={course ? { id: course.id, name: course.name } : undefined}
            onAddAnchor={addAnchor}
            onOpenStudio={!isPagesDemo ? () => {
              const target: StudioDocumentRef = { kind: 'pdf', rootId: viewer.rootId, path: viewer.path, title: viewer.title, page: viewer.initialPage ?? viewingPosition?.page ?? 1 };
              setViewer(undefined);
              setStudioDoc(target);
              setStudioOpen(true);
            } : undefined}
            onOpenAnchor={(anchor) => {
              if (roots.length > 0 && !roots.some((root) => root.id === anchor.rootId)) {
                setLocalError('该定位指向的资料文件夹已撤销授权，请先在「设置 → 资料文件夹」重新连接。');
                return;
              }
              setViewer({
                id: crypto.randomUUID(),
                kind: anchor.kind,
                rootId: anchor.rootId,
                path: anchor.path,
                title: anchor.title,
                icon: '',
                ...(anchor.page ? { initialPage: anchor.page } : {}),
                ...(anchor.heading ? { initialHeading: anchor.heading } : {}),
                initialAnchor: anchor,
                initialAnchorNonce: Date.now(),
              });
            }}
            close={closeViewer} remember={(page) =>
              pdfQueue.schedule(viewer.rootId, viewer.path, page, { immediate: true })
            } />}
      </Suspense>
    </ErrorBoundary>}
    {captureUndo && <div className="workspace-toast" role="status" aria-live="polite">
      {captureUndo.label} <button type="button" className="quiet-button" disabled={disabled} onClick={async () => {
        const operation = captureUndo;
        let changed = false;
        const saved = await state.commitTransform((latest) => {
          const next = operation.undo(latest);
          changed = next !== latest;
          return changed ? recordCourseDates(next, latest) : latest;
        });
        if (saved) {
          setCaptureUndo((current) => current === operation ? undefined : current);
          setToast(changed ? '已撤销快速录入' : '记录已变化，无法安全撤销');
        }
      }}>撤销录入</button>
    </div>}
    {toast && <div className={'workspace-toast' + (captureUndo ? ' is-stacked' : '')} role="status" aria-live="polite">{toast}</div>}
    {focusCompleted && <FocusCompleteBar timer={focusCompleted} disabled={disabled} canStart={workspace.home.timer.deadline === null}
      hasTask={focusCompleted.mode === 'focus' && !!workspace.courses.find(({ id }) => id === focusCompleted.courseId)
        ?.tasks.some(({ id, status }) => id === focusCompleted.taskId && status !== 'done')}
      close={() => setFocusCompleted(undefined)}
      start={(mode, seconds) => {
        const sessionId = `fs_${crypto.randomUUID()}`;
        return updateHome((latest) => {
          if (latest.timer.deadline !== null) return latest;
          const durationSeconds = seconds ?? resolveFocusDurations(latest.focusSettings)[mode];
          return { ...latest, timer: { ...latest.timer, mode, seconds: durationSeconds, durationSeconds,
            sessionId, deadline: Date.now() + durationSeconds * 1000 } };
        });
      }}
      finishTask={() => state.commitTransform((latest) => {
        const course = latest.courses.find(({ id }) => id === focusCompleted.courseId);
        if (!course || !course.tasks.some(({ id, status }) => id === focusCompleted.taskId && status !== 'done')) return latest;
        return replaceCourse(latest, { ...course, tasks: course.tasks.map((task) => task.id === focusCompleted.taskId
          ? { ...task, status: 'done' } : task) });
      })}
      addReview={(title) => {
        const record = { id: crypto.randomUUID(), kind: 'mistake' as const, title, date: localDay(new Date()),
          ...(focusCompleted.courseId ? { courseId: focusCompleted.courseId } : {}) };
        return updateHome(latest => appendReview(latest, record));
      }} />}
  </div>;
}
