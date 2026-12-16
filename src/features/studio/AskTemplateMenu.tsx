import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { computePosition, flip, offset, shift } from '@floating-ui/dom';
import { BookmarkPlus, Copy, StickyNote } from 'lucide-react';
import type { StudioTemplate } from '../../../shared/studio.ts';

export function AskTemplateMenu({
  rect,
  templates,
  label,
  onPick,
  onReview,
  onMistake,
  onCopy,
  onClose,
}: {
  rect: DOMRect;
  templates: StudioTemplate[];
  label?: string;
  onPick: (template: StudioTemplate) => void;
  onReview?: () => void;
  onMistake?: () => void;
  onCopy?: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ x: number; y: number; ready: boolean }>({ x: 0, y: 0, ready: false });
  const visible = templates.filter((t) => t.enabled);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let active = true;
    const virtualRef = { getBoundingClientRect: () => rect };
    void computePosition(virtualRef, el, {
      placement: 'bottom-start',
      strategy: 'fixed',
      middleware: [offset(8), flip({ padding: 12 }), shift({ padding: 12 })],
    }).then(({ x, y }) => {
      if (active) setCoords({ x, y, ready: true });
    });
    return () => { active = false; };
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
      onMouseDown={(e) => e.preventDefault()}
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
