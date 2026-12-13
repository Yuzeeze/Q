import { useCallback, useEffect, useRef, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Archive, ArrowDown, ArrowUp, ChevronDown, Columns2, Pencil, Sparkles } from 'lucide-react';
import type { Layout } from 'react-grid-layout';
import type { AiPreferences, AiProviderPublic, SourceAnchor } from '../../../shared/ai.ts';
import { courseResources, firstFreePosition, overlaps } from '../../../shared/workspace.ts';
import type { Course, PdfPosition, Widget } from '../../../shared/workspace.ts';
import { message } from '../../services/api.ts';
import { followInCurrentPage, routeHref } from '../../services/navigation.ts';
import type { ActionContext, LocalResource, OpenFileOptions, WebResource } from '../../services/actionRouter.tsx';
import { WidgetForm } from '../../widgets/WidgetForm.tsx';
import { WidgetGrid } from '../../widgets/WidgetGrid.tsx';
import { WidgetLibrary } from '../../widgets/WidgetLibrary.tsx';
import { reflowWidgets } from '../../widgets/reflowWidgets.ts';
import { widgetChoices, widgetSize } from '../../widgets/registry.tsx';
import { SplitWorkbench } from '../workbench/SplitWorkbench.tsx';
import type { WorkbenchMode } from '../workbench/SplitWorkbench.tsx';
import { tabKey } from '../workbench/types.ts';
import type { WorkbenchTab } from '../workbench/types.ts';
import type { LayoutDraft } from './layoutDrafts.ts';
import { sameWidgets } from './layoutDrafts.ts';

export function CoursePage({
  course, disabled, context, saveCourse, editCourse, shiftCourse, archive, canMoveUp, canMoveDown, showHome,
  draft, startLayout, editLayout, undoLayout, closeLayout,
  pdfPositions, aiPrefs, aiProviders, rememberPdf, openAiSettings, zen, onZenChange,
}: {
  course: Course;
  disabled: boolean;
  context: ActionContext;
  saveCourse: (course: Course) => Promise<boolean>;
  editCourse: () => void;
  shiftCourse: (shift: -1 | 1) => void;
  archive: () => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
  showHome: () => void;
  draft?: LayoutDraft;
  startLayout: () => void;
  editLayout: (widgets: Widget[]) => void;
  undoLayout: () => void;
  closeLayout: () => void;
  pdfPositions: PdfPosition[];
  aiPrefs: AiPreferences;
  aiProviders: AiProviderPublic[];
  rememberPdf: (rootId: string, path: string, page: number, zoom?: number) => Promise<boolean>;
  openAiSettings: () => void;
  zen: boolean;
  onZenChange: (zen: boolean) => void;
}) {
  const [library, setLibrary] = useState(false);
  const [config, setConfig] = useState<Widget>();
  const [error, setError] = useState('');
  const [wbMode, setWbMode] = useState<WorkbenchMode>('dashboard');
  const [leftTabs, setLeftTabs] = useState<WorkbenchTab[]>([]);
  const [rightTabs, setRightTabs] = useState<WorkbenchTab[]>([]);
  const [activeLeftId, setActiveLeftId] = useState<string>();
  const [activeRightId, setActiveRightId] = useState<string>();

  const managementTrigger = useRef<HTMLButtonElement>(null);
  const editAfterMenu = useRef(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const choices = widgetChoices(context.plugins);
  const editing = !!draft;
  const widgets = draft?.widgets ?? course.widgets;
  const dirty = !!draft && !sameWidgets(draft.original, draft.widgets);
  const stale = !!draft && !sameWidgets(draft.original, course.widgets) && !sameWidgets(draft.widgets, course.widgets);

  useEffect(() => {
    if (draft && dirty && !disabled && sameWidgets(draft.widgets, course.widgets)) closeLayout();
  }, [draft, dirty, disabled, course.widgets, closeLayout]);

  useEffect(() => {
    if (wbMode === 'dashboard' && zen) onZenChange(false);
  }, [wbMode, zen, onZenChange]);

  const openTab = useCallback((tab: WorkbenchTab, side: 'left' | 'right') => {
    if (side === 'left') {
      setLeftTabs((previous) => {
        const exists = previous.some((entry) => entry.id === tab.id);
        return exists ? previous.map((entry) => entry.id === tab.id ? { ...entry, ...tab } : entry) : [...previous, tab];
      });
      setActiveLeftId(tab.id);
    } else {
      setRightTabs((previous) => {
        const exists = previous.some((entry) => entry.id === tab.id);
        return exists ? previous.map((entry) => entry.id === tab.id ? { ...entry, ...tab } : entry) : [...previous, tab];
      });
      setActiveRightId(tab.id);
    }
    setWbMode((current) => current === 'dashboard' ? 'split' : current);
  }, []);

  const openFile = useCallback((file: LocalResource, options?: OpenFileOptions) => {
    const id = tabKey(file);
    const tab: WorkbenchTab = file.kind === 'pdf'
      ? { id, kind: 'pdf', rootId: file.rootId, path: file.path, title: file.title, jumpPage: options?.page, jumpNonce: options?.page ? Date.now() : undefined }
      : file.kind === 'markdown'
        ? { id, kind: 'markdown', rootId: file.rootId, path: file.path, title: file.title, jumpLine: options?.line, jumpNonce: options?.line ? Date.now() : undefined }
        : { id, kind: 'video', rootId: file.rootId, path: file.path, title: file.title };
    const preferredSide = options?.side
      ?? (leftTabs.length === 0 ? 'left'
        : (file.kind === 'markdown' && leftTabs.some((entry) => entry.kind !== 'markdown') ? 'right' : 'left'));
    openTab(tab, preferredSide);
  }, [leftTabs, openTab]);

  const openWebSplit = useCallback((item: WebResource, side: 'left' | 'right' = 'left') => {
    openTab({ id: tabKey({ kind: 'web', url: item.url }), kind: 'web', url: item.url, title: item.title }, side);
  }, [openTab]);

  const openAnchor = useCallback((anchor: SourceAnchor) => {
    if (anchor.kind === 'pdf') {
      openFile({ id: 'anchor-pdf', kind: 'pdf', rootId: anchor.rootId, path: anchor.path, title: anchor.title, icon: '' },
        { side: 'left', page: anchor.page });
    } else {
      openFile({ id: 'anchor-md', kind: 'markdown', rootId: anchor.rootId, path: anchor.path, title: anchor.title, icon: '' },
        { side: 'left', line: anchor.line });
    }
  }, [openFile]);

  const closeTab = useCallback((side: 'left' | 'right', id: string) => {
    if (side === 'left') {
      const remaining = leftTabs.filter((entry) => entry.id !== id);
      setLeftTabs(remaining);
      if (activeLeftId === id) setActiveLeftId(remaining.at(-1)?.id);
      if (remaining.length === 0 && rightTabs.length === 0) {
        setWbMode('dashboard');
        onZenChange(false);
      }
    } else {
      const remaining = rightTabs.filter((entry) => entry.id !== id);
      setRightTabs(remaining);
      if (activeRightId === id) setActiveRightId(remaining.at(-1)?.id ?? 'ai');
      if (remaining.length === 0 && leftTabs.length === 0) {
        setWbMode('dashboard');
        onZenChange(false);
      }
    }
  }, [leftTabs, rightTabs, activeLeftId, activeRightId, onZenChange]);

  const swapPanes = useCallback(() => {
    setLeftTabs(rightTabs);
    setRightTabs(leftTabs);
    setActiveLeftId(activeRightId === 'ai' ? rightTabs[0]?.id : activeRightId);
    setActiveRightId(activeLeftId ?? 'ai');
  }, [leftTabs, rightTabs, activeLeftId, activeRightId]);

  const courseContext: ActionContext = {
    ...context,
    openFile,
    openWebSplit,
    openAnchor,
  };

  function saveWidgets(nextWidgets: Widget[]) {
    const next = { ...course, widgets: nextWidgets };
    const ids = new Set(courseResources(next).map(({ id }) => id));
    return saveCourse({
      ...next,
      tasks: next.tasks.map((task) => task.resourceId && !ids.has(task.resourceId) ? { ...task, resourceId: null } : task),
    });
  }

  function finish() {
    closeLayout();
    setError('');
    requestAnimationFrame(() => editButton.current?.focus({ preventScroll: true }));
  }

  function edit(action: () => Widget[]) {
    setError('');
    try { editLayout(action()); }
    catch (failure) { setError(message(failure)); }
  }

  function applyPositions(layout: Layout) {
    if (!editing) return;
    const positions = new Map(layout.map(({ i, x, y, w, h }) => [i, { x, y, w, h }]));
    editLayout(widgets.map((widget) => {
      const next = positions.get(widget.id);
      if (!next) return widget;
      const { x, y, w, h } = widget.layout;
      return next.x === x && next.y === y && next.w === w && next.h === h ? widget : { ...widget, layout: next };
    }));
  }

  function openConfig(choice: typeof choices[number]) {
    setLibrary(false);
    try {
      const { w, h } = choice.size;
      const layout = firstFreePosition(w, h, widgets.filter((entry) => entry.enabled).map((entry) => entry.layout));
      setConfig(choice.create({ id: crypto.randomUUID(), courseId: course.id, enabled: true, title: choice.label, layout }));
    } catch (failure) {
      setError(message(failure));
    }
  }

  const openTabCount = leftTabs.length + rightTabs.length;

  return <div className={'course-view' + (wbMode !== 'dashboard' ? ' course-view-workbench' : '')}>
    {!zen && <header className="course-header">
      <div className="course-intro">
        <nav aria-label="当前位置" className="course-breadcrumb">
          <a href={routeHref({ page: 'home' })} onClick={(event) => { if (followInCurrentPage(event)) showHome(); }}>首页</a>
          {(course.navigationPath.length ? course.navigationPath : ['课程']).map((name, index) => <span key={index}>{name}</span>)}
        </nav>
        <h1>{course.name}</h1>
        {course.description && wbMode === 'dashboard' && <p className="preserve-lines">{course.description}</p>}
      </div>
      {!editing && wbMode === 'dashboard' && <div className="row course-actions">
        <button type="button" className="quiet-button" onClick={() => setWbMode('split')}>
          <Columns2 className="tool-icon" aria-hidden="true" />{openTabCount > 0 ? '回到分屏 (' + openTabCount + ')' : '分屏伴学'}
        </button>
        <button type="button" className="quiet-button" onClick={() => { setActiveRightId('ai'); setWbMode('split'); }}>
          <Sparkles className="tool-icon" aria-hidden="true" />AI 助教
        </button>
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger asChild>
            <button ref={managementTrigger} type="button" className="course-management-trigger">
              课程管理<ChevronDown className="tool-icon" aria-hidden="true" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="course-management-actions" align="end" sideOffset={6} collisionPadding={8}
              hideWhenDetached loop onCloseAutoFocus={(event) => {
                if (!editAfterMenu.current) return;
                editAfterMenu.current = false;
                const trigger = managementTrigger.current;
                if (!trigger) return;
                event.preventDefault();
                trigger.focus({ preventScroll: true });
                editCourse();
              }}>
              <DropdownMenu.Item className="course-management-item" disabled={disabled}
                onSelect={() => { editAfterMenu.current = true; }}>
                <Pencil className="tool-icon" aria-hidden="true" />编辑课程
              </DropdownMenu.Item>
              <DropdownMenu.Item className="course-management-item" disabled={!canMoveUp || disabled}
                onSelect={() => shiftCourse(-1)}>
                <ArrowUp className="tool-icon" aria-hidden="true" />课程上移
              </DropdownMenu.Item>
              <DropdownMenu.Item className="course-management-item" disabled={!canMoveDown || disabled}
                onSelect={() => shiftCourse(1)}>
                <ArrowDown className="tool-icon" aria-hidden="true" />课程下移
              </DropdownMenu.Item>
              <DropdownMenu.Item className="course-management-item danger-button" disabled={disabled} onSelect={archive}>
                <Archive className="tool-icon" aria-hidden="true" />归档
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
        <button type="button" ref={editButton} disabled={disabled} className="primary" onClick={() => {
          startLayout();
          requestAnimationFrame(() => addButton.current?.focus({ preventScroll: true }));
        }}>编辑布局</button>
      </div>}
    </header>}

    {wbMode !== 'dashboard' ? (
      <SplitWorkbench
        course={course}
        roots={context.roots}
        pdfPositions={pdfPositions}
        aiPrefs={aiPrefs}
        providers={aiProviders}
        mode={wbMode}
        zen={zen}
        leftTabs={leftTabs}
        rightTabs={rightTabs}
        activeLeftId={activeLeftId}
        activeRightId={activeRightId}
        onModeChange={setWbMode}
        onZenToggle={() => onZenChange(!zen)}
        onSelectLeft={setActiveLeftId}
        onSelectRight={setActiveRightId}
        onCloseTab={closeTab}
        onSwapPanes={swapPanes}
        onOpenTab={openTab}
        onOpenAnchor={openAnchor}
        onRememberPdf={rememberPdf}
        onSaveCourse={saveCourse}
        onOpenAiSettings={openAiSettings}
      />
    ) : <>
      {draft && <section className="layout-toolbar" aria-label="布局编辑工具">
        <div className="layout-toolbar-info">
          <strong>布局编辑</strong>
          <small>{stale ? '课程组件有新版本，当前草稿无法覆盖。' : dirty ? '更改尚未保存' : '拖动卡片标题移动或换位 · Shift + 方向键调整尺寸'}</small>
        </div>
        <div className="row layout-toolbar-actions">
          <button type="button" ref={addButton} disabled={disabled || stale || widgets.length >= 40} onClick={() => setLibrary(true)}>添加组件</button>
          <button type="button" className="quiet-button" disabled={disabled || stale || !draft.history.length} onClick={undoLayout}>撤销</button>
          <button type="button" className="quiet-button" disabled={disabled || stale || !widgets.length} onClick={() => edit(() => {
            const reset: Widget[] = [];
            for (const widget of widgets) {
              const { w, h } = widgetSize(widget);
              const layout = firstFreePosition(w, h, reset.map((entry) => entry.layout));
              reset.push({ ...widget, layout });
            }
            return reset;
          })}>恢复默认布局</button>
          <button type="button" disabled={disabled} onClick={finish}>{dirty ? '放弃更改' : '退出编辑'}</button>
          <button type="button" className="primary" disabled={disabled || stale || !dirty} onClick={async () => {
            setError('');
            try { if (await saveWidgets(widgets)) finish(); }
            catch (failure) { setError(message(failure)); }
          }}>保存布局</button>
        </div>
      </section>}
      {error && <p role="alert" className="error">{error}</p>}
      <WidgetGrid widgets={widgets} editing={editing} disabled={disabled || stale} context={editing ? { ...courseContext, disabled: true } : courseContext}
        onLayout={applyPositions} configure={setConfig}
        savePluginState={(id, state) => saveWidgets(course.widgets.map((entry) => entry.id === id && entry.type === 'plugin'
          ? { ...entry, config: { ...entry.config, state } } : entry))}
        toggle={(widget) => edit(() => {
          const occupied = widgets.filter((entry) => entry.enabled && entry.id !== widget.id).map((entry) => entry.layout);
          const layout = !widget.enabled && occupied.some((entry) => overlaps(entry, widget.layout))
            ? firstFreePosition(widget.layout.w, widget.layout.h, occupied) : widget.layout;
          const next = widgets.map((entry) => entry.id === widget.id ? { ...widget, layout, enabled: !widget.enabled } : entry);
          return widget.enabled ? reflowWidgets(next) : next;
        })}
        remove={(widget) => edit(() => {
          const next = widgets.filter((entry) => entry.id !== widget.id);
          return widget.enabled ? reflowWidgets(next) : next;
        })}
      />
      {library && <WidgetLibrary choices={choices} select={openConfig} close={() => setLibrary(false)} />}
      {config && <WidgetForm key={config.id} initial={config} context={courseContext} close={() => setConfig(undefined)} save={(widget) => {
        const existing = widgets.some((entry) => entry.id === widget.id);
        editLayout(existing ? widgets.map((entry) => entry.id === widget.id ? widget : entry) : [...widgets, widget]);
      }} />}
    </>}
  </div>;
}
