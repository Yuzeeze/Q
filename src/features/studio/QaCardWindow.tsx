import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  BookmarkPlus,
  ChevronDown,
  ChevronUp,
  Copy,
  FilePlus2,
  MapPin,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { formatMediaTimestamp, type StudioCard, type StudioFrame, type StudioSource } from '../../../shared/studio.ts';
import MarkdownPreview from '../notes/MarkdownPreview.tsx';
import { extractSelectionWithTex } from '../ai/selectionTex.ts';
import { applyDomHighlights, findMarkedCard, type InlineHighlightSpec } from './domHighlights.ts';
import { SpatialWindow } from './SpatialWindow.tsx';

export interface StagedFollowUpContext {
  quote: string;
  label: string;
  source?: StudioSource;
}

function formatExtraSourcePill(source: StudioSource): string {
  if (source.surface === 'pdf') return `${source.title}${source.page ? ` 第 ${source.page} 页` : ''}`;
  if (source.surface === 'markdown') return `${source.title}${source.heading ? ` · ${source.heading}` : ''}`;
  if (source.surface === 'web') {
    const time = formatMediaTimestamp(source.timestampSec);
    if (source.isVideo || time) {
      return `${source.title}${source.episode ? ` ${source.episode}` : ''}${time ? ` ${time}` : ''}`;
    }
    return source.title;
  }
  return source.title;
}

function formatSourceSummary(source: StudioSource): string {
  if (source.surface === 'web') {
    const time = formatMediaTimestamp(source.timestampSec);
    if (source.isVideo || typeof source.timestampSec === 'number') {
      const ep = source.episode ? ` · ${source.episode}` : '';
      const ts = time ? ` · ${time}` : '';
      return `视频来源 · ${source.title}${ep}${ts}`;
    }
    return `网页来源 · ${source.title}${source.heading ? ` · ${source.heading}` : ''}`;
  }
  return `原文摘录 · ${source.title}${source.page ? ` 第 ${source.page} 页` : source.heading ? ` · ${source.heading}` : ''}`;
}

function formatLocateLabel(source: StudioSource): { text: string; title: string } {
  if (source.surface === 'web' && (source.isVideo || typeof source.timestampSec === 'number')) {
    const time = formatMediaTimestamp(source.timestampSec);
    const parts = [source.episode, time].filter(Boolean).join(' ');
    return {
      text: parts ? `回到 ${parts}` : '回到视频',
      title: `跳回视频位置${parts ? `（${parts}）` : ''}`,
    };
  }
  return { text: '定位原文', title: '跳回原文位置' };
}

export function QaCardWindow({
  card,
  childCards,
  streamingText,
  streaming,
  errorText,
  pendingImage,
  stagedContext,
  composerFocusTick,
  canAppendNote,
  canSend,
  onFocus,
  onFrameChange,
  onCommit,
  onToggleCollapse,
  onClose,
  onDelete,
  onSendFollowUp,
  onClearPendingImage,
  onClearStagedContext,
  onStop,
  onSelectAsk,
  onOpenCard,
  onLocateSource,
  onAppendNote,
  onAddReview,
  onHoverPreview,
}: {
  card: StudioCard;
  childCards: StudioCard[];
  streamingText?: string;
  streaming: boolean;
  errorText?: string;
  pendingImage?: string;
  stagedContext?: StagedFollowUpContext;
  composerFocusTick?: number;
  canAppendNote: boolean;
  canSend: boolean;
  onFocus: () => void;
  onFrameChange: (patch: Partial<StudioFrame>) => void;
  onCommit: () => void;
  onToggleCollapse: () => void;
  onClose: () => void;
  onDelete: () => void;
  onSendFollowUp: (question: string) => void;
  onClearPendingImage?: () => void;
  onClearStagedContext?: () => void;
  onStop: () => void;
  onSelectAsk: (payload: { rect: DOMRect; source: StudioSource }) => void;
  onOpenCard: (cardId: string) => void;
  onLocateSource: (source: StudioSource) => void;
  onAppendNote?: (markdown: string) => void;
  onAddReview?: (kind: 'review' | 'mistake', card: StudioCard) => void;
  onHoverPreview: (info: { text: string; x: number; y: number } | null) => void;
}) {
  const isCustomEmpty = card.messages.length === 0 && !streaming;
  const [detailOpen, setDetailOpen] = useState(isCustomEmpty);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState('');
  const threadRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (composerFocusTick && composerFocusTick > 0) {
      window.requestAnimationFrame(() => {
        composerRef.current?.focus();
      });
    }
  }, [composerFocusTick]);

  useEffect(() => {
    if (threadRef.current && streaming) {
      threadRef.current.scrollTop = threadRef.current.scrollHeight;
    }
  }, [streamingText, streaming]);

  const childHighlights = useMemo<InlineHighlightSpec[]>(
    () =>
      childCards.map((child) => {
        const lastReply = [...child.messages].reverse().find((m) => m.role === 'assistant')?.content ?? child.noteText ?? child.title;
        return {
          id: child.id,
          color: child.color,
          quote: child.source.quote,
          preview: lastReply.replace(/[#*`$>]/g, '').trim().slice(0, 220),
        };
      }),
    [childCards],
  );

  // Apply recursive highlights inside assistant answers of this card
  useEffect(() => {
    const host = threadRef.current;
    if (!host || streaming) return;
    const articles = Array.from(host.querySelectorAll<HTMLElement>('.studio-qa-answer .markdown-preview'));
    const raf = window.requestAnimationFrame(() => {
      for (const article of articles) {
        applyDomHighlights(article, childHighlights);
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [card.messages, childHighlights, streaming]);

  const lastAssistant = [...card.messages].reverse().find((m) => m.role === 'assistant');

  function submit(e?: React.FormEvent) {
    e?.preventDefault();
    const text = draft.trim();
    if ((!text && !pendingImage && !stagedContext) || streaming || !canSend) return;
    setDraft('');
    setNotice('');
    onSendFollowUp(text || (pendingImage ? '请识别并逐步解析这张截图。' : '请结合上述补充内容继续解答。'));
  }

  const canLocate = Boolean(
    card.source.rootId
    || card.source.parentCardId
    || (card.source.surface === 'web' && (card.source.url || card.source.resourceId)),
  );
  const locateBtn = formatLocateLabel(card.source);

  return (
    <SpatialWindow
      className="studio-qa-window"
      frame={card.frame}
      color={card.color}
      title={<span>{card.title}</span>}
      badge={card.model ? <span className="studio-card-model">{card.model}</span> : null}
      onFocus={onFocus}
      onFrameChange={onFrameChange}
      onCommit={onCommit}
      actions={
        <>
          <button type="button" aria-label={card.frame.collapsed ? '展开卡片' : '折叠卡片'} onClick={onToggleCollapse}>
            {card.frame.collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          </button>
          <button type="button" aria-label="删除卡片与高亮" className="is-danger" onClick={onDelete}>
            <Trash2 size={13} />
          </button>
          <button type="button" aria-label="隐藏卡片" onClick={onClose}>
            <X size={14} />
          </button>
        </>
      }
    >
      <div className="studio-qa-inner">
        {(card.source.quote || card.source.rootId || card.source.parentCardId || card.source.surface === 'web' || (card.extraSources && card.extraSources.length > 0)) && (
          <div className="studio-qa-source">
            <button type="button" className="studio-qa-detail-toggle" onClick={() => setDetailOpen((v) => !v)}>
              {detailOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              <span>
                {formatSourceSummary(card.source)}
                {card.extraSources && card.extraSources.length > 0 ? ` · +${card.extraSources.length} 关联来源` : ''}
              </span>
            </button>
            {canLocate && (
              <button
                type="button"
                className="studio-qa-locate"
                title={locateBtn.title}
                onClick={() => onLocateSource(card.source)}
              >
                <MapPin size={12} /> {locateBtn.text}
              </button>
            )}
          </div>
        )}

        {detailOpen && (
          <div className="studio-qa-context-box">
            {card.source.quote && <blockquote>{card.source.quote}</blockquote>}
            {card.source.episodeTitle && (
              <p className="studio-qa-meta-line">分集：{card.source.episode ? `${card.source.episode} · ` : ''}{card.source.episodeTitle}</p>
            )}
            {card.extraSources && card.extraSources.length > 0 && (
              <div className="studio-qa-extra-sources">
                <span>追问关联来源：</span>
                {card.extraSources.map((extra, i) => (
                  <button
                    key={i}
                    type="button"
                    className="studio-qa-extra-pill"
                    title="点击回跳此补充来源"
                    onClick={() => onLocateSource(extra)}
                  >
                    <MapPin size={10} /> {formatExtraSourcePill(extra)}
                  </button>
                ))}
              </div>
            )}
            {card.source.contextSnippet && card.source.contextSnippet !== card.source.quote && (
              <details>
                <summary>附带上下文（{card.source.contextSnippet.length} 字）</summary>
                <p>{card.source.contextSnippet}</p>
              </details>
            )}
          </div>
        )}

        {pendingImage && (
          <div className="studio-qa-image-preview">
            <img src={pendingImage} alt="本轮截图" />
            <small>本轮附图（仅本轮发送，不落盘）</small>
            {onClearPendingImage && (
              <button
                type="button"
                className="studio-qa-chip-remove"
                aria-label="移除本轮截图"
                onClick={onClearPendingImage}
              >
                <X size={12} />
              </button>
            )}
          </div>
        )}

        {stagedContext && (
          <div className="studio-qa-staged-chip" role="status">
            <div className="studio-qa-staged-copy">
              <strong>本轮补充引用 · {stagedContext.label}</strong>
              <span>{stagedContext.quote.slice(0, 120)}{stagedContext.quote.length > 120 ? '…' : ''}</span>
            </div>
            {onClearStagedContext && (
              <button
                type="button"
                className="studio-qa-chip-remove"
                aria-label="移除补充引用"
                onClick={onClearStagedContext}
              >
                <X size={12} />
              </button>
            )}
          </div>
        )}

        <div className="studio-qa-thread" ref={threadRef}>
          {isCustomEmpty && (
            <p className="studio-qa-hint">在下方输入你的具体问题，按 Enter 发送（已自动附带上方选区与段落上下文）。</p>
          )}

          {card.messages.map((msg, idx) => {
            if (msg.role === 'user') {
              // For the initial auto-assembled template prompt, quote & context live in the collapsible header drawer;
              // show only the concise question line (or omit boilerplate once answered so the AI answer leads the card).
              if (idx === 0 && msg.content.includes('【问题】')) {
                const qLine = msg.content.split('【问题】').at(-1)?.trim() ?? '';
                if (!qLine || (card.templateId !== 'tpl-custom' && card.messages.length > 1)) return null;
                return <div key={idx} className="studio-qa-user">{qLine}</div>;
              }
              return <div key={idx} className="studio-qa-user">{msg.content}</div>;
            }
            return (
              <div
                key={idx}
                className="studio-qa-answer"
                onClick={(event) => {
                  const hit = findMarkedCard(event.target);
                  if (!hit) return;
                  event.preventDefault();
                  event.stopPropagation();
                  onOpenCard(hit.cardId);
                }}
                onMouseMove={(event) => {
                  const hit = findMarkedCard(event.target);
                  onHoverPreview(hit?.preview ? { text: hit.preview, x: event.clientX, y: event.clientY } : null);
                }}
                onMouseLeave={() => onHoverPreview(null)}
                onMouseUp={(event) => {
                  const sel = window.getSelection();
                  const container = event.currentTarget;
                  const extracted = extractSelectionWithTex(sel, container);
                  if (!extracted) return;
                  onSelectAsk({
                    rect: extracted.rect,
                    source: {
                      surface: 'card',
                      parentCardId: card.id,
                      title: card.title,
                      quote: extracted.text.slice(0, 2000),
                      contextSnippet: msg.content.slice(0, 2400),
                    },
                  });
                }}
              >
                <MarkdownPreview text={msg.content} />
              </div>
            );
          })}

          {streaming && (
            <div className="studio-qa-answer is-streaming">
              <MarkdownPreview text={streamingText || '正在推导…'} />
            </div>
          )}

          {errorText && (
            <p className="studio-qa-error" role="alert">
              {errorText}
            </p>
          )}
        </div>

        {lastAssistant && !streaming && (
          <div className="studio-qa-actions">
            <button
              type="button"
              onClick={() =>
                void navigator.clipboard
                  .writeText(lastAssistant.content)
                  .then(() => setNotice('已复制'), () => setNotice('复制失败'))
              }
            >
              <Copy size={12} /> 复制
            </button>
            {canAppendNote && onAppendNote && (
              <button
                type="button"
                onClick={() => {
                  onAppendNote(lastAssistant.content);
                  setNotice('已追加到笔记');
                }}
              >
                <FilePlus2 size={12} /> 追加笔记
              </button>
            )}
            {onAddReview && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    onAddReview('review', card);
                    setNotice('已记入复习');
                  }}
                >
                  <BookmarkPlus size={12} /> 复习
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onAddReview('mistake', card);
                    setNotice('已记入错题');
                  }}
                >
                  错题
                </button>
              </>
            )}
            {notice && <small className="studio-qa-notice">{notice}</small>}
          </div>
        )}

        <form className="studio-qa-composer" onSubmit={submit}>
          <textarea
            ref={composerRef}
            rows={1}
            aria-label="卡片追问输入"
            placeholder={
              !canSend
                ? '请先在顶栏连接 ChatGPT 或 API 模型'
                : stagedContext || pendingImage
                  ? '输入结合上方补充内容的追问，按 Enter 发送…'
                  : isCustomEmpty
                    ? '输入关于这段原文的问题…'
                    : '继续追问（也可直接划选上方回答开新卡）…'
            }
            disabled={streaming}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          {streaming ? (
            <button type="button" className="studio-qa-send is-stop" aria-label="停止生成" onClick={onStop}>
              <Square size={13} />
            </button>
          ) : (
            <button
              type="submit"
              className="studio-qa-send"
              aria-label="发送卡片提问"
              disabled={!canSend || (!draft.trim() && !pendingImage && !stagedContext)}
            >
              <ArrowUp size={14} />
            </button>
          )}
        </form>
      </div>
    </SpatialWindow>
  );
}
