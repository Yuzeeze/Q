import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isPagesDemo } from '../../services/api.ts';
import { SplitHandle, useSplitWidth } from './SplitHandle.tsx';
import type { AssistantProps } from './Assistant.tsx';

const Assistant = lazy(() => import('./Assistant.tsx'));

export type ReaderAssistantProps = AssistantProps & {
  open: boolean;
  mode?: 'dock' | 'reader';
};

export function ReaderAssistant({ open, mode = 'reader', ...assistantProps }: ReaderAssistantProps) {
  const [visited, setVisited] = useState(false);
  const slotRef = useRef<HTMLDivElement>(null);

  const getMaxWidth = useCallback(() => {
    if (mode === 'dock') return Math.max(320, Math.min(720, Math.round(window.innerWidth - 440)));
    return Math.max(300, Math.min(720, Math.round(window.innerWidth * 0.58)));
  }, [mode]);

  const split = useSplitWidth({
    storageKey: mode === 'dock' ? 'mlw-dock-ai-width' : 'mlw-reader-ai-width',
    defaultWidth: mode === 'dock' ? 415 : 400,
    minWidth: mode === 'dock' ? 320 : 300,
    getMaxWidth,
  });

  useEffect(() => {
    if (open) setVisited(true);
  }, [open]);

  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    if (mode === 'dock') {
      const host = slot.closest<HTMLElement>('.workbench');
      if (!host) return;
      if (open) host.style.setProperty('--chat-width', `${split.width}px`);
      else host.style.removeProperty('--chat-width');
      return () => { host.style.removeProperty('--chat-width'); };
    }
    const dialog = slot.closest<HTMLElement>('.reader-dialog');
    if (!dialog) return;
    if (open) dialog.style.setProperty('--reader-ai-width', `${split.width}px`);
    else dialog.style.removeProperty('--reader-ai-width');
    return () => { dialog.style.removeProperty('--reader-ai-width'); };
  }, [mode, open, split.width]);

  if (isPagesDemo || (!open && !visited)) return null;
  return (
    <div ref={slotRef} className="ai-slot" hidden={!open}>
      <SplitHandle
        className={mode === 'dock' ? 'q-split-dock' : 'q-split-reader'}
        label={mode === 'dock' ? '调整 AI 侧栏宽度' : '调整阅读器 AI 分栏宽度'}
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
