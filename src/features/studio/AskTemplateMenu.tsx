import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { computePosition, flip, offset, shift } from '@floating-ui/dom';
import { BookmarkPlus, Copy, CornerDownRight, StickyNote } from 'lucide-react';
import type { StudioTemplate } from '../../../shared/studio.ts';

export interface AppendCardTarget {
  id: string;
  title: string;
  color: string;
}

export function AskTemplateMenu({
  rect,
  templates,
  label,
  appendTargets,
  defaultAppendCardId,
  onPick,
  onAppendToCard,
  onReview,
  onMistake,
  onCopy,
  onClose,
  onMenuRectChange,
}: {
  rect: DOMRect;
  templates: StudioTemplate[];
  label?: string;
  appendTargets?: AppendCardTarget[];
  defaultAppendCardId?: string;
  onPick: (template: StudioTemplate) => void;
  onAppendToCard?: (cardId: string) => void;
  onReview?: () => void;
  onMistake?: () => void;
  onCopy?: () => void;
  onClose: () => void;
  onMenuRectChange?: (menuRect: DOMRect | null) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const onMenuRectRef = useRef(onMenuRectChange);
  onMenuRectRef.current = onMenuRectChange;
  const [coords, setCoords] = useState<{ x: number; y: number; ready: boolean }>({ x: 0, y: 0, ready: false });
  const visible = templates.filter((t) => t.enabled);

  const [selectedCardId, setSelectedCardId] = useState<string>(
    () => defaultAppendCardId || appendTargets?.[0]?.id || '',
  );

  useEffect(() => {
    if (!appendTargets || appendTargets.length === 0) {
      setSelectedCardId('');
      return;
    }
    if (!appendTargets.some((t) => t.id === selectedCardId)) {
      setSelectedCardId(defaultAppendCardId && appendTargets.some((t) => t.id === defaultAppendCardId)
        ? defaultAppendCardId
        : appendTargets[0].id);
    }
  }, [appendTargets, defaultAppendCardId, selectedCardId]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let active = true;
    const virtualRef = { getBoundingClientRect: () => rect };
    void computePosition(virtualRef, el, {
      placement: 'bottom-start',
      strategy: 'fixed',
      middleware: [
        offset(8),
        flip({ fallbackPlacements: ['right-start', 'top-start', 'left-start'], padding: 12 }),
        shift({ padding: 12, crossAxis: true }),
      ],
    }).then(({ x, y }) => {
      if (!active) return;
      setCoords({ x, y, ready: true });
      window.requestAnimationFrame(() => {
        if (active && ref.current) {
          onMenuRectRef.current?.(ref.current.getBoundingClientRect());
        }
      });
    });
    return () => {
      active = false;
      onMenuRectRef.current?.(null);
    };
  }, [rect]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [onClose]);

  const activeTarget = appendTargets?.find((t) => t.id === selectedCardId) ?? appendTargets?.[0];

  return (
    <div
      ref={ref}
      role="menu"
      aria-label="划词提问模板菜单"
      className="studio-ask-menu"
      style={{
        left: `${coords.x}px`,
        top: `${coords.y}px`,
        visibility: coords.ready ? 'visible' : 'hidden',
      }}
      onMouseDown={(e) => {
        // Keep select dropdown interactive while preventing text-selection blur on menu buttons
        if ((e.target as HTMLElement).tagName !== 'SELECT') e.preventDefault();
      }}
    >
      {label && <div className="studio-ask-menu-head">{label}</div>}
      <div className="studio-ask-menu-list">
        {visible.map((tpl) => (
          <button
            key={tpl.id}
            type="button"
            role="menuitem"
            className="studio-ask-item"
            onClick={() => onPick(tpl)}
          >
            <span className="studio-ask-dot" style={{ background: tpl.color }} aria-hidden="true" />
            <span className="studio-ask-copy">
              <strong style={{ color: tpl.color }}>
                {tpl.kind === 'note' ? <StickyNote size={12} aria-hidden="true" /> : null} {tpl.title}
              </strong>
              <small>{tpl.body}</small>
            </span>
          </button>
        ))}
      </div>

      {onAppendToCard && activeTarget && (
        <div className="studio-ask-append">
          <button
            type="button"
            role="menuitem"
            className="studio-ask-append-btn"
            onClick={() => onAppendToCard(activeTarget.id)}
            title="将此选区或截图作为本轮补充附件加入已有问答卡片（不自动发送）"
          >
            <CornerDownRight size={13} aria-hidden="true" />
            <span className="studio-ask-dot" style={{ background: activeTarget.color }} aria-hidden="true" />
            <span>追加到卡片 · {activeTarget.title}</span>
          </button>
          {appendTargets && appendTargets.length > 1 && (
            <select
              aria-label="选择要追加的目标卡片"
              className="studio-ask-append-select"
              value={activeTarget.id}
              onChange={(e) => setSelectedCardId(e.target.value)}
            >
              {appendTargets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {(onReview || onMistake || onCopy) && (
        <div className="studio-ask-footer">
          {onReview && (
            <button type="button" onClick={onReview}>
              <BookmarkPlus size={12} aria-hidden="true" /> 复习
            </button>
          )}
          {onMistake && (
            <button type="button" onClick={onMistake}>
              错题
            </button>
          )}
          {onCopy && (
            <button type="button" onClick={onCopy}>
              <Copy size={12} aria-hidden="true" /> 复制
            </button>
          )}
        </div>
      )}
    </div>
  );
}
