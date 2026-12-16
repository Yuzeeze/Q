import { useEffect, useState } from 'react';
import { MessageSquareText } from 'lucide-react';
import { providers, type AiAnchor, type AiThreadSummary, type Provider } from '../../../shared/ai.ts';
import type { FileLocation } from '../../../shared/actions.ts';
import { api, isPagesDemo } from '../../services/api.ts';

export interface RelatedHit {
  key: string;
  provider: Provider;
  threadId?: string;
  turnIndex: number;
  title: string;
  detail: string;
  sameSpot: boolean;
}

export function RelatedAnswersButton({
  location,
  currentPage,
  liveAnchors,
  onSelect,
}: {
  location: FileLocation;
  currentPage?: number;
  liveAnchors: AiAnchor[];
  onSelect: (hit: { provider?: Provider; threadId?: string; turnIndex: number }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [savedHits, setSavedHits] = useState<RelatedHit[]>([]);
  const [loading, setLoading] = useState(false);

  async function refresh() {
    if (isPagesDemo) return;
    setLoading(true);
    try {
      const results = await Promise.all(
        providers.map((provider) =>
          api<AiThreadSummary[]>('/api/ai/history', 'POST', {
            action: 'summaries',
            provider,
            source: { rootId: location.rootId, path: location.path },
          }).catch(() => [] as AiThreadSummary[]),
        ),
      );
      const next: RelatedHit[] = [];
      for (const list of results) {
        for (const thread of list) {
          if (!thread.anchors) continue;
          for (const [turnKey, listAnchors] of Object.entries(thread.anchors)) {
            const matched = listAnchors.find((a) => a.rootId === location.rootId && a.path === location.path);
            if (!matched) continue;
            const turnIndex = Number(turnKey);
            const detail = matched.kind === 'pdf'
              ? `第 ${matched.page ?? 1} 页${matched.rect ? ' · 框选' : ''}${matched.excerpt ? ' · ' + matched.excerpt.slice(0, 32) : ''}`
              : (matched.heading || matched.excerpt?.slice(0, 36) || '当前笔记');
            next.push({
              key: `${thread.id}:${turnKey}`,
              provider: thread.provider,
              threadId: thread.id,
              turnIndex: Number.isInteger(turnIndex) ? turnIndex : 0,
              title: thread.title,
              detail,
              sameSpot: currentPage !== undefined && matched.page === currentPage,
            });
          }
        }
      }
      setSavedHits(next);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (open) void refresh();
  }, [open, location.rootId, location.path, currentPage]);

  if (isPagesDemo) return null;

  const liveCount = liveAnchors.filter((a) => a.rootId === location.rootId && a.path === location.path).length;
  const totalCount = savedHits.length + (savedHits.length === 0 ? liveCount : 0);

  return (
    <div className="q-related-wrap">
      <button
        type="button"
        className="quiet-button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <MessageSquareText size={14} aria-hidden="true" />
        相关问答{totalCount > 0 ? ` (${totalCount})` : ''}
      </button>
      {open && (
        <div className="q-related-popover" role="region" aria-label="本资料相关问答">
          <div className="q-related-head">
            <strong>关联的 AI 回答</strong>
            <button type="button" className="quiet-button" onClick={() => setOpen(false)}>关闭</button>
          </div>
          {loading && <small className="muted">正在查找…</small>}
          {!loading && savedHits.length === 0 && liveCount === 0 && (
            <small className="muted">还没有定位到此资料的回答。划词或框选提问并保存后，可从这里一键回到对应回答。</small>
          )}
          {liveCount > 0 && (
            <button
              type="button"
              className="q-related-item"
              onClick={() => {
                onSelect({ turnIndex: 0 });
                setOpen(false);
              }}
            >
              <span>当前会话中的关联问答（{liveCount} 处）</span>
              <small>点击定位到右侧回答</small>
            </button>
          )}
          {savedHits.map((hit) => (
            <button
              key={hit.key}
              type="button"
              className="q-related-item"
              data-current={hit.sameSpot ? 'true' : undefined}
              onClick={() => {
                onSelect({ provider: hit.provider, threadId: hit.threadId, turnIndex: hit.turnIndex });
                setOpen(false);
              }}
            >
              <span>{hit.title}</span>
              <small>{hit.detail}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
