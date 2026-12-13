import { useEffect, useState } from 'react';
import { exportOpml, sanitizeOpmlUrl } from '../../../shared/opml.ts';
import type { HomeWidgetConfigs } from '../../../shared/homeWidgets.ts';
import type { RssState, RssStatePatch } from '../../../server/rssState.ts';
import { isPagesDemo, message } from '../../services/api.ts';
import { fetchRss, loadRssState, updateRssState } from './rssApi.ts';
import type { LoadedFeed, RssArticle } from './rssApi.ts';
import { RssReaderModal } from './RssReaderModal.tsx';
import type { HomeWidgetContext } from './HomeWidgetFrame.tsx';
import './rss.css';

type Config = NonNullable<HomeWidgetConfigs['media']>;

function articleKind(article: RssArticle) {
  try {
    const host = new URL(article.url).hostname;
    if (host === 'arxiv.org' || host.endsWith('.arxiv.org')) return 'arXiv';
    if (host === 'github.com') return 'GitHub';
    if (/^(?:[^.]+\.)*bilibili\.com$/u.test(host)) return 'B站';
  } catch { /* An entry may lack an external link. */ }
  return article.enclosure?.kind === 'audio' ? '播客' : article.enclosure?.kind === 'video' ? '视频' : undefined;
}

export function exportRssSubscriptions(subscriptions: Config['subscriptions']) {
  const xml = exportOpml(subscriptions.flatMap((item) => {
    const xmlUrl = sanitizeOpmlUrl(item.url);
    return xmlUrl ? [{ xmlUrl, title: item.title, htmlUrl: item.htmlUrl, category: item.category ?? '' }] : [];
  }));
  const url = URL.createObjectURL(new Blob([xml], { type: 'text/x-opml;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'subscriptions.opml';
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function RssSubscriptions({ config, context }: { config: Config; context: HomeWidgetContext }) {
  const [category, setCategory] = useState('');
  const [subscription, setSubscription] = useState('');
  const [current, setCurrent] = useState<{ url: string; value?: LoadedFeed; error?: string }>();
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [filter, setFilter] = useState<'all' | 'unread' | 'starred'>(config.onlyUnread ? 'unread' : 'all');
  const [article, setArticle] = useState<RssArticle>();
  const [state, setState] = useState<RssState>({ readIds: [], starredIds: [] });
  const [stateBusy, setStateBusy] = useState(false);
  const [stateError, setStateError] = useState('');
  const categories = [...new Set(config.subscriptions.flatMap(({ category }) => {
    const levels = category?.split(' / ') ?? [];
    return levels.map((_, index) => levels.slice(0, index + 1).join(' / '));
  }))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const scoped = config.subscriptions.filter((feed) => feed.enabled !== false && (!category
    || feed.category === category || feed.category?.startsWith(category + ' / ')));
  const url = scoped.find(({ id }) => id === subscription)?.url;
  const loaded = current?.url === url ? current : undefined;
  useEffect(() => {
    const controller = new AbortController();
    void loadRssState(controller.signal).then((value) => { if (!controller.signal.aborted) setState(value); },
      (error) => { if (!controller.signal.aborted) setStateError(message(error)); });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!url || isPagesDemo) { setPending(false); return; }
    const controller = new AbortController();
    setPending(true);
    void fetchRss(url, revision > 0, controller.signal).then(
      (value) => { if (!controller.signal.aborted) setCurrent({ url, value }); },
      (error) => {
        if (!controller.signal.aborted) setCurrent((previous) => ({ url, value: previous?.url === url ? previous.value : undefined, error: message(error) }));
      },
    ).finally(() => { if (!controller.signal.aborted) setPending(false); });
    return () => controller.abort();
  }, [url, revision]);
  async function modify(patch: RssStatePatch) {
    if (stateBusy) return;
    setStateBusy(true);
    setStateError('');
    try { setState(await updateRssState(patch)); }
    catch (error) { setStateError(message(error)); }
    finally { setStateBusy(false); }
  }
  function star(id: string) {
    void modify(state.starredIds.includes(id) ? { unstarIds: [id] } : { starIds: [id] });
  }
  if (!config.subscriptions.length || isPagesDemo) return null;
  const items = loaded?.value?.entries.filter(({ id }) => filter === 'starred' ? state.starredIds.includes(id)
    : filter === 'all' || !state.readIds.includes(id));
  return <section className="rss-subscriptions" aria-label="RSS 订阅读取">
    {!!categories.length && <div className="rss-categories" aria-label="订阅分类">
      <button type="button" aria-pressed={!category} onClick={() => { setCategory(''); setSubscription(''); }}>全部分类</button>
      {categories.map((value) => <button type="button" key={value} aria-pressed={category === value}
        onClick={() => { setCategory(value); setSubscription(''); }}>{value}</button>)}
    </div>}
    <div className="row">
      <label>读取订阅<select value={url ? subscription : ''} onChange={(event) => { setSubscription(event.target.value); setRevision(0); }}>
        <option value="">选择 RSS 来源</option>
        {scoped.filter(({ url }) => sanitizeOpmlUrl(url)).map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
      </select></label>
      {url && <>
        <label>阅读筛选<select value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)}>
          <option value="all">全部文章</option><option value="unread">仅未读</option><option value="starred">仅收藏</option>
        </select></label>
        <button type="button" disabled={pending} onClick={() => setRevision((value) => value + 1)}>刷新订阅</button>
      </>}
      {pending && <small className="muted" role="status">正在读取订阅…</small>}
    </div>
    {loaded?.error && <p role="alert" className="error">{loaded.error}</p>}
    {stateError && <p role="alert" className="error">{stateError}</p>}
    {!!items?.length && <ul className="plain-list rss-articles" data-view={config.viewMode ?? 'list'}>
      {items.map((item) => <li key={item.id}>
        <button type="button" className="quiet-button" onClick={() => {
          setArticle(item);
          if (!state.readIds.includes(item.id)) void modify({ markRead: [item.id] });
        }}>{item.title}</button>
        <small className="muted">{[item.publishedAt?.slice(0, 10), articleKind(item), state.readIds.includes(item.id) ? '已读' : '未读'].filter(Boolean).join(' · ')}</small>
        <button type="button" disabled={stateBusy} aria-label={`收藏 · ${item.title}`} aria-pressed={state.starredIds.includes(item.id)}
          onClick={() => star(item.id)}>收藏</button>
        <button type="button" disabled={stateBusy} aria-label={`切换已读 · ${item.title}`} onClick={() => void modify(
          state.readIds.includes(item.id) ? { markUnread: [item.id] } : { markRead: [item.id] },
        )}>{state.readIds.includes(item.id) ? '标为未读' : '标为已读'}</button>
      </li>)}
    </ul>}
    {items?.length === 0 && <p className="muted">当前筛选下没有文章。</p>}
    {article && <RssReaderModal key={article.id} article={article} feedTitle={loaded?.value?.feedTitle ?? ''} context={context}
      config={config} close={() => setArticle(undefined)} starred={state.starredIds.includes(article.id)} star={() => star(article.id)} />}
  </section>;
}
