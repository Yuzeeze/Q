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
import type { StudioCard, StudioFrame, StudioSource } from '../../../shared/studio.ts';
import MarkdownPreview from '../notes/MarkdownPreview.tsx';
import { extractSelectionWithTex } from '../ai/selectionTex.ts';
import { applyDomHighlights, findMarkedCard, type InlineHighlightSpec } from './domHighlights.ts';
import { SpatialWindow } from './SpatialWindow.tsx';

export function QaCardWindow({
  card,
  childCards,
  streamingText,
  streaming,
  errorText,
  pendingImage,
  canAppendNote,
  canSend,
  onFocus,
  onFrameChange,
  onCommit,
  onToggleCollapse,
  onClose,
  onDelete,
  onSendFollowUp,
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
  canAppendNote: boolean;
  canSend: boolean;
  onFocus: () => void;
  onFrameChange: (patch: Partial<StudioFrame>) => void;
  onCommit: () => void;
  onToggleCollapse: () => void;
  onClose: () => void;
  onDelete: () => void;
  onSendFollowUp: (question: string) => void;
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
    if ((!text && !pendingImage) || streaming || !canSend) return;
    setDraft('');
    setNotice('');
    onSendFollowUp(text || '请识别并逐步解析这张题目截图。');
  }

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
        {(card.source.quote || card.source.rootId || card.source.parentCardId) && (
          <div className="studio-qa-source">
            <button type="button" className="studio-qa-detail-toggle" onClick={() => setDetailOpen((v) => !v)}>
              {detailOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              <span>原文摘录 · {card.source.title}{card.source.page ? ` 第 ${card.source.page} 页` : card.source.heading ? ` · ${card.source.heading}` : ''}</span>
            </button>
            {(card.source.rootId || card.source.parentCardId) && (
              <button
                type="button"
                className="studio-qa-locate"
                title="跳回原文位置"
                onClick={() => onLocateSource(card.source)}
              >
                <MapPin size={12} /> 定位原文
              </button>
            )}
          </div>
        )}

        {detailOpen && (
          <div className="studio-qa-context-box">
            {card.source.quote && <blockquote>{card.source.quote}</blockquote>}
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
            <small>本轮附图（不存原图）</small>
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
            rows={1}
            aria-label="卡片追问输入"
            placeholder={
              !canSend
                ? '请先在顶栏连接 ChatGPT 或 API 模型'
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
              disabled={!canSend || (!draft.trim() && !pendingImage)}
            >
              <ArrowUp size={14} />
            </button>
          )}
        </form>
      </div>
    </SpatialWindow>
  );
}
