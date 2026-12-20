import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUp,
  BookmarkPlus,
  ChevronDown,
  ChevronUp,
  Copy,
  FilePlus2,
  MapPin,
  Maximize2,
  EyeOff,
  Pencil,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { formatMediaTimestamp, type StudioCard, type StudioFrame, type StudioSource } from '../../../shared/studio.ts';
import MarkdownPreview, { StreamingPreview } from '../notes/MarkdownPreview.tsx';
import { extractSelectionWithTex } from '../ai/selectionTex.ts';
import { applyDomHighlights, findMarkedCard, type InlineHighlightSpec } from './domHighlights.ts';
import { SpatialWindow } from './SpatialWindow.tsx';
import { platform } from '../../platform/adapter.ts';
import { runSingleFlight } from '../../services/singleFlight.ts';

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
  anchorNumber,
  canAppendNote,
  canSend,
  onFocus,
  onFrameChange,
  resolveDragPosition,
  onDragEnd,
  onCommit,
  onToggleCollapse,
  initialDraft,
  onDraftChange,
  onHide,
  onDelete,
  onSendFollowUp,
  onClearPendingImage,
  onAttachImage,
  onRenameCard,
  onClearStagedContext,
  onStop,
  onSelectAsk,
  onOpenCard,
  onLocateSource,
  onAppendNote,
  onAddReview,
  onHoverPreview,
  onExpandedChange,
  closeExpandedTick,
}: {
  card: StudioCard;
  childCards: StudioCard[];
  streamingText?: string;
  streaming: boolean;
  errorText?: string;
  pendingImage?: string;
  stagedContext?: StagedFollowUpContext;
  composerFocusTick?: number;
  anchorNumber?: number;
  canAppendNote: boolean;
  canSend: boolean;
  onFocus: () => void;
  onFrameChange: (patch: Partial<StudioFrame>) => void;
  resolveDragPosition?: (cardId: string, raw: { x: number; y: number }, frame: StudioFrame) => { x: number; y: number; dockSide?: 'left' | 'right' | null };
  onDragEnd?: () => void;
  onCommit: () => void;
  onToggleCollapse: () => void;
  initialDraft?: string;
  onDraftChange: (text: string) => void;
  onHide: () => void;
  onDelete: () => void;
  onSendFollowUp: (question: string) => void;
  onClearPendingImage?: () => void;
  onAttachImage?: (file: File) => void;
  onRenameCard?: (title: string) => void;
  onClearStagedContext?: () => void;
  onStop: () => void;
  onSelectAsk: (payload: { rect: DOMRect; source: StudioSource }) => void;
  onOpenCard: (cardId: string) => void;
  onLocateSource: (source: StudioSource) => void;
  onAppendNote?: (markdown: string) => void;
  onAddReview?: (kind: 'review' | 'mistake', card: StudioCard) => Promise<boolean>;
  onHoverPreview: (info: { text: string; x: number; y: number } | null) => void;
  onExpandedChange?: (open: boolean) => void;
  closeExpandedTick?: number;
}) {
  const isCustomEmpty = card.messages.length === 0 && !streaming;
  const [detailOpen, setDetailOpen] = useState(isCustomEmpty);
  const [draft, setLocalDraft] = useState(initialDraft ?? '');
  const setDraft = (text: string) => {
    setLocalDraft(text);
    onDraftChange(text);
  };
  const [notice, setNotice] = useState('');
  const [reviewBusy, setReviewBusy] = useState<'review' | 'mistake' | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const threadRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const expandedScrollRef = useRef<{
    index: number;
    offset: number;
    scrollTop: number;
    scrollRatio: number;
    atBottom: boolean;
  } | null>(null);

  const expandedChangeRef = useRef(onExpandedChange);
  expandedChangeRef.current = onExpandedChange;

  const toggleExpanded = useCallback((next: boolean) => {
    if (next === expanded) return;
    const thread = threadRef.current;
    if (thread && thread.scrollTop > 0) {
      const maxScrollTop = Math.max(0, thread.scrollHeight - thread.clientHeight);
      const atBottom = maxScrollTop > 0 && thread.scrollHeight - thread.scrollTop - thread.clientHeight <= 24;
      if (atBottom) {
        expandedScrollRef.current = {
          index: -1,
          offset: 0,
          scrollTop: thread.scrollTop,
          scrollRatio: 1,
          atBottom: true,
        };
      } else {
        const messages = Array.from(thread.querySelectorAll<HTMLElement>(
          ':scope > .studio-qa-user, :scope > .studio-qa-answer',
        ));
        const threadTop = thread.getBoundingClientRect().top;
        const index = messages.findIndex((message) => message.getBoundingClientRect().bottom > threadTop);
        const anchor = index >= 0 ? messages[index] : null;
        expandedScrollRef.current = {
          index,
          offset: anchor ? anchor.getBoundingClientRect().top - threadTop : 0,
          scrollTop: thread.scrollTop,
          scrollRatio: maxScrollTop > 0 ? thread.scrollTop / maxScrollTop : 0,
          atBottom: false,
        };
      }
    } else {
      expandedScrollRef.current = null;
    }
    setExpanded(next);
    if (!next) onHoverPreview(null);
  }, [expanded, onHoverPreview]);

  const prevCloseExpandedTickRef = useRef(closeExpandedTick ?? 0);
  useEffect(() => {
    const nextTick = closeExpandedTick ?? 0;
    if (nextTick > prevCloseExpandedTickRef.current) {
      prevCloseExpandedTickRef.current = nextTick;
      if (expanded) toggleExpanded(false);
    }
  }, [closeExpandedTick, expanded, toggleExpanded]);

  useLayoutEffect(() => {
    const anchor = expandedScrollRef.current;
    expandedScrollRef.current = null;
    const thread = threadRef.current;
    if (!anchor || !thread) return;

    const align = (): boolean => {
      const activeThread = threadRef.current;
      if (!activeThread) return true;
      if (anchor.atBottom) {
        const before = activeThread.scrollTop;
        activeThread.scrollTop = activeThread.scrollHeight;
        return Math.abs(activeThread.scrollTop - before) <= 2
          && activeThread.scrollHeight - activeThread.scrollTop - activeThread.clientHeight <= 2;
      }
      const messages = Array.from(activeThread.querySelectorAll<HTMLElement>(
        ':scope > .studio-qa-user, :scope > .studio-qa-answer',
      ));
      const target = messages[anchor.index];
      if (target) {
        const delta = target.getBoundingClientRect().top - activeThread.getBoundingClientRect().top - anchor.offset;
        if (Math.abs(delta) <= 2) return true;
        const prev = activeThread.scrollTop;
        activeThread.scrollTop = prev + delta;
        return Math.abs(activeThread.scrollTop - prev) < 1;
      }
      const maxScrollTop = Math.max(0, activeThread.scrollHeight - activeThread.clientHeight);
      activeThread.scrollTop = anchor.scrollTop > 0 ? anchor.scrollRatio * maxScrollTop : 0;
      return true;
    };

    // Run synchronously for the initial ballpark position, then always re-check
    // across at least 2 animation frames so we re-align AFTER Chromium's first
    // post-reparent content-visibility: auto layout pass at the new container width.
    align();
    let raf = 0;
    let frame = 0;
    const maxFrames = 6;
    const settle = () => {
      frame += 1;
      const converged = align();
      if ((converged && frame >= 2) || frame >= maxFrames) return;
      raf = window.requestAnimationFrame(settle);
    };
    raf = window.requestAnimationFrame(settle);
    return () => window.cancelAnimationFrame(raf);
  }, [expanded]);

  useEffect(() => {
    expandedChangeRef.current?.(expanded);
    return () => {
      if (expanded) expandedChangeRef.current?.(false);
    };
  }, [expanded]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) toggleExpanded(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expanded, toggleExpanded]);

  useEffect(() => {
    if (!composerFocusTick || composerFocusTick <= 0) return;
    const raf = window.requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [composerFocusTick]);

  const wasStreamingRef = useRef(false);
  useLayoutEffect(() => {
    const thread = threadRef.current;
    if (!thread) return;
    if (streaming) {
      wasStreamingRef.current = true;
      thread.scrollTop = thread.scrollHeight;
      return;
    }
    if (wasStreamingRef.current) {
      wasStreamingRef.current = false;
      let raf = 0;
      let remaining = 2;
      const pinBottom = () => {
        const activeThread = threadRef.current;
        if (!activeThread) return;
        activeThread.scrollTop = activeThread.scrollHeight;
        if (remaining <= 0) return;
        remaining -= 1;
        raf = window.requestAnimationFrame(pinBottom);
      };
      pinBottom();
      return () => window.cancelAnimationFrame(raf);
    }
  }, [streamingText, streaming, card.messages.length, expanded]);

  const childHighlights = useMemo<InlineHighlightSpec[]>(
    () =>
      childCards.map((child) => {
        const lastReply = child.messages.findLast((m) => m.role === 'assistant')?.content ?? child.noteText ?? child.title;
        return {
          id: child.id,
          color: child.color,
          quote: child.source.quote,
          preview: lastReply.replace(/[#*`$>]/g, '').trim().slice(0, 220),
        };
      }),
    [childCards],
  );

  const hadHighlightsRef = useRef(false);

  // Apply recursive highlights inside assistant answers of this card
  useEffect(() => {
    const host = threadRef.current;
    if (!host || streaming) return;
    if (childHighlights.length === 0 && !hadHighlightsRef.current) return;
    const articles = Array.from(host.querySelectorAll<HTMLElement>('.studio-qa-answer .markdown-preview'));
    const raf = window.requestAnimationFrame(() => {
      for (const article of articles) {
        applyDomHighlights(article, childHighlights);
      }
      hadHighlightsRef.current = childHighlights.length > 0;
    });
    return () => window.cancelAnimationFrame(raf);
  }, [card.messages, childHighlights, streaming, card.frame.collapsed, expanded]);

  const lastAssistant = card.messages.findLast((m) => m.role === 'assistant');

  const startTitleEdit = () => {
    if (!onRenameCard) return;
    setTitleDraft(card.title);
    setTitleEditing(true);
  };

  const commitTitle = () => {
    setTitleEditing(false);
    const next = titleDraft.trim().slice(0, 120);
    if (next && next !== card.title) onRenameCard?.(next);
  };

  const titleNode = titleEditing ? (
    <input
      className="studio-title-input"
      aria-label="卡片标题"
      autoFocus
      maxLength={120}
      value={titleDraft}
      onChange={(e) => setTitleDraft(e.target.value)}
      onBlur={commitTitle}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          commitTitle();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          setTitleEditing(false);
        }
      }}
    />
  ) : (
    <span className="studio-title-text" title={onRenameCard ? '双击修改标题' : undefined} onDoubleClick={startTitleEdit}>
      {card.title}
    </span>
  );

  function submit(e?: React.FormEvent) {
    e?.preventDefault();
    const text = draft.trim();
    if ((!text && !pendingImage && !stagedContext) || streaming || !canSend) return;
    setDraft('');
    setNotice('');
    onSendFollowUp(text || (pendingImage ? '请识别并逐步解析这张截图。' : '请结合上述补充内容继续解答。'));
  }

  async function addReview(kind: 'review' | 'mistake') {
    if (!onAddReview) return;
    await runSingleFlight({
      busy: reviewBusy !== null,
      setBusy: (busy) => setReviewBusy(busy ? kind : null),
      operation: () => onAddReview(kind, card),
      pending: () => setNotice('正在保存…'),
      success: () => setNotice(kind === 'review' ? '已记入复习' : '已记入错题'),
      failure: () => setNotice('未保存，请重试或检查 300 条上限。'),
      rejected: () => setNotice('保存失败，请重试。'),
    });
  }

  const canLocate = Boolean(
    card.source.rootId
    || card.source.parentCardId
    || (card.source.surface === 'web' && (card.source.url || card.source.resourceId)),
  );
  const locateBtn = formatLocateLabel(card.source);

  // The sheet and the canvas share a single mounted conversation. Moving
  // its portal host avoids parsing every past answer and formula on each toggle.
  const [host] = useState(() => {
    const element = document.createElement('div');
    element.className = 'studio-qa-slot';
    return element;
  });
  const mount = useCallback((slot: HTMLDivElement | null) => {
    if (slot) slot.appendChild(host);
  }, [host]);
  const slot = <div className="studio-qa-slot" ref={mount} />;
  const qaInner = (
    <div className="studio-qa-inner" onPointerDown={expanded ? undefined : onFocus}>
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
                title={anchorNumber ? `${locateBtn.title}（原文序号 #${anchorNumber}）` : locateBtn.title}
                onClick={() => {
                  if (expanded) toggleExpanded(false);
                  onLocateSource(card.source);
                }}
              >
                <MapPin size={12} /> {locateBtn.text}{anchorNumber ? ` #${anchorNumber}` : ''}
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
                    onClick={() => {
                      if (expanded) toggleExpanded(false);
                      onLocateSource(extra);
                    }}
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

        <div className="studio-qa-thread studio-qa-body" ref={threadRef}>
          {isCustomEmpty && (
            <p className="studio-qa-hint">在下方输入问题，按 Enter 发送。
              {card.source.surface !== 'free' && card.source.quote && '提问时会附上所选原文。'}</p>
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
                  onHoverPreview(null);
                  if (expanded) toggleExpanded(false);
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
              <StreamingPreview text={streamingText || '正在推导…'} />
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
                void platform
                  .copyText(lastAssistant.content)
                  .then((ok) => setNotice(ok ? '已复制' : '复制失败'))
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
                  disabled={reviewBusy !== null}
                  onClick={() => void addReview('review')}
                >
                  <BookmarkPlus size={12} /> 复习
                </button>
                <button
                  type="button"
                  disabled={reviewBusy !== null}
                  onClick={() => void addReview('mistake')}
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
                ? '请先在顶栏连接模型'
                : stagedContext || pendingImage
                  ? '结合上方补充内容追问…'
                  : isCustomEmpty
                    ? (card.source.surface === 'free' ? '输入你的问题…' : '输入关于这段原文的问题…')
                    : '继续追问，或划选回答开新卡…'
            }
            disabled={streaming}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files ?? []).filter((f) => /^image\/(png|jpeg|webp)$/i.test(f.type));
              if (!files.length || !onAttachImage) return;
              e.preventDefault();
              onAttachImage(files[0]);
            }}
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
  );

  const shell = expanded ? createPortal(
      <div
        className="studio-qa-expanded-backdrop"
        role="presentation"
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) toggleExpanded(false);
        }}
      >
        <section
          className="studio-qa-expanded-sheet"
          role="dialog"
          aria-modal="true"
          aria-label={card.title}
          style={{ ['--card-accent' as string]: card.color }}
        >
          <header className="studio-qa-expanded-head">
            <span className="studio-window-dot" aria-hidden="true" />
            <div className="studio-qa-expanded-title">{titleNode}</div>
            {card.model && <span className="studio-card-model">{card.model}</span>}
            <div className="studio-window-actions">
              <button type="button" aria-label="修改标题" title="修改标题" onClick={startTitleEdit}>
                <Pencil size={13} />
              </button>
              <button type="button" aria-label="删除卡片与高亮" title="删除卡片与高亮" className="is-danger" onClick={onDelete}>
                <Trash2 size={13} />
              </button>
              <button
                type="button"
                className="studio-qa-expanded-restore"
                aria-label="关闭精读，返回画布"
                title="关闭精读，保留卡片（Esc）"
                onClick={() => toggleExpanded(false)}
              >
                <X size={14} /> 返回画布
              </button>
            </div>
          </header>
          {slot}
        </section>
      </div>,
      document.body,
    ) : (
    <SpatialWindow
      className="studio-qa-window"
      cardId={card.id}
      frame={card.frame}
      color={card.color}
      title={titleNode}
      badge={card.model ? <span className="studio-card-model">{card.model}</span> : null}
      onFocus={onFocus}
      onFrameChange={onFrameChange}
      resolveDragPosition={resolveDragPosition}
      onDragEnd={onDragEnd}
      onCommit={onCommit}
      actions={
        <>
          <button type="button" aria-label="修改标题" title="修改标题" onClick={startTitleEdit}>
            <Pencil size={13} />
          </button>
          <button type="button" aria-label="展开精读" title="展开精读" onClick={() => toggleExpanded(true)}>
            <Maximize2 size={13} />
          </button>
          <button type="button" aria-label={card.frame.collapsed ? '展开卡片' : '折叠卡片'} onClick={onToggleCollapse}>
            {card.frame.collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          </button>
          <button type="button" aria-label="删除卡片与高亮" title="删除卡片与高亮" className="is-danger" onClick={onDelete}>
            <Trash2 size={13} />
          </button>
          <button type="button" aria-label="隐藏卡片" title="隐藏卡片，可从左侧「卡片」重新打开" onClick={onHide}>
            <EyeOff size={14} />
          </button>
        </>
      }
    >
      {slot}
    </SpatialWindow>
  );
  return <>{shell}{(expanded || !card.frame.collapsed) && createPortal(qaInner, host)}</>;
}
