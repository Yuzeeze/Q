import { useEffect, useId, useRef, useState } from 'react';
import { parseQuickCapture } from '../../shared/quickCapture.ts';
import type { QuickCaptureIntent } from '../../shared/quickCapture.ts';
import type { Home } from '../../shared/home.ts';
import { REVIEW_ITEMS_LIMIT, REVIEW_ITEMS_WARN_AT, reviewCapacityNotice } from '../../shared/home.ts';
import type { Course } from '../../shared/workspace.ts';
import type { SearchHit } from '../../server/searchIndex.ts';
import type { CommandContribution } from '../features/plugins/kernel.ts';
import { matchesCourse } from '../services/navigation.ts';
import { message } from '../services/api.ts';
import { searchQuickFiles } from '../services/quickSearch.ts';
import { searchCachedRss } from '../features/home/rssApi.ts';
import { platform } from '../platform/adapter.ts';
import { Dialog } from './Dialog.tsx';

type ReviewItem = NonNullable<Home['reviewItems']>[number];
type PaletteEntry =
  | { kind: 'course'; id: string; course: Course }
  | { kind: 'command'; id: string; command: CommandContribution }
  | { kind: 'other'; id: string; title: string; description?: string; group: string; run: () => void };

function matchesCommand(cmd: CommandContribution, term: string): boolean {
  if (!term) return true;
  const hay = [cmd.title, cmd.description ?? '', cmd.group, ...(cmd.keywords ?? [])].join(' ').toLocaleLowerCase();
  return term.toLocaleLowerCase().split(/\s+/u).filter(Boolean).every((part) => hay.includes(part));
}

function captureLabel(intent: QuickCaptureIntent) {
  switch (intent.kind) {
    case 'task': return `添加任务 · ${intent.course?.name ?? ''} · ${intent.title}${intent.dueAt ? ' · ' + intent.dueAt : ''}`;
    case 'note': return `写入复盘 · ${intent.course?.name ?? ''}`;
    case 'review': return '添加复习 · ' + intent.topic;
    case 'mistake': return '添加错题 · ' + intent.text;
    case 'focus': return `专注 ${intent.minutes} 分钟${intent.label ? ' · ' + intent.label : ''}`;
  }
}

function highlighted(text: string, query: string) {
  const lower = text.toLocaleLowerCase();
  const term = query.toLocaleLowerCase().split(/\s+/u).find((part) => part && lower.includes(part));
  if (!term) return text;
  const index = lower.indexOf(term);
  return <>{text.slice(0, index)}<mark>{text.slice(index, index + term.length)}</mark>{text.slice(index + term.length)}</>;
}

export function QuickJump({ courses, commands = [], currentId, reviews, close, select, capture, openFile, openReview }: {
  courses: Course[];
  commands?: readonly CommandContribution[];
  currentId?: string;
  reviews: readonly ReviewItem[];
  close: () => void;
  select: (id: string) => void;
  capture: (intent: QuickCaptureIntent) => Promise<boolean>;
  openFile: (hit: SearchHit) => void;
  openReview: (item: ReviewItem) => void;
}) {
  const [query, setQuery] = useState('');
  const [library, setLibrary] = useState<'all' | 'review' | 'mistake'>();
  const [active, setActive] = useState(0);
  const [pickedCourse, setPickedCourse] = useState('');
  const [busy, setBusy] = useState(false);
  const [captureError, setCaptureError] = useState('');
  const [files, setFiles] = useState<{ query: string; items: SearchHit[]; error?: string; limited?: boolean }>();
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const list = useRef<HTMLUListElement>(null);

  const trimmed = query.trim();
  const commandOnly = trimmed.startsWith('>') || trimmed.startsWith('》');
  const commandQuery = commandOnly ? trimmed.slice(1).trim() : trimmed;
  const intent = library ? undefined : parseQuickCapture(query, pickedCourse ? courses.filter(({ id }) => id === pickedCourse) : courses, new Date());
  const fileQuery = !library && !intent && !commandOnly && trimmed.length > 0 && trimmed.length <= 120 ? trimmed : '';
  useEffect(() => {
    if (!fileQuery) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void searchQuickFiles(fileQuery, controller.signal).then((result) => {
        if (!controller.signal.aborted) setFiles({ query: fileQuery, ...result });
      }, (error) => {
        if (!controller.signal.aborted) setFiles({ query: fileQuery, items: [], error: message(error) });
      });
    }, 140);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [fileQuery]);

  const matchedCourses: PaletteEntry[] = commandOnly ? [] : courses
    .filter((course) => matchesCourse(course, trimmed))
    .sort((first, second) => Number(second.id === currentId) - Number(first.id === currentId))
    .map((course) => ({ kind: 'course', id: 'course:' + course.id, course }));

  const matchedCommands: PaletteEntry[] = commands
    .filter((cmd) => matchesCommand(cmd, commandQuery))
    .slice(0, commandOnly ? 24 : trimmed ? 8 : 6)
    .map((command) => ({ kind: 'command', id: 'cmd:' + command.id, command }));

  // Courses always stay first when not in `>` command mode so fast course jumping stays deterministic.
  const currentFiles = files?.query === fileQuery ? files : undefined;
  const matches = (text: string) => trimmed.toLocaleLowerCase().split(/\s+/u).every((term) => text.toLocaleLowerCase().includes(term));
  const tasks: PaletteEntry[] = fileQuery ? courses.flatMap((course) => course.tasks.flatMap((task) =>
    task.status !== 'done' && matches(task.title + ' ' + task.notes) ? [{ kind: 'other' as const, id: 'task:' + task.id, title: task.title,
      description: [course.name, task.dueAt].filter(Boolean).join(' · '), group: '待办', run: () => select(course.id) }] : [])).slice(0, 12) : [];
  const records: PaletteEntry[] = library || fileQuery ? reviews.filter(item =>
    (!library || library === 'all' || library === item.kind) &&
    matches([item.title, item.anchor?.title, item.anchor?.heading, item.anchor?.excerpt, item.date,
      courses.find(course => course.id === item.courseId)?.name].join(' ')))
    .slice(library ? 0 : -12).reverse().map((item) =>
    ({ kind: 'other', id: 'review:' + item.id, title: item.title, description: [item.date, item.anchor?.title, item.anchor?.heading].filter(Boolean).join(' · '),
      group: item.kind === 'review' ? '复习' : '错题', run: () => openReview(item) })) : [];
  const documents: PaletteEntry[] = (currentFiles?.items ?? []).map((file) => ({
    kind: 'other', id: `file:${file.rootId}:${file.path}`, title: file.title, description: file.snippet || file.path,
    group: file.kind === 'pdf' ? 'PDF' : '笔记', run: () => openFile(file),
  }));
  const rss: PaletteEntry[] = fileQuery ? searchCachedRss(fileQuery).map((item) => ({
    kind: 'other', id: 'rss:' + item.id, title: item.title, description: item.source,
    group: 'RSS', run: () => { void platform.openExternal(item.url); },
  })) : [];
  const results: PaletteEntry[] = library ? records : intent ? [] : [...matchedCourses, ...tasks, ...matchedCommands, ...records, ...documents, ...rss];
  const index = Math.min(active, Math.max(0, results.length - 1));

  function choose(entry: PaletteEntry) {
    close();
    if (entry.kind === 'course') select(entry.course.id);
    else if (entry.kind === 'command') void entry.command.run();
    else entry.run();
  }

  async function saveCapture() {
    if (!intent?.ready || busy) return;
    setBusy(true);
    setCaptureError('');
    try {
      if (await capture(intent)) close();
      else setCaptureError('快速录入未能保存。');
    } catch (error) { setCaptureError(message(error)); }
    finally { setBusy(false); }
  }

  return <Dialog title="快速跳转" onClose={() => { if (!busy) close(); }} className="jump-dialog">
    <input ref={input} className="jump-search" autoFocus role="combobox" aria-label="搜索课程" aria-expanded={!intent} aria-autocomplete="list"
      aria-controls={listId} aria-activedescendant={results.length ? listId + '-' + index : undefined}
      placeholder={library ? '搜索复习与错题，支持课程、章节、摘录和日期' : '课程、待办、笔记，或输入 > 搜索命令'} value={query}
      readOnly={busy} onChange={(event) => {
        setQuery(event.target.value); setPickedCourse(''); setCaptureError(''); setActive(0);
        if (list.current) list.current.scrollTop = 0;
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (intent && event.key === 'Enter') { event.preventDefault(); void saveCapture(); return; }
        if (!results.length) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          choose(results[index]);
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const next = (index + (event.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length;
          setActive(next);
          list.current?.children[next]?.scrollIntoView({ block: 'nearest' });
        }
      }} />
    {library && <div className="jump-chips" aria-label="筛选学习记录">
      <button type="button" onClick={()=>{setLibrary(undefined);setQuery('');setActive(0);input.current?.focus();}}>返回搜索</button>
      {(['all','review','mistake'] as const).map(kind=><button type="button" key={kind} aria-pressed={library===kind}
        onClick={()=>{setLibrary(kind);setActive(0);input.current?.focus();if(list.current)list.current.scrollTop=0;}}>
        {{all:'全部',review:'复习',mistake:'错题'}[kind]}</button>)}
      <small>{records.length} 条 · 已用 {reviews.length}/{REVIEW_ITEMS_LIMIT}</small>
      {reviews.length >= REVIEW_ITEMS_WARN_AT && <small role="status" className="error">{reviewCapacityNotice(reviews.length)} 点击记录可删除。</small>}
    </div>}
    {!trimmed && !library && <div className="jump-chips" aria-label="快速录入快捷入口">
      <button type="button" className="quiet-button jump-chip" onClick={()=>{setLibrary('all');setActive(0);input.current?.focus();}}>复习与错题库</button>
      {[
        { prefix: 't ', key: 't', label: '新建任务' },
        { prefix: 'n ', key: 'n', label: '课程复盘' },
        { prefix: 'r ', key: 'r', label: '添加复习' },
        { prefix: 'm ', key: 'm', label: '记错题' },
        { prefix: 'f 25 ', key: 'f', label: '启动专注' },
        { prefix: '> ', key: '>', label: '全部命令' },
      ].map(({ prefix, key, label }) => <button key={prefix} type="button" tabIndex={-1} className="quiet-button jump-chip"
        onClick={() => {
          setQuery(prefix);
          setPickedCourse('');
          setCaptureError('');
          setActive(0);
          input.current?.focus();
        }}><kbd aria-hidden="true">{key}</kbd><span>{label}</span></button>)}
    </div>}
    <ul className="jump-results plain-list" id={listId} role="listbox" aria-label="课程结果" ref={list}>
      {results.map((entry, position) => entry.kind === 'course'
        ? <li key={entry.id} id={listId + '-' + position} role="option"
            aria-selected={position === index} onPointerMove={() => setActive(position)} onClick={() => choose(entry)}>
            <span><strong>{entry.course.name}</strong>{!!entry.course.navigationPath.length && <small>{entry.course.navigationPath.join(' / ')}</small>}</span>
            {entry.course.id === currentId && <span className="jump-current">当前课程</span>}
          </li>
        : entry.kind === 'command' ? <li key={entry.id} id={listId + '-' + position} role="option"
            aria-selected={position === index} onPointerMove={() => setActive(position)} onClick={() => choose(entry)}>
            <span><strong>{entry.command.title}</strong>{entry.command.description && <small>{entry.command.description}</small>}</span>
            <span className="jump-current jump-cmd-tag">{entry.command.group}</span>
          </li> : <li key={entry.id} id={listId + '-' + position} role="option"
            aria-selected={position === index} onPointerMove={() => setActive(position)} onClick={() => choose(entry)}>
            <span><strong>{highlighted(entry.title, fileQuery)}</strong>{entry.description && <small>{highlighted(entry.description, fileQuery)}</small>}</span>
            <span className="jump-current jump-cmd-tag">{entry.group}</span>
          </li>)}
    </ul>
    {intent && <section aria-label="快速录入" className="jump-capture">
      <p role="status">{intent.ready ? captureLabel(intent) : intent.error || '补全指令后按 Enter。'}</p>
      {(intent.kind === 'task' || intent.kind === 'note') && intent.candidates.length > 0 && !intent.course && <div className="row">
        {intent.candidates.map(({ id, name }) => <button type="button" key={id} onClick={() => { setPickedCourse(id); input.current?.focus(); }}>{name}</button>)}
      </div>}
      {('truncated' in intent && intent.truncated) && <p className="muted">内容已按字段上限截取。</p>}
      {intent.kind === 'focus' && intent.clamped && <p className="muted">时长已限制在 1–180 分钟。</p>}
      {captureError && <p role="alert" className="error">{captureError}</p>}
      {intent.ready && <button type="button" className="primary" disabled={busy} onClick={() => void saveCapture()}>执行快速录入</button>}
    </section>}
    {currentFiles?.error && <p role="status" className="muted">授权文件搜索暂不可用。{currentFiles.error}</p>}
    {currentFiles?.limited && <p className="muted">已达到文件扫描上限。</p>}
    {!intent && !results.length && <p role="status" className="muted">{commandOnly ? '没有匹配的命令。' : '没有匹配的结果。'}</p>}
    <footer className="jump-footer">
      <span><kbd>↑</kbd> <kbd>↓</kbd> 选择</span>
      <span><kbd>Enter</kbd> 执行</span>
      <span><kbd>&gt;</kbd> 仅看命令</span>
      <span><kbd>t</kbd> 任务 · <kbd>n</kbd> 复盘 · <kbd>r</kbd> 复习 · <kbd>m</kbd> 错题 · <kbd>f</kbd> 专注</span>
    </footer>
  </Dialog>;
}
