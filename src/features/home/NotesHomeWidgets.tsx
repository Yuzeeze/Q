import { lazy, Suspense, useEffect, useState } from 'react';
import { BookOpen, CalendarClock, Database, History, RefreshCw } from 'lucide-react';
import { ErrorBoundary } from '../../components/ErrorBoundary.tsx';
import { localDay } from '../../../shared/home.ts';
import { homeWidgetCatalog } from '../../../shared/homeWidgets.ts';
import type { ListedFile } from '../../../shared/files.ts';
import { useFileList } from '../resources/FileLibrary.tsx';
import { DirectoryFields, HomeWidgetFrame, NoteLink, WidgetSettings } from './HomeWidgetFrame.tsx';
import type { HomeWidgetContext } from './HomeWidgetFrame.tsx';
import { noteSection, useHomeNote } from './homeNotes.ts';
import { NoteLocationFields } from './StudyHomeWidgets.tsx';
import { isPagesDemo, message } from '../../services/api.ts';
import { loadOnThisDay, loadVaultStats } from '../../services/fileApi.ts';
import type { VaultStats, OnThisDayResult } from '../../../server/vaultStats.ts';
import type { HomeWidgetConfigs } from '../../../shared/homeWidgets.ts';
import { useRootWatch } from '../../services/watchClient.ts';

const MarkdownPreview = lazy(() => import('../notes/MarkdownPreview.tsx'));
const icons = { recent: History, stats: Database, onthisday: CalendarClock } as const;

const filename = (file: ListedFile) => file.path.split('/').at(-1)!.replace(/\.md$/iu, '');

const checkedDate = (value: number | undefined) => value && Number.isFinite(value) ? localDay(new Date(value)) : '';

function noteDate(file: ListedFile) {
  const inName = filename(file).match(/(?:^|[^\d])(\d{4}-\d{2}-\d{2})(?!\d)/u)?.[1];
  return inName && Number.isFinite(Date.parse(inName)) ? inName : checkedDate(file.createdAt);
}

export function FolderHomeCard({ kind, context }: { kind: keyof typeof icons; context: HomeWidgetContext }) {
  const { title } = homeWidgetCatalog[kind];
  const config = context.getConfig(kind);
  const draftConfig: NonNullable<HomeWidgetConfigs['recent'] & HomeWidgetConfigs['onthisday']> = {
    rootId: '', folder: '', limit: 8, ...config,
  };
  const today = localDay(context.now);
  const localScan = !isPagesDemo && kind !== 'recent';
  const listing = useFileList(localScan ? '' : draftConfig.rootId, draftConfig.folder, kind === 'stats' ? 'all' : 'markdown', '', true);
  const [revision, setRevision] = useState(0);
  useRootWatch(localScan ? draftConfig.rootId : undefined, draftConfig.folder, () => setRevision((value) => value + 1));
  const [result, setResult] = useState<{ scopeKey: string; key: string; stats?: VaultStats; anniversary?: OnThisDayResult; error?: string }>();
  const scopeKey = JSON.stringify([draftConfig.rootId, draftConfig.folder, draftConfig.excludeFolders, draftConfig.useFrontmatterDate,
    kind, kind === 'onthisday' || kind === 'stats' ? today : '']);
  const requestKey = `${scopeKey}:${revision}`;
  useEffect(() => {
    if (!localScan || !draftConfig.rootId) return;
    const controller = new AbortController();
    const query = { rootId: draftConfig.rootId, folder: draftConfig.folder, excludeFolders: draftConfig.excludeFolders, force: revision > 0 };
    const request = kind === 'stats' ? loadVaultStats(query, controller.signal).then((stats) => ({ stats }))
      : loadOnThisDay(query, today, draftConfig.useFrontmatterDate !== false, controller.signal).then((anniversary) => ({ anniversary }));
    void request.then((data) => {
      if (!controller.signal.aborted) setResult({ scopeKey, key: requestKey, ...data });
    }).catch((failure) => {
      if (!controller.signal.aborted) setResult({ scopeKey, key: requestKey, error: message(failure) });
    });
    return () => controller.abort();
  }, [requestKey]);
  // Keep previous results visible during refresh/SSE re-scans to prevent vertical card bounce.
  const current = result?.scopeKey === scopeKey ? result : undefined;
  const error = localScan ? current?.error : listing.error;
  const files = (listing.data?.files ?? []).filter(({ path }) => !draftConfig.excludeFolders?.some((excluded) =>
    path === excluded || path.startsWith(excluded + '/')));
  const matching = kind === 'onthisday' ? files.filter((file) => {
    const date = noteDate(file);
    return !!date && date.slice(0, 4) < today.slice(0, 4) && date.slice(5) === today.slice(5);
  }).sort((a, b) => noteDate(b).localeCompare(noteDate(a))) : [...files].sort((a, b) => {
    const date = draftConfig.sortBy === 'created' ? 'createdAt' : 'modifiedAt';
    return (b[date] ?? 0) - (a[date] ?? 0) || a.path.localeCompare(b.path);
  });
  const folders = new Set(files.flatMap(({ path }) => {
    const parts = path.split('/');
    return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
  }));
  const notes = files.filter(({ kind }) => kind === 'markdown');
  const stats = current?.stats;
  const entries = current?.anniversary?.files ?? matching.map((file) => ({
    path: file.path, date: kind === 'onthisday' ? noteDate(file) : checkedDate(draftConfig.sortBy === 'created' ? file.createdAt : file.modifiedAt),
  }));
  return <HomeWidgetFrame title={title} icon={icons[kind]} disabled={context.disabled}
    settings={(close) => <WidgetSettings title={title} close={close} initial={draftConfig}
      save={(draft) => {
        const { rootId, folder, limit, excludeFolders, sortBy, showPath, useFrontmatterDate } = draft;
        const directory = { rootId, folder, excludeFolders };
        if (kind === 'recent') return context.save(kind, { ...directory, limit, sortBy, showPath });
        return kind === 'onthisday' ? context.save(kind, { ...directory, useFrontmatterDate }) : context.save(kind, directory);
      }} fields={(draft, change) => <>
        <DirectoryFields draft={draft} change={change} roots={context.roots} />
        <label>排除目录（每行一个）<textarea defaultValue={draft.excludeFolders?.join('\n') ?? ''}
          onChange={(event) => change({ ...draft, excludeFolders: event.target.value.split(/\r?\n/u).map((path) => path.trim()).filter(Boolean) })} /></label>
        {kind === 'recent' && <>
          <label>显示条数<input type="number" min={1} max={30} required value={draft.limit}
            onChange={(event) => change({ ...draft, limit: Number(event.target.value) })} /></label>
          <label>最近笔记排序<select value={draft.sortBy ?? 'modified'} onChange={(event) =>
            change({ ...draft, sortBy: event.target.value === 'created' ? 'created' : 'modified' })}>
            <option value="modified">最近修改</option><option value="created">最近创建</option>
          </select></label>
          <label className="check"><input type="checkbox" checked={draft.showPath !== false}
            onChange={(event) => change({ ...draft, showPath: event.target.checked })} />显示路径</label>
        </>}
        {kind === 'onthisday' && !isPagesDemo && <label className="check">
          <input type="checkbox" checked={draft.useFrontmatterDate !== false}
            onChange={(event) => change({ ...draft, useFrontmatterDate: event.target.checked })} />优先使用笔记头部日期
        </label>}
      </>} />}>
    {!draftConfig.rootId ? <p className="muted">在卡片设置中选择资料文件夹。</p>
      : error ? <p role="alert" className="error">{error}</p>
      : !(localScan ? current : listing.data) ? <p role="status">正在读取目录…</p>
      : <>
        <div className="home-widget-actions"><button type="button" className="quiet-button" onClick={() => {
          if (localScan) setRevision((value) => value + 1);
          else listing.refresh();
        }}>
          <RefreshCw className="tool-icon" aria-hidden="true" />刷新
        </button></div>
        {kind === 'stats' ? <dl className="home-widget-metrics">
          <div><dt>Markdown 笔记</dt><dd>{stats?.markdownCount ?? notes.length}</dd></div>
          <div><dt>PDF</dt><dd>{stats?.pdfCount ?? files.length - notes.length}</dd></div>
          <div><dt>包含资料的子目录</dt><dd>{stats?.folderCount ?? folders.size}</dd></div>
          <div><dt>今日修改的笔记</dt><dd>{stats?.modifiedToday ?? notes.filter((file) => checkedDate(file.modifiedAt) === today).length}</dd></div>
          {stats && <>
            <div><dt>今日新建的笔记</dt><dd>{stats.createdToday}</dd></div>
            <div><dt>本周修改的笔记</dt><dd>{stats.modifiedThisWeek}</dd></div>
            <div><dt>标签</dt><dd>{stats.tagCount}</dd></div>
            <div><dt>估算字数</dt><dd>{stats.estimatedWords.toLocaleString('zh-CN')}</dd></div>
            <div><dt>库龄</dt><dd>{stats.vaultAgeDays} 天</dd></div>
          </>}
        </dl> : entries.length ? <ul className="plain-list home-widget-list">
          {entries.slice(0, kind === 'recent' ? draftConfig.limit : 12).map(({ path, date }) => <li key={path}>
            <NoteLink title={path.split('/').at(-1)!.replace(/\.md$/iu, '')} location={{ rootId: draftConfig.rootId, path }} open={context.openFile} />
            <small className="muted">{[date, kind !== 'recent' || draftConfig.showPath !== false ? path : ''].filter(Boolean).join(' · ')}</small>
          </li>)}</ul>
          : <p className="muted">{kind === 'onthisday' ? '该目录没有找到往年今天的笔记。' : '该目录还没有 Markdown 笔记。'}</p>}
        {(stats?.limited || current?.anniversary?.limited || listing.data?.limited) && <p className="muted">已达到扫描上限，可缩小目录范围。</p>}
      </>}
  </HomeWidgetFrame>;
}

export function EmbeddedNoteCard({ context }: { context: HomeWidgetContext }) {
  const { title } = homeWidgetCatalog.note;
  const config = context.getConfig('note');
  const { data, error, refresh } = useHomeNote(config?.location);
  const text = data === undefined ? undefined : noteSection(data, config?.heading ?? '');
  return <HomeWidgetFrame title={title} icon={BookOpen} disabled={context.disabled}
    settings={(close) => <WidgetSettings title={title} close={close}
      initial={config ?? { location: { rootId: '', path: '' }, heading: '' }}
      save={(value) => context.save('note', value)} fields={(draft, change) => <>
        <NoteLocationFields location={draft.location} context={context} change={(location) => {
          if (location) change({ ...draft, location });
        }} />
        <label>章节标题（选填）<input value={draft.heading} maxLength={120} placeholder="留空预览整篇"
          onChange={(event) => change({ ...draft, heading: event.target.value })} /></label>
      </>} />}>
    {config ? <>
      <div className="home-widget-actions">
        <NoteLink title="打开原笔记" location={config.location} open={context.openFile} />
        <button type="button" className="quiet-button" onClick={refresh}>刷新预览</button>
      </div>
      {error ? <p role="alert" className="error">{error}</p> : data === undefined ? <p role="status">正在读取笔记…</p>
        : text === undefined ? <p className="muted">没有找到指定章节。</p>
        : text.trim() ? <div className="home-embedded-note">
          <ErrorBoundary fallback={<p className="error" role="alert">无法加载预览。可以打开原笔记。</p>}>
            <Suspense fallback={<p role="status">正在加载预览…</p>}>
              <MarkdownPreview text={text} />
            </Suspense>
          </ErrorBoundary>
        </div> : <p className="muted">这篇笔记没有可预览的内容。</p>}
    </> : <p className="muted">在卡片设置中选择要嵌入的笔记。</p>}
  </HomeWidgetFrame>;
}
