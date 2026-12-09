import { lazy, Suspense, useState } from 'react';
import { sanitizeOpmlUrl } from '../../../shared/opml.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { message } from '../../services/api.ts';
import type { HomeWidgetContext } from './HomeWidgetFrame.tsx';
import type { HomeWidgetConfigs } from '../../../shared/homeWidgets.ts';
import { clipRss } from './rssApi.ts';
import type { RssArticle } from './rssApi.ts';

const MarkdownPreview = lazy(() => import('../notes/MarkdownPreview.tsx'));
export function RssReaderModal({ article, feedTitle, context, config, close, starred, star }: {
  article: RssArticle; feedTitle: string; context: HomeWidgetContext; config: NonNullable<HomeWidgetConfigs['media']>;
  close: () => void; starred: boolean; star: () => void;
}) {
  const roots = context.roots.filter(({ writable }) => writable);
  const [rootId, setRootId] = useState(config.defaultClipDir?.rootId ?? '');
  const [folder, setFolder] = useState(config.defaultClipDir?.folder ?? '');
  const [courseId, setCourseId] = useState(config.defaultClipCourseId ?? '');
  const [full, setFull] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [clipped, setClipped] = useState<Awaited<ReturnType<typeof clipRss>>['location']>();
  const url = sanitizeOpmlUrl(article.url);
  const markdown = article.markdown || article.summary;
  const courses = context.courses.filter(({ widgets }) => widgets.some((widget) => widget.type === 'quickLinks' && widget.config.items.length < 40));
  async function save() {
    if (!url || !rootId || busy || clipped) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await clipRss(rootId, folder.trim(), { title: article.title.slice(0, 300), url,
        markdown: markdown.slice(0, 32_000), author: article.author?.slice(0, 240), source: feedTitle.slice(0, 240),
        publishedAt: article.publishedAt }, full);
      setClipped(result.location);
      const course = courses.find(({ id }) => id === courseId);
      const widget = course?.widgets.find((entry) => entry.type === 'quickLinks' && entry.config.items.length < 40);
      let pinned = false;
      if (course && widget?.type === 'quickLinks') {
        try {
          pinned = await context.saveCourse({ ...course, widgets: course.widgets.map((entry) => entry.id === widget.id
            ? { ...widget, config: { items: [...widget.config.items, { ...result.location, id: crypto.randomUUID(),
              kind: 'markdown', icon: '', title: article.title.slice(0, 120) }] } } : entry) });
        } catch { /* The clipping has already been saved. */ }
      }
      setFeedback({ text: courseId && !pinned ? `已剪藏为 ${result.location.path}，课程快捷入口未能保存。`
        : `已剪藏为 ${result.location.path}${pinned ? '，已固定到课程' : ''}。` });
    } catch (error) {
      setFeedback({ text: message(error), error: true });
    } finally { setBusy(false); }
  }
  return <Dialog title={article.title} onClose={() => { if (!busy) close(); }} className="rss-reader">
    <p className="muted">{[feedTitle, article.author, article.publishedAt?.slice(0, 10)].filter(Boolean).join(' · ')}</p>
    <div className="row">
      {url && <a href={url} target="_blank" rel="noopener noreferrer">打开原文</a>}
      <button type="button" aria-pressed={starred} onClick={star}>{starred ? '取消收藏' : '收藏文章'}</button>
    </div>
    {markdown && <Suspense fallback={<p role="status">正在加载阅读器…</p>}>
      <MarkdownPreview text={markdown} enableMath={false} resolveImageSrc={config.loadImages ? (source) => {
        const safe = sanitizeOpmlUrl(source);
        return safe ? '/api/rss/image?' + new URLSearchParams({ url: safe }) : undefined;
      } : undefined} />
    </Suspense>}
    {url && <fieldset className="resource-form" disabled={busy || !!clipped}><legend>剪藏到 Markdown</legend>
      <label>剪藏授权目录<select value={rootId} onChange={(event) => { setRootId(event.target.value); setFolder(''); }}>
        <option value="">选择可写目录</option>
        {roots.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label>剪藏子目录<input value={folder} maxLength={1600} onChange={(event) => setFolder(event.target.value)} /></label>
      <label>固定到课程快捷入口（选填）<select value={courseId} onChange={(event) => setCourseId(event.target.value)}>
        <option value="">仅保存笔记</option>
        {courses.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label className="check"><input type="checkbox" checked={full} onChange={(event) => setFull(event.target.checked)} />尝试抓取原文正文</label>
      <button type="button" disabled={!roots.some(({ id }) => id === rootId)} onClick={() => void save()}>{busy ? '正在剪藏…' : '保存剪藏'}</button>
    </fieldset>}
    {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
  </Dialog>;
}
