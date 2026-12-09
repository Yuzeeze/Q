import { useEffect, useState } from 'react';
import { CalendarCheck, Highlighter, Inbox, MessageCircle, RefreshCw, Rss } from 'lucide-react';
import { localDay } from '../../../shared/home.ts';
import { dashboardEntryLimit, homeWidgetCatalog, insightSources } from '../../../shared/homeWidgets.ts';
import { normalizeFeedUrlKey, OPML_MAX_FEEDS, sanitizeOpmlUrl } from '../../../shared/opml.ts';
import type { DashboardEntry, HomeWidgetConfigs, InsightSource } from '../../../shared/homeWidgets.ts';
import { rootOptions } from '../resources/FileLibrary.tsx';
import { isPagesDemo, message } from '../../services/api.ts';
import { loadDashboardFolder } from '../../services/fileApi.ts';
import { useRootWatch } from '../../services/watchClient.ts';
import type { DashboardFolderResult } from '../../../server/dashboardFolder.ts';
import { exportRssSubscriptions, RssSubscriptions } from './RssSubscriptions.tsx';
import { Dialog } from '../../components/Dialog.tsx';
import { HomeWidgetFrame, NoteLink, WidgetSettings } from './HomeWidgetFrame.tsx';
import type { HomeWidgetContext } from './HomeWidgetFrame.tsx';
import { parseDashboardImport, parseFeed, webAddress } from './homeImport.ts';
import { loadPublicMedia, mediaSourceIds, mediaSources } from './publicMedia.ts';
import type { MediaSource } from './publicMedia.ts';

const sources = {
  duowei: { icon: CalendarCheck, formats: '.duowei', instructions: '选择多维表格 .duowei 文件。卡片会识别标题、截止日期、状态和备注字段。' },
  annotations: { icon: Highlighter, formats: '.json', instructions: '选择 Mobile Ink 批注中心 index.json、question-bank.json 或原文批注 JSON。' },
  wechat: { icon: MessageCircle, formats: '.json,.duowei', instructions: '选择 WeChat2Ob 消息日志 JSON 或微信收件箱 .duowei 文件。' },
} as const;

type ImportData = NonNullable<HomeWidgetConfigs[InsightSource]>;
const entryDate = (entry: DashboardEntry) => entry.at?.slice(0, 10) ?? '';

function useWatchedImport(kind: InsightSource, watch?: ImportData['watch']) {
  const rootId = isPagesDemo ? undefined : watch?.rootId;
  const folder = watch?.folder ?? '';
  const filePattern = watch?.filePattern;
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: DashboardFolderResult; error?: string }>();
  const key = JSON.stringify([kind, rootId, folder, filePattern, refresh]);
  useRootWatch(rootId, folder, () => setRefresh((value) => value + 1));
  useEffect(() => {
    if (!rootId) return;
    const controller = new AbortController();
    void loadDashboardFolder({ rootId, folder, filePattern, kind }, controller.signal).then(
      (data) => { if (!controller.signal.aborted) setResult({ key, data }); },
      (failure) => { if (!controller.signal.aborted) setResult({ key, error: message(failure) }); },
    );
    return () => controller.abort();
  }, [kind, rootId, folder, filePattern, key]);
  return result?.key === key ? result : undefined;
}

function ImportFiles({ label, accept, parse }: {
  label: string; accept: string; parse: (files: { name: string; text: string }[]) => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return <>
    <label>{label}<input type="file" accept={accept} multiple disabled={busy} onChange={async (event) => {
      const input = event.currentTarget;
      const files = Array.from(input.files ?? []);
      input.value = '';
      if (!files.length) return;
      setError('');
      setBusy(true);
      try {
        if (files.length > 120 || files.reduce((size, file) => size + file.size, 0) > 8 * 1024 * 1024) {
          throw new Error('每次最多选择 120 个文件，合计不超过 8 MiB。');
        }
        parse(await Promise.all(files.map(async (file) => ({ name: file.name, text: await file.text() }))));
      } catch (failure) {
        setError(message(failure));
      } finally {
        setBusy(false);
      }
    }} /></label>
    {busy && <span role="status" className="muted">正在读取文件…</span>}
    {error && <p className="error" role="alert">{error}</p>}
  </>;
}

function Entries({ entries, context }: {
  entries: { entry: DashboardEntry; rootId?: string; source?: string }[]; context: HomeWidgetContext;
}) {
  return <ul className="plain-list home-widget-list home-import-list">
    {entries.map(({ entry, rootId, source }) => {
      const url = webAddress(entry.url ?? '');
      return <li key={entry.id}>
        {rootId && entry.path ? <NoteLink location={{ rootId, path: entry.path }} title={entry.title} open={context.openFile} />
          : url ? <a href={url} target="_blank" rel="noopener noreferrer">{entry.title}</a> : <strong>{entry.title}</strong>}
        {(source || entryDate(entry) || entry.status) && <small className="muted">
          {[source, entryDate(entry), entry.status].filter(Boolean).join(' · ')}
        </small>}
        {entry.body && entry.body !== entry.title && <p>{entry.body}</p>}
      </li>;
    })}
  </ul>;
}

export function ImportedHomeCard({ kind, context }: { kind: InsightSource; context: HomeWidgetContext }) {
  const { title } = homeWidgetCatalog[kind];
  const source = sources[kind];
  const config = context.getConfig(kind);
  const watched = useWatchedImport(kind, config?.watch);
  const [onlyOpen, setOnlyOpen] = useState(false);
  const today = localDay(context.now);
  const isDone = (item: DashboardEntry) => /^(?:已完成|完成|已整理|已归档|已掌握|done|completed|archived|resolved)$/iu.test(item.status ?? '');
  const entries = watched?.data?.entries ?? config?.entries ?? [];
  const visible = onlyOpen ? entries.filter((item) => !isDone(item)) : entries;
  const due = kind === 'duowei' || kind === 'annotations' ? entries.filter((item) =>
    !!entryDate(item) && entryDate(item) <= today && !isDone(item) && (kind !== 'annotations' || item.status === '待复习')).length : 0;
  return <HomeWidgetFrame title={title} icon={source.icon} disabled={context.disabled}
    settings={(close) => <WidgetSettings title={title} close={close}
      initial={config ?? { source: '', entries: [] } as ImportData}
      save={(value) => context.save(kind, value.source || value.watch ? value : undefined)}
      fields={(draft, change) => <>
        <p className="muted">{source.instructions}</p>
        <ImportFiles label="选取来源文件" accept={source.formats} parse={(files) => {
          const { entries, total } = parseDashboardImport(kind, files);
          const names = files.length > 1 ? files[0].name + ' 等 ' + files.length + ' 个文件' : files[0].name;
          const summary = total > entries.length ? names + '（保留 ' + dashboardEntryLimit + '／' + total + ' 条）' : names;
          change((current) => ({ ...current, entries, source: summary.slice(0, 240) }));
        }} />
        <label>关联笔记目录（选填）<select value={draft.rootId ?? ''}
          onChange={(event) => change({ ...draft, rootId: event.target.value || undefined })}>
          {rootOptions(context.roots, draft.rootId ?? '')}
        </select></label>
        {!isPagesDemo && <fieldset className="resource-form">
          <legend>实时读取授权目录</legend>
          <label>监听资料目录<select value={draft.watch?.rootId ?? ''} onChange={(event) => change({
            ...draft, watch: event.target.value ? { rootId: event.target.value, folder: '' } : undefined,
          })}>{rootOptions(context.roots, draft.watch?.rootId ?? '')}</select></label>
          {draft.watch && <>
            <label>监听子目录<input value={draft.watch.folder} placeholder="留空使用授权目录"
              onChange={(event) => change({ ...draft, watch: { ...draft.watch!, folder: event.target.value } })} /></label>
            <label>文件名过滤<input maxLength={80} value={draft.watch.filePattern ?? ''} placeholder="例如 index.json 或 *.duowei"
              onChange={(event) => change({ ...draft, watch: { ...draft.watch!, filePattern: event.target.value || undefined } })} /></label>
          </>}
        </fieldset>}
        {draft.source && <p className="muted" role="status">{draft.source} · {draft.entries.length} 条</p>}
        {draft.source && <button type="button" onClick={() => change({ ...draft, source: '', entries: [] })}>清除导入数据</button>}
      </>} />}>
    {config ? <>
      <div className="home-widget-actions">
        <small className="muted">{watched?.data?.source || config.source || '监听目录'} · {entries.length} 条{due > 0 ? ' · ' + due + ' 条到期' : ''}</small>
        <button className="quiet-button" type="button" aria-pressed={onlyOpen} onClick={() => setOnlyOpen(!onlyOpen)}>仅显示待处理</button>
      </div>
      {config.watch && !watched && !isPagesDemo && <p role="status" className="muted">正在读取监听目录…</p>}
      {watched?.error && <p role="alert" className="error">{watched.error}</p>}
      {watched?.data?.limited && <p className="muted">部分文件未能读取或已达到扫描上限。</p>}
      {visible.length ? <Entries entries={visible.map((entry) => ({
        entry, rootId: config.rootId ?? (watched?.data ? config.watch?.rootId : undefined),
      }))} context={context} />
        : <p className="muted">当前筛选下没有记录。</p>}
    </> : <p className="muted">{source.instructions}</p>}
  </HomeWidgetFrame>;
}

export function InsightsCard({ context }: { context: HomeWidgetContext }) {
  const { title } = homeWidgetCatalog.insights;
  const enabled = context.getConfig('insights') ?? [...insightSources];
  const [filter, setFilter] = useState<InsightSource | 'all'>('all');
  const visible = filter === 'all' || !enabled.includes(filter) ? enabled : [filter];
  const live = {
    duowei: useWatchedImport('duowei', context.globalConfigs.duowei?.watch),
    annotations: useWatchedImport('annotations', context.globalConfigs.annotations?.watch),
    wechat: useWatchedImport('wechat', context.globalConfigs.wechat?.watch),
  };
  const entries = visible.flatMap((source) => {
    const config = context.globalConfigs[source];
    const watched = live[source]?.data;
    return (watched?.entries ?? config?.entries ?? []).map((item) => ({
      entry: { ...item, id: source + ':' + item.id }, source: homeWidgetCatalog[source].title,
      rootId: config?.rootId ?? (watched ? config?.watch?.rootId : undefined),
    }));
  }).sort((a, b) => (b.entry.at ?? '').localeCompare(a.entry.at ?? ''));
  return <HomeWidgetFrame title={title} icon={Inbox} disabled={context.disabled}
    settings={(close) => <WidgetSettings title={title} initial={enabled} close={close}
      save={(value) => context.save('insights', value)} fields={(draft, change) => <fieldset className="resource-form"><legend>显示来源</legend>
        {insightSources.map((kind) => <label className="check" key={kind}><input type="checkbox" checked={draft.includes(kind)}
          onChange={(event) => change(event.target.checked ? [...draft, kind] : draft.filter((item) => item !== kind))} />{homeWidgetCatalog[kind].title}</label>)}
      </fieldset>} />}>
    {!!enabled.length && <div className="segmented" aria-label="信息流来源">
      <button type="button" aria-pressed={visible === enabled} onClick={() => setFilter('all')}>全部</button>
      {enabled.map((kind) => <button key={kind} type="button" aria-pressed={visible.length === 1 && filter === kind}
        onClick={() => setFilter(kind)}>{homeWidgetCatalog[kind].title}</button>)}
    </div>}
    {entries.length ? <Entries entries={entries.slice(0, 40)} context={context} />
      : <p className="muted">从待办与日程、批注与复习或微信收件箱卡片导入资料后，这里会合并显示。</p>}
  </HomeWidgetFrame>;
}

type FeedConfig = NonNullable<HomeWidgetConfigs['media']>;
const entryKey = (entry: DashboardEntry) => entry.url || entry.title + ':' + entry.at;

function mergeFeeds(current: FeedConfig, updates: FeedConfig[]): FeedConfig {
  function merge(kind: 'entries' | 'subscriptions') {
    const indexed = new Map(current[kind].map((entry) => [entryKey(entry), entry]));
    for (const entry of updates.flatMap((item) => item[kind])) {
      const key = entryKey(entry);
      const previous = indexed.get(key);
      indexed.set(key, { ...previous, ...entry, id: previous?.id ?? crypto.randomUUID() });
    }
    return [...indexed.values()].sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
      .slice(0, kind === 'subscriptions' ? OPML_MAX_FEEDS : dashboardEntryLimit);
  }
  return { ...current, entries: merge('entries'), subscriptions: merge('subscriptions') };
}

type MediaChannel = MediaSource | 'all' | 'imports' | 'subscriptions';
type MediaResult = { entries: DashboardEntry[]; pending: boolean; error?: string };
const emptyFeed: FeedConfig = { entries: [], subscriptions: [] };
const pendingMedia = { entries: [], pending: true };

export function FeedCard({ context }: { context: HomeWidgetContext }) {
  const { title } = homeWidgetCatalog.media;
  const config = context.getConfig('media') ?? emptyFeed;
  const [channel, setChannel] = useState<MediaChannel>('all');
  const [refresh, setRefresh] = useState(0);
  const [media, setMedia] = useState<Record<MediaSource, MediaResult>>({ qiushi: pendingMedia, zjxc: pendingMedia });
  const [policy, setPolicy] = useState<{ hosts: string; allowHttp: boolean; error?: string }>();

  useEffect(() => {
    let active = true;
    for (const source of mediaSourceIds) {
      void loadPublicMedia(source, refresh > 0).then((entries) => {
        if (active) setMedia((current) => ({ ...current, [source]: { entries, pending: false } }));
      }, (failure) => {
        if (active) setMedia((current) => ({ ...current, [source]: { ...current[source], pending: false, error: message(failure) } }));
      });
    }
    return () => { active = false; };
  }, [refresh]);

  const viewingMedia = channel !== 'imports' && channel !== 'subscriptions';
  const shownSources = channel === 'all' ? mediaSourceIds : viewingMedia ? [channel] : [];
  const pending = shownSources.some((source) => media[source].pending);
  const refreshing = mediaSourceIds.some((source) => media[source].pending);
  const failed = shownSources.filter((source) => media[source].error);
  const articles = shownSources.flatMap((source) => media[source].entries.map((entry) => ({ entry, source: mediaSources[source].title })))
    .sort((a, b) => (b.entry.at ?? '').localeCompare(a.entry.at ?? ''));
  const subscriptions = [
    ...mediaSourceIds.map((id) => ({ id, ...mediaSources[id] })),
    ...config.subscriptions,
  ];

  return <HomeWidgetFrame title={title} icon={Rss} disabled={context.disabled}
    settings={(close) => <WidgetSettings title={title} close={close} initial={config}
      save={(value) => {
        const urls = value.subscriptions.map(({ url }) => sanitizeOpmlUrl(url));
        if (urls.some((url) => !url)) throw new Error('订阅地址需为有效的 HTTP 或 HTTPS 地址。');
        if (new Set(urls.map((url) => normalizeFeedUrlKey(url!))).size !== urls.length) throw new Error('订阅地址重复。');
        return context.save('media', value);
      }} fields={(draft, change) => <>
        <ImportFiles label="导入 RSS、Atom 或 OPML" accept=".xml,.rss,.atom,.opml" parse={(files) => {
          const imports = files.map(({ text }) => parseFeed(text));
          change((current) => mergeFeeds(current, imports));
        }} />
        <button type="button" disabled={!draft.subscriptions.length} onClick={() => exportRssSubscriptions(draft.subscriptions)}>导出 OPML</button>
        {draft.subscriptions.map((feed, index) => {
          const edit = (patch: Partial<typeof feed>) => change({ ...draft, subscriptions: draft.subscriptions.map((item) => item.id === feed.id ? { ...item, ...patch } : item) });
          return <fieldset className="resource-form" key={feed.id}><legend>{feed.title || `订阅 ${index + 1}`}</legend>
            <label>订阅名称<input required maxLength={240} value={feed.title} onChange={(event) => edit({ title: event.target.value })} /></label>
            <label>RSS 地址<input required type="url" maxLength={1600} value={feed.url ?? ''} onChange={(event) => edit({ url: event.target.value })} /></label>
            <label>分类<input maxLength={240} value={feed.category ?? ''} placeholder="例如 学习 / 编程" onChange={(event) => edit({ category: event.target.value })} /></label>
            <label className="check"><input type="checkbox" checked={feed.enabled !== false}
              onChange={(event) => edit({ enabled: event.target.checked })} />启用订阅</label>
            <button type="button" onClick={() => change({ ...draft, subscriptions: draft.subscriptions.filter(({ id }) => id !== feed.id) })}>移除订阅</button>
          </fieldset>;
        })}
        <button type="button" disabled={draft.subscriptions.length >= OPML_MAX_FEEDS} onClick={() =>
          change({ ...draft, subscriptions: [...draft.subscriptions, { id: crypto.randomUUID(), title: '', url: '' }] })}>添加 RSS 订阅</button>
        <div className="row">
          <label>文章布局<select value={draft.viewMode ?? 'list'} onChange={(event) =>
            change({ ...draft, viewMode: event.target.value === 'grid' ? 'grid' : 'list' })}>
            <option value="list">列表</option><option value="grid">磁贴</option>
          </select></label>
          <label className="check"><input type="checkbox" checked={draft.onlyUnread ?? false}
            onChange={(event) => change({ ...draft, onlyUnread: event.target.checked })} />默认仅未读</label>
          {!isPagesDemo && <label className="check"><input type="checkbox" checked={draft.loadImages ?? false}
            onChange={(event) => change({ ...draft, loadImages: event.target.checked })} />通过本机代理加载阅读器图片</label>}
        </div>
        {!isPagesDemo && <fieldset className="resource-form">
          <legend>默认剪藏位置</legend>
          <label>默认剪藏目录<select value={draft.defaultClipDir?.rootId ?? ''} onChange={(event) =>
            change({ ...draft, defaultClipDir: event.target.value ? { rootId: event.target.value, folder: '' } : undefined })}>
            {rootOptions(context.roots.filter(({ writable }) => writable), draft.defaultClipDir?.rootId ?? '')}
          </select></label>
          {draft.defaultClipDir && <label>默认剪藏子目录<input value={draft.defaultClipDir.folder} onChange={(event) =>
            change({ ...draft, defaultClipDir: { ...draft.defaultClipDir!, folder: event.target.value } })} /></label>}
          <label>默认固定课程<select value={draft.defaultClipCourseId ?? ''} onChange={(event) =>
            change({ ...draft, defaultClipCourseId: event.target.value || undefined })}>
            <option value="">不固定到课程</option>
            {context.courses.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select></label>
        </fieldset>}
        <p className="muted">已导入文章 {draft.entries.length} 篇 · 订阅 {draft.subscriptions.length} 个。</p>
        {!!(draft.entries.length || draft.subscriptions.length) && <button type="button" onClick={() => change({ ...draft, entries: [], subscriptions: [] })}>清除已导入内容</button>}
      </>} />}>
    <div className="row">
      <select aria-label="媒体频道" value={channel} onChange={(event) => setChannel(event.target.value as MediaChannel)}>
        <option value="all">全部聚合</option>
        {mediaSourceIds.map((source) => <option key={source} value={source}>{mediaSources[source].title}</option>)}
        {!!config.entries.length && <option value="imports">已导入文章</option>}
        <option value="subscriptions">订阅</option>
      </select>
      {viewingMedia && <button type="button" className="quiet-button home-icon-button" aria-label="刷新媒体来源" title="刷新媒体来源"
        disabled={refreshing} onClick={() => {
          setMedia(({ qiushi, zjxc }) => ({ qiushi: { ...qiushi, pending: true, error: undefined }, zjxc: { ...zjxc, pending: true, error: undefined } }));
          setRefresh((previous) => previous + 1);
        }}><RefreshCw className="tool-icon" aria-hidden="true" /></button>}
      {pending && <span role="status" className="muted">正在加载…</span>}
      {!isPagesDemo && channel === 'subscriptions' && <button type="button" disabled={context.disabled} onClick={() => setPolicy({
        hosts: context.rssPolicy?.allowedHosts?.join('\n') ?? '', allowHttp: context.rssPolicy?.allowHttp ?? false,
      })}>RSS 网络设置</button>}
    </div>
    {viewingMedia ? <>
      {!!failed.length && <p className="muted" role="status">{failed.map((source) => mediaSources[source].title).join('、')}暂时无法刷新，可稍后重试。</p>}
      {!!articles.length && <Entries entries={articles} context={context} />}
    </> : <Entries entries={(channel === 'subscriptions' ? subscriptions : config.entries).map((entry) => ({ entry }))} context={context} />}
    {channel === 'subscriptions' && <RssSubscriptions config={config} context={context} />}
    {policy && <Dialog title="RSS 网络设置" onClose={() => setPolicy(undefined)}>
      <form className="form" onSubmit={async (event) => {
        event.preventDefault();
        const hosts = [...new Set(policy.hosts.split(/\s+/u).filter(Boolean))];
        try {
          if (await context.saveRssPolicy({ allowHttp: policy.allowHttp, ...(hosts.length ? { allowedHosts: hosts } : {}) })) setPolicy(undefined);
          else setPolicy({ ...policy, error: '网络设置未能保存，请检查域名格式。' });
        } catch (failure) { setPolicy({ ...policy, error: message(failure) }); }
      }}>
        <label>允许的域名（留空允许公开域名）<textarea value={policy.hosts} onChange={(event) =>
          setPolicy({ ...policy, hosts: event.target.value })} /></label>
        <label className="check"><input type="checkbox" checked={policy.allowHttp}
          onChange={(event) => setPolicy({ ...policy, allowHttp: event.target.checked })} />允许公开 HTTP 订阅</label>
        {policy.error && <p role="alert" className="error">{policy.error}</p>}
        <button type="submit" disabled={context.disabled}>保存网络设置</button>
      </form>
    </Dialog>}
  </HomeWidgetFrame>;
}
