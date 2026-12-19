type Props = {
  pane: 'directory' | 'reader';
  width: number;
  sidebarWidth?: number;
  onResize: (width: number) => void;
  onCommit: (width: number) => void;
  onReset?: () => void;
};

export function StudioPaneResizer({ pane, width, sidebarWidth = 0, onResize, onCommit, onReset }: Props) {
  const reader = pane === 'reader';
  const min = reader ? 300 : 180;
  const maxWidth = () => reader ? Math.max(360, window.innerWidth - sidebarWidth - 280) : 420;
  return (
    <div
      className="studio-pane-resizer"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={reader ? '调整原文阅读区宽度（双击恢复当前场景默认宽度）' : '调整资料目录宽度'}
      title={reader ? '拖动调整宽度，双击恢复当前场景默认布局' : undefined}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={reader ? Math.max(400, (typeof window !== 'undefined' ? window.innerWidth : 1380) - 280) : 420}
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const step = reader ? (event.shiftKey ? 48 : 20) : (event.shiftKey ? 40 : 16);
        const next = event.key === 'ArrowLeft' ? Math.max(min, width - step) : Math.min(maxWidth(), width + step);
        onResize(next);
        onCommit(next);
      }}
      onPointerDown={(event) => {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const startX = event.clientX;
        const max = maxWidth();
        let latest = width;
        const move = (e: PointerEvent) => {
          latest = Math.round(Math.max(min, Math.min(max, width + (e.clientX - startX))));
          onResize(latest);
        };
        const finish = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', finish);
          window.removeEventListener('pointercancel', finish);
          if (latest !== width) onCommit(latest);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
      }}
    />
  );
}
