import { useState } from 'react';
import { BookmarkPlus, ChevronDown, ChevronUp, MapPin, Trash2, EyeOff } from 'lucide-react';
import { formatMediaTimestamp, type StudioCard, type StudioFrame, type StudioSource } from '../../../shared/studio.ts';
import { SpatialWindow } from './SpatialWindow.tsx';
import { runSingleFlight } from '../../services/singleFlight.ts';

export function NoteCardWindow({
  card,
  onFocus,
  onFrameChange,
  resolveDragPosition,
  onDragEnd,
  onCommit,
  onToggleCollapse,
  onHide,
  onDelete,
  onChangeText,
  onLocateSource,
  onAddReview,
}: {
  card: StudioCard;
  onFocus: () => void;
  onFrameChange: (patch: Partial<StudioFrame>) => void;
  resolveDragPosition?: (cardId: string, raw: { x: number; y: number }, frame: StudioFrame) => { x: number; y: number; dockSide?: 'left' | 'right' | null };
  onDragEnd?: () => void;
  onCommit: () => void;
  onToggleCollapse: () => void;
  onHide: () => void;
  onDelete: () => void;
  onChangeText: (text: string, persist?: boolean) => void;
  onLocateSource: (source: StudioSource) => void;
  onAddReview?: (kind: 'review' | 'mistake', card: StudioCard) => Promise<boolean>;
}) {
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewNotice, setReviewNotice] = useState('');
  async function addReview() {
    if (!onAddReview) return;
    await runSingleFlight({
      busy: reviewBusy,
      setBusy: setReviewBusy,
      operation: () => onAddReview('review', card),
      pending: () => setReviewNotice('正在保存…'),
      success: () => setReviewNotice('已加入复习清单'),
      failure: () => setReviewNotice('未保存，请重试或检查 300 条上限。'),
      rejected: () => setReviewNotice('保存失败，请重试。'),
    });
  }
  return (
    <SpatialWindow
      className="studio-note-window"
      cardId={card.id}
      frame={card.frame}
      color={card.color}
      title={<span>{card.title}</span>}
      onFocus={onFocus}
      onFrameChange={onFrameChange}
      resolveDragPosition={resolveDragPosition}
      onDragEnd={onDragEnd}
      onCommit={onCommit}
      actions={
        <>
          {onAddReview && (
            <button type="button" title="加入复习清单" aria-label="加入复习清单" disabled={reviewBusy} onClick={() => void addReview()}>
              <BookmarkPlus size={13} />
            </button>
          )}
          <button type="button" aria-label={card.frame.collapsed ? '展开便签' : '折叠便签'} onClick={onToggleCollapse}>
            {card.frame.collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          </button>
          <button type="button" aria-label="删除便签与高亮" title="删除便签与高亮" className="is-danger" onClick={onDelete}>
            <Trash2 size={13} />
          </button>
          <button type="button" aria-label="隐藏便签" title="隐藏便签，可从左侧「卡片」重新打开" onClick={onHide}>
            <EyeOff size={14} />
          </button>
        </>
      }
    >
      <div className="studio-note-inner">
        {(card.source.quote || card.source.surface === 'web') && (
          <div className="studio-note-quote">
            <span>「{(card.source.quote || card.source.title).slice(0, 72)}{(card.source.quote || card.source.title).length > 72 ? '…' : ''}」</span>
            {(card.source.rootId || card.source.parentCardId || (card.source.surface === 'web' && (card.source.url || card.source.resourceId))) && (
              <button type="button" onClick={() => onLocateSource(card.source)}>
                <MapPin size={11} />{' '}
                {card.source.surface === 'web' && typeof card.source.timestampSec === 'number'
                  ? `${card.source.episode ? `${card.source.episode} ` : ''}${formatMediaTimestamp(card.source.timestampSec)}`
                  : '原文'}
              </button>
            )}
          </div>
        )}
        <textarea
          aria-label="便签内容"
          placeholder="记录你的直觉、反例或推导备忘…"
          value={card.noteText ?? ''}
          onChange={(e) => onChangeText(e.target.value, false)}
          onBlur={(e) => onChangeText(e.target.value, true)}
        />
        {reviewNotice && <small className="studio-note-review-notice" role="status">{reviewNotice}</small>}
      </div>
    </SpatialWindow>
  );
}
