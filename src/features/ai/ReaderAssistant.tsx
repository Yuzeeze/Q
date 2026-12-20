import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isPagesDemo } from '../../services/api.ts';
import { SplitHandle, useSplitWidth } from './SplitHandle.tsx';
import type { AssistantProps } from './contracts.ts';

const Assistant = lazy(() => import('./Assistant.tsx'));

export type ReaderAssistantProps = AssistantProps & {
  open: boolean;
};

export function ReaderAssistant({ open, ...assistantProps }: ReaderAssistantProps) {
  const [visited, setVisited] = useState(false);
  const slotRef = useRef<HTMLDivElement>(null);

  const getMaxWidth = useCallback(() =>
    Math.max(300, Math.min(720, Math.round(window.innerWidth * 0.58))), []);

  const split = useSplitWidth({
    storageKey: 'mlw-reader-ai-width',
    defaultWidth: 400,
    minWidth: 300,
    getMaxWidth,
  });

  useEffect(() => {
    if (open) setVisited(true);
  }, [open]);

  useLayoutEffect(() => {
    const dialog = slotRef.current?.closest<HTMLElement>('.reader-dialog');
    if (!dialog) return;
    if (open) dialog.style.setProperty('--reader-ai-width', `${split.width}px`);
    else dialog.style.removeProperty('--reader-ai-width');
    return () => { dialog.style.removeProperty('--reader-ai-width'); };
  }, [open, split.width]);

  if (isPagesDemo || (!open && !visited)) return null;
  return (
    <div ref={slotRef} className="ai-slot" hidden={!open}>
      <SplitHandle
        className="q-split-reader"
        label="调整阅读器 AI 分栏宽度"
        width={split.width}
        min={split.min}
        max={split.max}
        onChange={split.setWidth}
        onReset={split.reset}
      />
      <Suspense fallback={<p>加载 AI 助手…</p>}>
        <Assistant {...assistantProps} />
      </Suspense>
    </div>
  );
}
