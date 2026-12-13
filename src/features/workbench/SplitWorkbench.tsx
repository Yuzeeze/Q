import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, Columns2, LayoutDashboard, Maximize2, Sparkles, Square } from 'lucide-react';
import type { AiPreferences, AiProviderPublic, SourceAnchor } from '../../../shared/ai.ts';
import type { RootGrant } from '../../../shared/files.ts';
import { courseResources } from '../../../shared/workspace.ts';
import type { Course, PdfPosition } from '../../../shared/workspace.ts';
import { NewNoteDialog } from '../resources/FileLibrary.tsx';
import { AiDrawer } from '../ai/AiDrawer.tsx';
import type { NoteBridge } from '../notes/NoteViewer.tsx';
import { WebLecturePane } from './WebLecturePane.tsx';
import { formatSeconds, tabKey } from './types.ts';
import type { DocumentContextSnapshot, InlineAskAction, WorkbenchTab } from './types.ts';

const NoteViewer = lazy(() => import('../notes/NoteViewer.tsx'));
const PdfViewer = lazy(() => import('../pdf/PdfViewer.tsx'));

export type WorkbenchMode = 'dashboard' | 'split' | 'focus';

export function SplitWorkbench({
  course, roots, pdfPositions, aiPrefs, providers,
  mode, zen, leftTabs, rightTabs, activeLeftId, activeRightId,
  onModeChange, onZenToggle, onSelectLeft, onSelectRight, onCloseTab, onSwapPanes,
  onOpenTab, onOpenAnchor, onRememberPdf, onSaveCourse, onOpenAiSettings,
}: {
  course: Course;
  roots: RootGrant[];
  pdfPositions: PdfPosition[];
  aiPrefs: AiPreferences;
  providers: AiProviderPublic[];
  mode: WorkbenchMode;
  zen: boolean;
  leftTabs: WorkbenchTab[];
  rightTabs: WorkbenchTab[];
  activeLeftId?: string;
  activeRightId?: string;
  onModeChange: (mode: WorkbenchMode) => void;
  onZenToggle: () => void;
  onSelectLeft: (id: string) => void;
  onSelectRight: (id: string) => void;
  onCloseTab: (side: 'left' | 'right', id: string) => void;
  onSwapPanes: () => void;
  onOpenTab: (tab: WorkbenchTab, side: 'left' | 'right') => void;
  onOpenAnchor: (anchor: SourceAnchor) => void;
  onRememberPdf: (rootId: string, path: string, page: number, zoom?: number) => Promise<boolean>;
  onSaveCourse: (next: Course) => Promise<boolean>;
  onOpenAiSettings: () => void;
}) {
  const [ratio, setRatio] = useState(() => {
    const saved = Number(window.localStorage.getItem('mlw-split-ratio'));
    return Number.isFinite(saved) && saved >= 30 && saved <= 70 ? saved : 52;
  });
  const [activeContext, setActiveContext] = useState<DocumentContextSnapshot>();
  const [pendingAsk, setPendingAsk] = useState<InlineAskAction>();
  const [creatingNote, setCreatingNote] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const leftNoteBridge = useRef<NoteBridge>(undefined);
  const rightNoteBridge = useRef<NoteBridge>(undefined);

  const activeLeft = leftTabs.find((tab) => tab.id === activeLeftId) ?? leftTabs[0];
  const activeRight = activeRightId === 'ai' ? undefined : (rightTabs.find((tab) => tab.id === activeRightId) ?? rightTabs[0]);
  const showAiRight = activeRightId === 'ai' || (!activeRight && rightTabs.length === 0);

  const getWritableNoteBridge = useCallback(() => {
    if (activeRight?.kind === 'markdown' && rightNoteBridge.current) return rightNoteBridge.current;
    if (activeLeft?.kind === 'markdown' && leftNoteBridge.current) return leftNoteBridge.current;
    return undefined;
  }, [activeRight?.kind, activeLeft?.kind]);

  const handleAddReview = useCallback((prompt: string, anchor: SourceAnchor | null, notes = '') => {
    const clean = prompt.trim();
    if (!clean) return;
    const nextItem = { id: crypto.randomUUID(), prompt: clean.slice(0, 500), notes: notes.slice(0, 2000), mastered: false, anchor };
    void onSaveCourse({
      ...course,
      study: { ...course.study, reviewItems: [...course.study.reviewItems.slice(-199), nextItem] },
    });
  }, [course, onSaveCourse]);

  const handleInlineAsk = useCallback((action: InlineAskAction) => {
    setActiveContext(action.context);
    setPendingAsk(action);
    onModeChange('split');
    onSelectRight('ai');
  }, [onModeChange, onSelectRight]);

  const handleSeekVideo = useCallback((seconds: number) => {
    const videoTab = leftTabs.find((tab) => tab.kind === 'video' || tab.kind === 'web')
      ?? rightTabs.find((tab) => tab.kind === 'video' || tab.kind === 'web');
    if (!videoTab) return;
    const side = leftTabs.includes(videoTab) ? 'left' : 'right';
    onOpenTab({ ...videoTab, jumpTime: seconds, jumpNonce: Date.now() }, side);
  }, [leftTabs, rightTabs, onOpenTab]);

  useEffect(() => {
    window.localStorage.setItem('mlw-split-ratio', String(ratio));
  }, [ratio]);

  function startResize(event: React.PointerEvent<HTMLDivElement>) {
    const box = containerRef.current?.getBoundingClientRect();
    if (!box) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const onMove = (moveEvent: PointerEvent) => {
      const percent = ((moveEvent.clientX - box.left) / box.width) * 100;
      setRatio(Math.max(30, Math.min(70, Math.round(percent * 10) / 10)));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function renderDocument(tab: WorkbenchTab, side: 'left' | 'right') {
    const otherSide = side === 'left' ? 'right' : 'left';
    if (tab.kind === 'pdf') {
      const saved = pdfPositions.find((pos) => pos.rootId === tab.rootId && pos.path === tab.path);
      return <Suspense fallback={<p role="status" className="pane-loading">正在加载 PDF 阅读器…</p>}>
        <PdfViewer
          key={tab.rootId + '/' + tab.path}
          embedded
          location={{ rootId: tab.rootId, path: tab.path }}
          title={tab.title}
          lastPage={tab.jumpPage ?? saved?.page ?? 1}
          lastZoom={saved?.zoom}
          jumpPage={tab.jumpPage}
          jumpNonce={tab.jumpNonce}
          remember={(page, zoom) => onRememberPdf(tab.rootId, tab.path, page, zoom)}
          close={() => onCloseTab(side, tab.id)}
          aiPrefs={aiPrefs}
          hasProvider={providers.length > 0}
          onContextChange={setActiveContext}
          onAsk={handleInlineAsk}
          onAddReview={(prompt, anchor) => handleAddReview(prompt, anchor)}
        />
      </Suspense>;
    }
    if (tab.kind === 'markdown') {
      return <Suspense fallback={<p role="status" className="pane-loading">正在加载 Markdown 编辑器…</p>}>
        <NoteViewer
          key={tab.rootId + '/' + tab.path}
          embedded
          location={{ rootId: tab.rootId, path: tab.path }}
          title={tab.title}
          jumpLine={tab.jumpLine}
          jumpNonce={tab.jumpNonce}
          close={() => onCloseTab(side, tab.id)}
          aiPrefs={aiPrefs}
          hasProvider={providers.length > 0}
          onContextChange={setActiveContext}
          onAsk={handleInlineAsk}
          onAddReview={(prompt, anchor) => handleAddReview(prompt, anchor)}
          onSeekTime={handleSeekVideo}
          bridgeRef={side === 'left' ? leftNoteBridge : rightNoteBridge}
          onOpenLinkedFile={(target) => {
            onModeChange('split');
            onOpenTab({ id: tabKey(target), ...target }, otherSide);
          }}
        />
      </Suspense>;
    }
    return <WebLecturePane
      key={tab.id}
      kind={tab.kind}
      title={tab.title}
      url={tab.kind === 'web' ? tab.url : undefined}
      location={tab.kind === 'video' ? { rootId: tab.rootId, path: tab.path } : undefined}
      jumpTime={tab.jumpTime}
      jumpNonce={tab.jumpNonce}
      canCaptureToNote={!!getWritableNoteBridge()}
      onInsertTimestamp={(seconds) => {
        const bridge = getWritableNoteBridge();
        if (bridge) bridge.insertAtCursor('[' + formatSeconds(seconds) + '] ');
      }}
      onCaptureFrame={async (dataBase64, seconds) => {
        const bridge = getWritableNoteBridge();
        if (bridge) await bridge.uploadAndInsertImage('image/png', dataBase64, '[' + formatSeconds(seconds) + ']');
      }}
      onClose={() => onCloseTab(side, tab.id)}
    />;
  }

  const writableRoots = roots.filter((root) => root.writable);
  const quickFiles = courseResources(course).filter((item) => item.kind === 'markdown' || item.kind === 'pdf' || item.kind === 'video');

  return <section className="split-workbench" aria-label="课程分屏工作区">
    <div className="workbench-bar">
      <div className="row">
        <button type="button" className="quiet-button" onClick={() => onModeChange('dashboard')}>
          <LayoutDashboard className="tool-icon" aria-hidden="true" />返回仪表盘
        </button>
        <div className="segmented" role="group" aria-label="分屏视图模式">
          <button type="button" aria-pressed={mode === 'split'} onClick={() => onModeChange('split')}>
            <Columns2 className="tool-icon" aria-hidden="true" />双栏分屏
          </button>
          <button type="button" aria-pressed={mode === 'focus'} onClick={() => onModeChange('focus')}>
            <Square className="tool-icon" aria-hidden="true" />单栏专注
          </button>
        </div>
        <button type="button" className="quiet-button" aria-pressed={zen} onClick={onZenToggle}>
          <Maximize2 className="tool-icon" aria-hidden="true" />{zen ? '退出沉浸' : 'Zen 沉浸'}
        </button>
      </div>
      <div className="row">
        {writableRoots.length > 0 && (
          <button type="button" className="quiet-button" onClick={() => setCreatingNote(true)}>+ 新建笔记</button>
        )}
        {mode === 'split' && leftTabs.length > 0 && rightTabs.length > 0 && (
          <button type="button" className="quiet-button" onClick={onSwapPanes} title="交换左右栏">
            <ArrowLeftRight className="tool-icon" aria-hidden="true" />交换左右
          </button>
        )}
        <button type="button" className={mode === 'split' && showAiRight ? 'primary' : 'quiet-button'} onClick={() => {
          onModeChange('split');
          onSelectRight('ai');
        }}>
          <Sparkles className="tool-icon" aria-hidden="true" />AI 助教
        </button>
      </div>
    </div>

    <div ref={containerRef} className={'split-panes' + (mode === 'focus' ? ' single-pane' : '')}
      style={mode === 'split' ? { gridTemplateColumns: `minmax(280px, ${ratio}%) 8px minmax(280px, 1fr)` } : undefined}>
      <div className="workbench-pane">
        {leftTabs.length > 0 && <div className="workbench-tabs" role="tablist" aria-label="主栏文档">
          {leftTabs.map((tab) => (
            <div key={tab.id} className="workbench-tab" data-active={activeLeft?.id === tab.id}>
              <button type="button" role="tab" aria-selected={activeLeft?.id === tab.id} onClick={() => onSelectLeft(tab.id)}>
                {tab.title}
              </button>
              <button type="button" className="tab-close" aria-label={'关闭 ' + tab.title} onClick={() => onCloseTab('left', tab.id)}>×</button>
            </div>
          ))}
        </div>}
        <div className="workbench-pane-body">
          {activeLeft ? renderDocument(activeLeft, 'left') : (
            <div className="pane-empty">
              <h3>打开学习材料</h3>
              <p className="muted">从课程仪表盘打开教材 PDF、课程视频、讲义或 Markdown 笔记，也可以直接从下方快速打开：</p>
              <div className="row">
                {quickFiles.slice(0, 6).map((item) => (
                  <button key={item.id} type="button" onClick={() => onOpenTab({
                    id: tabKey(item), kind: item.kind, rootId: item.rootId, path: item.path, title: item.title,
                  }, 'left')}>{item.title}</button>
                ))}
                {writableRoots.length > 0 && <button type="button" className="primary" onClick={() => setCreatingNote(true)}>新建笔记</button>}
              </div>
            </div>
          )}
        </div>
      </div>

      {mode === 'split' && <>
        <div
          className="split-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整左右分屏比例"
          aria-valuenow={Math.round(ratio)}
          aria-valuemin={30}
          aria-valuemax={70}
          tabIndex={0}
          onPointerDown={startResize}
          onDoubleClick={() => setRatio(52)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') { event.preventDefault(); setRatio((value) => Math.max(30, value - 2)); }
            if (event.key === 'ArrowRight') { event.preventDefault(); setRatio((value) => Math.min(70, value + 2)); }
          }}
        />
        <div className="workbench-pane">
          <div className="workbench-tabs" role="tablist" aria-label="伴学栏">
            {rightTabs.map((tab) => (
              <div key={tab.id} className="workbench-tab" data-active={!showAiRight && activeRight?.id === tab.id}>
                <button type="button" role="tab" aria-selected={!showAiRight && activeRight?.id === tab.id} onClick={() => onSelectRight(tab.id)}>
                  {tab.title}
                </button>
                <button type="button" className="tab-close" aria-label={'关闭 ' + tab.title} onClick={() => onCloseTab('right', tab.id)}>×</button>
              </div>
            ))}
            <div className="workbench-tab" data-active={showAiRight}>
              <button type="button" role="tab" aria-selected={showAiRight} onClick={() => onSelectRight('ai')}>
                <Sparkles className="tool-icon" aria-hidden="true" />AI 助教
              </button>
            </div>
          </div>
          <div className="workbench-pane-body">
            {showAiRight ? (
              <AiDrawer
                course={course}
                aiPrefs={aiPrefs}
                providers={providers}
                activeContext={activeContext}
                pendingAsk={pendingAsk}
                onClearPendingAsk={() => setPendingAsk(undefined)}
                canAppendNote={!!getWritableNoteBridge()}
                onAppendNote={(text) => getWritableNoteBridge()?.appendMarkdown(text)}
                onAddReview={handleAddReview}
                onOpenAnchor={onOpenAnchor}
                onSaveCourseRole={(aiRole) => onSaveCourse({ ...course, aiRole })}
                onOpenSettings={onOpenAiSettings}
              />
            ) : activeRight ? renderDocument(activeRight, 'right') : null}
          </div>
        </div>
      </>}
    </div>

    {creatingNote && writableRoots[0] && (
      <NewNoteDialog
        rootId={writableRoots[0].id}
        folder=""
        courseName={course.name}
        close={() => setCreatingNote(false)}
        created={(path) => {
          const tab: WorkbenchTab = {
            id: tabKey({ kind: 'markdown', rootId: writableRoots[0].id, path }),
            kind: 'markdown',
            rootId: writableRoots[0].id,
            path,
            title: path.split('/').at(-1) ?? path,
          };
          onModeChange('split');
          onOpenTab(tab, leftTabs.length > 0 ? 'right' : 'left');
        }}
      />
    )}
  </section>;
}
