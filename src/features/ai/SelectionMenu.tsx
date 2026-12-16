import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { computePosition, flip, offset, shift } from '@floating-ui/dom';
import { BookMarked, Copy, Sparkles } from 'lucide-react';

export interface SelectionMenuAnchor {
  rect: DOMRect;
  text: string;
}

export function SelectionMenu({
  anchor,
  onAskAi,
  onReview,
  onMistake,
  onCopy,
  onDismiss,
}: {
  anchor: SelectionMenuAnchor | null;
  onAskAi?: () => void;
  onReview?: () => void;
  onMistake?: () => void;
  onCopy?: () => void;
  onDismiss: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ x: number; y: number; ready: boolean }>({ x: 0, y: 0, ready: false });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!anchor || !el) return;
    let active = true;
    const boundary = el.closest('dialog') ?? 'clippingAncestors';
    const virtualRef = {
      getBoundingClientRect: () => anchor.rect,
    };
    void computePosition(virtualRef, el, {
      placement: 'top-start',
      strategy: 'fixed',
      middleware: [
        offset(8),
        flip({ padding: 12, boundary }),
        shift({ padding: 12, boundary }),
      ],
    }).then(({ x, y }) => {
      if (active) setCoords({ x, y, ready: true });
    });
    return () => { active = false; };
  }, [anchor]);

  useEffect(() => {
    if (!anchor) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onDismiss();
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) return;
      // Dismiss when user clicks outside the floating menu (e.g. into toolbar or AI chat)
      if (target instanceof Element && target.closest('.q-assistant, .row, .dialog-header')) {
        onDismiss();
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [anchor, onDismiss]);

  if (!anchor) return null;

  return (
    <div
      ref={menuRef}
      role="toolbar"
      aria-label="划词快捷操作"
      className="q-selection-menu"
      style={{
        left: `${coords.x}px`,
        top: `${coords.y}px`,
        visibility: coords.ready ? 'visible' : 'hidden',
      }}
      onMouseDown={(e) => e.preventDefault()}
    >
      {onAskAi && (
        <button type="button" className="q-sel-primary" onClick={onAskAi}>
          <Sparkles size={13} aria-hidden="true" /> 划词问 AI
        </button>
      )}
      {onReview && (
        <button type="button" onClick={onReview}>
          <BookMarked size={13} aria-hidden="true" /> 复习
        </button>
      )}
      {onMistake && (
        <button type="button" onClick={onMistake}>
          错题
        </button>
      )}
      {onCopy && (
        <button type="button" onClick={onCopy} aria-label="复制选中内容">
          <Copy size={13} aria-hidden="true" /> 复制
        </button>
      )}
    </div>
  );
}
