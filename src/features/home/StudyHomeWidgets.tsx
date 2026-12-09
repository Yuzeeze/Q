import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Columns3, Hourglass, Link, Quote } from 'lucide-react';
import type { FileLocation, Resource } from '../../../shared/actions.ts';
import { localDay } from '../../../shared/home.ts';
import { homeWidgetCatalog } from '../../../shared/homeWidgets.ts';
import type { ShortcutsDisplay } from '../../../shared/homeWidgets.ts';
import { curatedQuotes, pickDailyQuote, pickNextRandomQuote } from '../../../shared/curatedQuotes.ts';
import type { Course, Task } from '../../../shared/workspace.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { ResourceEditor } from '../resources/ResourceEditor.tsx';
import { FilePicker } from '../resources/FileLibrary.tsx';
import { ResourceAction } from '../../services/actionRouter.tsx';
import { ApiError, isPagesDemo, message } from '../../services/api.ts';
import { createMarkdownTask, loadMarkdownTasks, renameMarkdownTask, toggleMarkdownTask } from '../../services/fileApi.ts';
import type { MarkdownTaskItem } from '../../../server/markdownTasks.ts';
import { useRootWatch } from '../../services/watchClient.ts';
import { CourseSelect, HomeWidgetFrame, WidgetSettings } from './HomeWidgetFrame.tsx';
import type { HomeWidgetContext } from './HomeWidgetFrame.tsx';
import { useHomeNote } from './homeNotes.ts';

export function ShortcutsCard({ context }: { context: HomeWidgetContext }) {
  const { title } = homeWidgetCatalog.shortcuts;
  const items = context.getConfig('shortcuts') ?? [];
  const display = context.shortcutsDisplay;
  const grid = display?.view === 'grid';
  return <HomeWidgetFrame title={title} icon={Link} disabled={context.disabled}
    settings={(close) => <WidgetSettings title={title} initial={{ items, display }} close={close}
      save={(value) => context.saveShortcuts(value.items, value.display)}
      fields={(draft, change) => <>
        <div className="row">
          <label>快捷入口布局<select value={draft.display?.view ?? 'list'} onChange={(event) =>
            change({ ...draft, display: { ...draft.display, view: event.target.value === 'grid' ? 'grid' : 'list' } })}>
            <option value="list">列表</option><option value="grid">磁贴</option>
          </select></label>
          {draft.display?.view === 'grid' && <label>磁贴列数<select value={draft.display.columns ?? 2} onChange={(event) =>
            change({ ...draft, display: { ...draft.display, columns: Number(event.target.value) as ShortcutsDisplay['columns'] } })}>
            {[1, 2, 3, 4].map((columns) => <option key={columns} value={columns}>{columns} 列</option>)}
          </select></label>}
        </div>
        <ResourceEditor items={draft.items} change={(items) => change({ ...draft, items })} courses={context.courses}
          roots={context.roots} updateRoots={context.updateRoots} />
      </>} />}>
    {items.length ? <ul className="resources home-widget-list home-shortcuts-list" data-layout={grid ? 'grid' : 'list'}
      style={grid ? { '--shortcut-columns': display?.columns ?? 2 } as CSSProperties : undefined}>{items.map((item) =>
      <li key={item.id}><ResourceAction item={item} context={context} /></li>)}</ul>
      : <p className="muted">在卡片设置中添加常用入口。</p>}
  </HomeWidgetFrame>;
}

function calendarDays(a: string, b: string) {
  return Math.round((Date.parse(a) - Date.parse(b)) / 86400000);
}

export function CountdownCard({ context }: { context: HomeWidgetContext }) {
  const { title } = homeWidgetCatalog.countdown;
  const config = context.getConfig('countdown') ?? { title: '学习目标', date: '', elapsed: false };
  const delta = config.date ? calendarDays(config.date, localDay(context.now)) : 0;
  const label = delta === 0 ? '就是今天' : delta > 0 ? '还有' : '已过去';
  return <HomeWidgetFrame title={title} icon={Hourglass} disabled={context.disabled}
    settings={(close) => <WidgetSettings title={title} initial={config} close={close}
      save={(value) => context.save('countdown', value)} fields={(draft, change) => <>
        <label>目标名称<input required maxLength={120} value={draft.title} onChange={(event) => change({ ...draft, title: event.target.value })} /></label>
        <label>目标日期<input required type="date" value={draft.date} onChange={(event) => change({ ...draft, date: event.target.value })} /></label>
        <label>类型<select value={draft.elapsed ? 'elapsed' : 'target'} onChange={(event) => change({ ...draft, elapsed: event.target.value === 'elapsed' })}>
          <option value="target">倒计时</option><option value="elapsed">纪念日</option>
        </select></label>
      </>} />}>
    {config.date ? <div className="home-countdown"><strong>{config.title}</strong>
      <div><span>{label}</span>{delta !== 0 && <> <b>{Math.abs(delta)}</b> 天</>}</div>
      <time className="muted" dateTime={config.date}>{config.date} · {config.elapsed ? '纪念日' : '目标日'}</time></div>
      : <p className="muted">在卡片设置中选择日期。</p>}
  </HomeWidgetFrame>;
}

export function NoteLocationFields({ location, change, context }: {
  location?: FileLocation; change: (value?: FileLocation) => void; context: HomeWidgetContext;
}) {
  const item: Extract<Resource, { kind: 'markdown' }> = {
    kind: 'markdown', title: '', icon: '', id: 'home-source', rootId: location?.rootId ?? '', path: location?.path ?? '',
  };
  return <FilePicker item={item} roots={context.roots} updateRoots={context.updateRoots} update={(next) => {
    if (next.kind === 'markdown') change({ rootId: next.rootId, path: next.path });
  }} />;
}

export function QuoteCard({ context }: { context: HomeWidgetContext }) {
  const { title } = homeWidgetCatalog.quote;
  const config = context.getConfig('quote') ?? { text: '' };
  const { data, error } = useHomeNote(config.note);
  const quotes = useMemo(() => {
    const text = config.note ? data : config.text;
    if (!config.note && !text?.trim() && config.useBuiltin !== false) return curatedQuotes;
    return text?.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).map((line) => {
      const parts = /^(.*?)\s*(?:——|\|)\s*(.+)$/u.exec(line);
      return { text: parts?.[1].trim() || line, author: parts?.[2].trim() ?? '' };
    }) ?? [];
  }, [config.note, config.text, config.useBuiltin, data]);
  const date = localDay(context.now);
  const [override, setOverride] = useState<{ quotes: typeof quotes; date: string; index: number }>();
  useEffect(() => {
    if (config.mode !== 'random') return;
    const pick = pickNextRandomQuote(quotes, -1);
    if (pick) setOverride({ quotes, date, index: pick.index });
  }, [config.mode, quotes, date]);
  const daily = pickDailyQuote(quotes, date);
  const index = override?.quotes === quotes && override.date === date ? override.index : daily?.index;
  const quote = index === undefined ? undefined : quotes[index];
  return <HomeWidgetFrame title={title} icon={Quote} disabled={context.disabled}
    settings={(close) => <WidgetSettings title={title} initial={config} close={close}
      save={(value) => context.save('quote', value)} fields={(draft, change) => <>
        <label>自定义语录（每行一条）<textarea maxLength={8000} value={draft.text}
          onChange={(event) => change({ ...draft, text: event.target.value })} /></label>
        <label>轮换方式<select value={draft.mode ?? 'daily'} onChange={(event) =>
          change({ ...draft, mode: event.target.value === 'random' ? 'random' : 'daily' })}>
          <option value="daily">每日轮换</option><option value="random">随机</option>
        </select></label>
        <label className="check"><input type="checkbox" checked={draft.useBuiltin !== false}
          onChange={(event) => change({ ...draft, useBuiltin: event.target.checked })} />无自定义来源时使用精选语录</label>
        <fieldset className="resource-form"><legend>笔记来源（选填，优先使用）</legend>
          {draft.note ? <>
            <NoteLocationFields location={draft.note} context={context} change={(note) => change({ ...draft, note })} />
            <button type="button" onClick={() => change({ ...draft, note: undefined })}>清除笔记来源</button>
          </> : <button type="button" onClick={() => change({ ...draft, note: { rootId: '', path: '' } })}>选择语录笔记</button>}
        </fieldset>
      </>} />}>
    {error ? <p role="alert" className="error">{error}</p> : quote
      ? <><blockquote className="home-quote">{quote.text}{quote.author && <footer>—— <cite>{quote.author}</cite></footer>}</blockquote>
        {quotes.length > 1 && <button type="button" className="quiet-button" onClick={() => {
          const pick = pickNextRandomQuote(quotes, index ?? -1);
          if (pick) setOverride({ quotes, date, index: pick.index });
        }}>换一条</button>}</>
      : <p className="muted">{config.note && data === undefined ? '正在读取语录…' : '在卡片设置中输入语录，或选一本一行一条的笔记。'}</p>}
  </HomeWidgetFrame>;
}

const columns = { todo: '待办', doing: '进行中', done: '完成' } satisfies Record<Task['status'], string>;
const sortLabels = { dueAt: '按截止日期', title: '按标题', source: '按来源' } as const;
const taskCollator = new Intl.Collator('zh-CN', { numeric: true });

export function KanbanCard({ context }: { context: HomeWidgetContext }) {
  const { title } = homeWidgetCatalog.kanban;
  const config = context.getConfig('kanban') ?? { courseId: '', showDone: true };
  const scope = config.courseId ? context.courses.filter(({ id }) => id === config.courseId) : context.courses;
  const mode = isPagesDemo ? 'courses' : config.sourceMode ?? 'courses';
  const showMarkdown = mode !== 'courses';
  const directory = config.markdownDir;
  const drag = useRef<{ course: Course; task: Task } | { markdown: MarkdownTaskItem }>(null);
  const [target, setTarget] = useState<Task['status']>();
  const [draft, setDraft] = useState<{ courseId: string; task: Task }>();
  const [noteDraft, setNoteDraft] = useState<{ item?: MarkdownTaskItem; title: string; dueAt: string }>();
  const [noteItems, setNoteItems] = useState<MarkdownTaskItem[]>([]);
  const [scanError, setScanError] = useState('');
  const [limited, setLimited] = useState(false);
  const [scanKey, setScanKey] = useState(0);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [inline, setInline] = useState<{ id: string; title: string }>();
  const [quick, setQuick] = useState<Partial<Record<Task['status'], { title: string; destination: string }>>>({});
  const clickTimer = useRef<number>(undefined);
  const blocked = pending || context.disabled;
  const destinations = [
    ...(mode === 'markdown' ? [] : scope.filter(({ tasks }) => tasks.length < 300).map((course) =>
      ({ id: 'course:' + course.id, label: course.name, course }))),
    ...(showMarkdown && config.inboxFile && context.roots.some(({ id, writable }) => writable && id === config.inboxFile?.rootId)
      ? [{ id: 'markdown', label: 'Markdown', inbox: config.inboxFile }] : []),
  ];
  useEffect(() => () => window.clearTimeout(clickTimer.current), []);
  const excludes = JSON.stringify(config.excludeFolders ?? []);
  const rootId = directory?.rootId;
  const folder = directory?.folder;
  useRootWatch(showMarkdown ? rootId : undefined, folder ?? '', () => setScanKey((value) => value + 1));

  useEffect(() => {
    if (!showMarkdown || !rootId) {
      setNoteItems([]);
      setScanning(false);
      return;
    }
    const controller = new AbortController();
    setNoteItems([]);
    setLimited(false);
    setScanning(true);
    setScanError('');
    void loadMarkdownTasks({ rootId, folder, excludeFolders: JSON.parse(excludes) }, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setNoteItems(result.tasks);
      setLimited(result.limited);
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      setNoteItems([]);
      setLimited(false);
      setScanError(message(failure));
    }).finally(() => {
      if (!controller.signal.aborted) setScanning(false);
    });
    return () => controller.abort();
  }, [showMarkdown, rootId, folder, excludes, scanKey]);

  async function writeMarkdown(action: () => Promise<unknown>) {
    setError('');
    setPending(true);
    try {
      await action();
      setNoteDraft(undefined);
      setNoteItems([]);
      setScanKey((value) => value + 1);
      return true;
    } catch (failure) {
      setError(message(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        setInline(undefined);
        setNoteDraft(undefined);
        setNoteItems([]);
        setScanKey((value) => value + 1);
      }
      return false;
    } finally {
      setPending(false);
    }
  }

  async function update(course: Course, task: Task) {
    setError('');
    setPending(true);
    try {
      const tasks = course.tasks.some(({ id }) => id === task.id)
        ? course.tasks.map((item) => item.id === task.id ? task : item) : [...course.tasks, task];
      if (await context.saveCourse({ ...course, tasks })) {
        setDraft(undefined);
        return true;
      }
      setError('任务未能保存。');
    } catch (failure) {
      setError(message(failure));
    } finally {
      setPending(false);
    }
    return false;
  }

  function taskTitle(id: string, title: string, locked: boolean, limit: number, details: () => void,
    rename: (title: string) => Promise<boolean>) {
    const beginRename = () => {
      window.clearTimeout(clickTimer.current);
      setError('');
      setInline({ id, title });
    };
    if (inline?.id === id) return <form className="kanban-inline" onSubmit={async (event) => {
      event.preventDefault();
      const next = inline.title.trim();
      if (!next || blocked) return;
      if (next === title || await rename(next)) setInline(undefined);
    }}>
      <input autoFocus required maxLength={limit} aria-label={'重命名 ' + title} value={inline.title} disabled={blocked}
        onFocus={(event) => event.target.select()} onChange={(event) => setInline({ id, title: event.target.value })}
        onKeyDown={(event) => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) setInline(undefined); }} />
      <button type="submit" disabled={blocked}>保存</button>
      <button type="button" disabled={blocked} onClick={() => setInline(undefined)}>取消</button>
    </form>;
    return <div className="kanban-inline">
      <button type="button" className="quiet-button" disabled={locked} onClick={(event) => {
        window.clearTimeout(clickTimer.current);
        if (!event.detail) details();
        else if (event.detail === 1) clickTimer.current = window.setTimeout(details, 280);
      }} onDoubleClick={beginRename} onKeyDown={(event) => {
        if (event.key === 'F2') { event.preventDefault(); beginRename(); }
      }}>{title}</button>
      {!locked && <button type="button" className="quiet-button" aria-label={'原地改名 · ' + title} onClick={beginRename}>改名</button>}
    </div>;
  }

  return <HomeWidgetFrame title={title} icon={Columns3} disabled={context.disabled}
    settings={(close) => <WidgetSettings title={title} initial={config} close={close}
      save={(value) => context.save('kanban', value)} fields={(value, change) => <>
        <CourseSelect courses={context.courses} value={value.courseId} empty="所有课程" change={(courseId) => change({ ...value, courseId })} />
        {!isPagesDemo && <>
          <label>任务来源<select value={value.sourceMode ?? 'courses'} onChange={(event) =>
            change({ ...value, sourceMode: event.target.value as NonNullable<typeof value.sourceMode> })}>
            <option value="courses">课程任务</option><option value="markdown">Markdown 任务</option><option value="hybrid">课程与 Markdown</option>
          </select></label>
          {value.sourceMode && value.sourceMode !== 'courses' && <>
            <label>Markdown 授权目录<select value={value.markdownDir?.rootId ?? ''} onChange={(event) => {
              const rootId = event.target.value;
              change({ ...value, markdownDir: rootId ? { rootId, folder: '' } : undefined, inboxFile: undefined });
            }}>
              <option value="">选择已授权目录</option>
              {context.roots.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            </select></label>
            {value.markdownDir && <fieldset className="resource-form">
              <label>扫描子目录<input value={value.markdownDir.folder} onChange={(event) => {
                if (value.markdownDir) change({ ...value, markdownDir: { ...value.markdownDir, folder: event.target.value } });
              }} /></label>
              <label>排除子目录（每行一个）<textarea defaultValue={value.excludeFolders?.join('\n') ?? ''}
                onChange={(event) => change({ ...value, excludeFolders: event.target.value.split(/\r?\n/u).map((part) => part.trim()).filter(Boolean) })} /></label>
              <label>新任务笔记相对路径<input placeholder="例如 tasks.md" value={value.inboxFile?.path ?? ''} onChange={(event) => {
                if (value.markdownDir) change({ ...value, inboxFile: event.target.value
                  ? { rootId: value.markdownDir.rootId, path: event.target.value } : undefined });
              }} /></label>
            </fieldset>}
          </>}
        </>}
        <label className="check"><input type="checkbox" checked={value.showDone}
          onChange={(event) => change({ ...value, showDone: event.target.checked })} />显示已完成</label>
      </>} />}>
    <div className="home-widget-actions">{mode !== 'markdown' && <button type="button" disabled={blocked || !scope.some(({ tasks }) => tasks.length < 300)}
      onClick={() => {
        setError('');
        setDraft({ courseId: scope.length === 1 ? scope[0].id : '',
          task: { id: crypto.randomUUID(), title: '', notes: '', dueAt: '', status: 'todo', resourceId: null } });
      }}>新建看板任务</button>}
      {showMarkdown && <>
        <button type="button" disabled={blocked || !directory || scanning} onClick={() => { setNoteItems([]); setScanKey((value) => value + 1); }}>刷新 Markdown</button>
        <button type="button" disabled={blocked || !config.inboxFile || !context.roots.some(({ id, writable }) => writable && id === config.inboxFile?.rootId)}
          onClick={() => { setError(''); setNoteDraft({ title: '', dueAt: '' }); }}>新建 Markdown 任务</button>
      </>}
      <label>看板排序<select value={config.sortBy ?? 'source'} disabled={blocked}
        onChange={(event) => void context.save('kanban', { ...config, sortBy: event.target.value as keyof typeof sortLabels })}>
        {Object.entries(sortLabels).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
      </select></label>
    </div>
    {showMarkdown && !directory && <p className="muted">选择授权目录后可读取 Markdown 任务。</p>}
    {scanning && <p className="muted" role="status">正在读取 Markdown 任务…</p>}
    {limited && showMarkdown && <p className="muted">已达到扫描上限。可缩小扫描子目录。</p>}
    {scanError && showMarkdown && <p className="error" role="alert">{scanError}</p>}
    <div className="home-kanban">
      {(Object.keys(columns) as Task['status'][]).filter((status) => config.showDone || status !== 'done').map((status) => {
        const items = mode === 'markdown' ? [] : scope.flatMap((course) => course.tasks.filter((task) => task.status === status).map((task) => ({ course, task })));
        const notes = showMarkdown ? noteItems.filter((task) => task.status === status) : [];
        const label = config.columnTitles?.[status] ?? columns[status];
        return <section key={status} aria-label={label} data-drop={target === status ? '' : undefined}
          onDragOver={(event) => {
            if (drag.current && !blocked) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setTarget(status); }
          }}
          onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTarget(undefined); }}
          onDrop={(event) => {
            if (!drag.current || blocked) return;
            event.preventDefault();
            const dragged = drag.current;
            drag.current = null;
            setTarget(undefined);
            if ('markdown' in dragged) {
              if (dragged.markdown.status !== status) void writeMarkdown(() => toggleMarkdownTask(dragged.markdown, status));
            } else if (dragged.task.status !== status) void update(dragged.course, { ...dragged.task, status });
          }}>
          <h3>{label} <small>{items.length + notes.length}</small></h3>
          <ul className="plain-list">{[...items.map(({ course, task }) => ({ title: task.title, dueAt: task.dueAt, source: course.name,
            node: <li key={'course:' + course.id + ':' + task.id} draggable={!blocked && !inline}
            onDragStart={(event) => { drag.current = { course, task }; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', task.id); }}
            onDragEnd={() => { drag.current = null; setTarget(undefined); }}>
            {taskTitle('course:' + course.id + ':' + task.id, task.title, blocked, 120,
              () => { setError(''); setDraft({ courseId: course.id, task }); }, (title) => update(course, { ...task, title }))}
            <small className="muted">{course.name}{task.dueAt && ' · ' + task.dueAt}</small>
            <select aria-label={task.title + '看板状态'} value={task.status} disabled={blocked} onChange={(event) =>
              void update(course, { ...task, status: event.target.value as Task['status'] })}>
              {Object.entries(columns).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </li> })),
          ...notes.map((item) => ({ title: item.title, dueAt: item.dueAt || '', source: item.path,
            node: <li key={'markdown:' + item.id} draggable={!blocked && item.writable && !inline}
            onDragStart={(event) => { drag.current = { markdown: item }; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', item.id); }}
            onDragEnd={() => { drag.current = null; setTarget(undefined); }}>
            {taskTitle('markdown:' + item.id, item.title, blocked || !item.writable, 240,
              () => { setError(''); setNoteDraft({ item, title: item.title, dueAt: '' }); },
              (title) => writeMarkdown(() => renameMarkdownTask(item, title)))}
            <small className="muted">{item.path}{item.dueAt && ' · ' + item.dueAt}{!item.writable && ' · 只读'}</small>
            <select aria-label={item.title + '看板状态'} value={item.status} disabled={blocked || !item.writable}
              onChange={(event) => {
                const status = event.target.value as Task['status'];
                void writeMarkdown(() => toggleMarkdownTask(item, status));
              }}>
              {(Object.keys(columns) as Task['status'][]).map((value) => <option key={value} value={value}>{config.columnTitles?.[value] ?? columns[value]}</option>)}
            </select>
          </li> }))].sort((a, b) => {
            if (config.sortBy === 'dueAt') return (a.dueAt || '9999').localeCompare(b.dueAt || '9999');
            return config.sortBy === 'title' ? taskCollator.compare(a.title, b.title) : taskCollator.compare(a.source, b.source);
          }).map(({ node }) => node)}</ul>
          {!!destinations.length && <form className="kanban-inline" onSubmit={async (event) => {
            event.preventDefault();
            const title = quick[status]?.title.trim();
            const destination = destinations.find(({ id }) => id === (quick[status]?.destination || destinations[0].id));
            if (!title || !destination || blocked) return;
            const saved = 'course' in destination
              ? await update(destination.course, { id: crypto.randomUUID(), title, notes: '', dueAt: '', status, resourceId: null })
              : await writeMarkdown(() => createMarkdownTask({ ...destination.inbox, title, status }));
            if (saved) setQuick((current) => ({ ...current, [status]: { title: '', destination: destination.id } }));
          }}>
            {destinations.length > 1 && <select aria-label={label + '新任务来源'} value={quick[status]?.destination || destinations[0].id}
              disabled={blocked} onChange={(event) => setQuick({ ...quick, [status]: { title: quick[status]?.title ?? '', destination: event.target.value } })}>
              {destinations.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            </select>}
            <input required aria-label={label + '列内新建'} placeholder="输入标题，按 Enter" value={quick[status]?.title ?? ''} disabled={blocked}
              maxLength={(quick[status]?.destination || destinations[0].id) === 'markdown' ? 240 : 120}
              onChange={(event) => setQuick({ ...quick, [status]: { title: event.target.value, destination: quick[status]?.destination ?? '' } })} />
            <button type="submit" disabled={blocked || !quick[status]?.title.trim()}>添加</button>
          </form>}
        </section>;
      })}
    </div>
    {!draft && !noteDraft && error && <p role="alert" className="error">{error}</p>}
    {noteDraft && <Dialog title={noteDraft.item ? '重命名 Markdown 任务' : '新建 Markdown 任务'} onClose={() => { if (!pending) setNoteDraft(undefined); }}>
      <form className="form" onSubmit={(event) => {
        event.preventDefault();
        const title = noteDraft.title.trim();
        if (!title || blocked) return;
        const item = noteDraft.item;
        const inbox = config.inboxFile;
        if (item) void writeMarkdown(() => renameMarkdownTask(item, title));
        else if (inbox) void writeMarkdown(() => createMarkdownTask({ ...inbox, title, ...(noteDraft.dueAt ? { dueAt: noteDraft.dueAt } : {}) }));
      }}>
        <label>任务标题<input required maxLength={240} value={noteDraft.title}
          onChange={(event) => setNoteDraft({ ...noteDraft, title: event.target.value })} /></label>
        {!noteDraft.item && <label>截止日期<input type="date" value={noteDraft.dueAt}
          onChange={(event) => setNoteDraft({ ...noteDraft, dueAt: event.target.value })} /></label>}
        {error && <p role="alert" className="error">{error}</p>}
        <button type="submit" className="primary" disabled={blocked || !noteDraft.title.trim()}>保存 Markdown 任务</button>
      </form>
    </Dialog>}
    {draft && <Dialog title="看板任务" onClose={() => { if (!pending) setDraft(undefined); }}>
      <form className="form" onSubmit={(event) => {
        event.preventDefault();
        const course = scope.find(({ id }) => id === draft.courseId);
        if (course) void update(course, { ...draft.task, title: draft.task.title.trim() });
      }}>
        {draft.task.status === 'todo' && !scope.some(({ tasks }) => tasks.some(({ id }) => id === draft.task.id)) &&
          <CourseSelect courses={scope.filter(({ tasks }) => tasks.length < 300)} value={draft.courseId}
            empty="选择课程" required change={(courseId) => setDraft({ ...draft, courseId })} />}
        <label>任务标题<input required maxLength={120} value={draft.task.title}
          onChange={(event) => setDraft({ ...draft, task: { ...draft.task, title: event.target.value } })} /></label>
        <label>截止日期<input type="date" value={draft.task.dueAt}
          onChange={(event) => setDraft({ ...draft, task: { ...draft.task, dueAt: event.target.value } })} /></label>
        <label>任务备注<textarea maxLength={4000} value={draft.task.notes}
          onChange={(event) => setDraft({ ...draft, task: { ...draft.task, notes: event.target.value } })} /></label>
        {error && <p role="alert" className="error">{error}</p>}
        <button type="submit" className="primary" disabled={blocked || !draft.task.title.trim()}>保存看板任务</button>
      </form>
    </Dialog>}
  </HomeWidgetFrame>;
}
