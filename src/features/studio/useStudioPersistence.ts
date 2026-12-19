import { useCallback, useEffect, useRef, useState } from 'react';
import { defaultStudioState, type StudioState } from '../../../shared/studio.ts';
import { studioWrites } from './studioWrites.ts';
import { ApiError, isPagesDemo, message } from '../../services/api.ts';
import type { StudioSession } from './studioSession.ts';

export function useStudioPersistence(courseKey: string, session: StudioSession) {
  const [studio, renderStudio] = useState<StudioState>(() => defaultStudioState(courseKey));
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'local-only' | 'blocked'>('idle');
  const [saveError, setSaveError] = useState('');
  const [studioLoadBlocked, setStudioLoadBlocked] = useState('');
  const saveTimer = useRef<number | undefined>(undefined);
  const pendingSaveStateRef = useRef<StudioState | null>(null);
  const studioLoadBlockedRef = useRef(false);
  const studioRef = useRef(studio);
  const saveSeqRef = useRef(0);
  const setStudio = useCallback((change: StudioState | ((prev: StudioState) => StudioState)) => {
    const next = typeof change === 'function' ? change(studioRef.current) : change;
    studioRef.current = next;
    renderStudio(next);
    return next;
  }, []);
  studioLoadBlockedRef.current = Boolean(studioLoadBlocked);
  const flushPendingSave = useCallback(async () => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
    }
    const flushCourseKey = pendingSaveStateRef.current?.courseId ?? session.courseKey;
    const loadBlocked = studioLoadBlockedRef.current;

    while (true) {
      const pending = pendingSaveStateRef.current;
      let write: Promise<void> | undefined;
      if (pending?.courseId === flushCourseKey) {
        if (isPagesDemo) {
          pendingSaveStateRef.current = null;
          return;
        }
        if (loadBlocked) throw new Error('画布处于只读保护，无法保存尚未落盘的更改。');

        pendingSaveStateRef.current = null;
        const seq = saveSeqRef.current;
        write = studioWrites.enqueue(pending);
        void write.then(() => {
          if (seq === saveSeqRef.current && session.courseKey === pending.courseId) setSaveState('saved');
        }, (err) => {
          // Keep a failed latest snapshot retryable; never replace a newer pending edit.
          if (seq === saveSeqRef.current && !pendingSaveStateRef.current) pendingSaveStateRef.current = pending;
          if (seq !== saveSeqRef.current || session.courseKey !== pending.courseId) return;
          if (err instanceof ApiError && err.code === 'studio_incompatible') {
            studioLoadBlockedRef.current = true;
            setStudioLoadBlocked(message(err));
            setSaveState('blocked');
          } else {
            setSaveError(message(err));
            setSaveState('local-only');
          }
        });
      } else {
        write = studioWrites.pending(flushCourseKey);
      }

      if (!write) return;
      await write;
      const nextPending = pendingSaveStateRef.current;
      if (nextPending?.courseId !== flushCourseKey && !studioWrites.pending(flushCourseKey)) return;
    }
  }, [session]);
  useEffect(() => {
    const flush = () => { void flushPendingSave().catch(() => undefined); };
    window.addEventListener('q-flush-studio', flush);
    return () => window.removeEventListener('q-flush-studio', flush);
  }, [flushPendingSave]);

  useEffect(() => {
    if (!saveError) return;
    const warn = (event: Event) => {
      (event as CustomEvent<Promise<void>[]>).detail.push(Promise.reject(new Error('Unsaved canvas')));
    };
    window.addEventListener('q-before-close', warn);
    return () => window.removeEventListener('q-before-close', warn);
  }, [saveError]);

  const persistStudio = useCallback((next: StudioState, immediate = false) => {
    if (isPagesDemo || studioLoadBlockedRef.current) return;
    const token = session.capture();
    if (next.courseId !== token.courseKey || !session.accepts(token)) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    pendingSaveStateRef.current = next;
    saveSeqRef.current++;
    setSaveError('');
    setSaveState('saving');
    if (immediate) void flushPendingSave().catch(() => undefined);
    else saveTimer.current = window.setTimeout(() => { void flushPendingSave().catch(() => undefined); }, 300);
  }, [flushPendingSave, session]);

  const updateStudio = useCallback(
    (updater: (prev: StudioState) => StudioState, immediate = false) => {
      const prev = studioRef.current;
      const next = setStudio(updater);
      if (next !== prev) persistStudio(next, immediate);
    },
    [persistStudio, setStudio],
  );

  return {
    studio, setStudio, studioRef, saveError, setSaveError, saveState, setSaveState, studioLoadBlocked, setStudioLoadBlocked,
    persistStudio, updateStudio, flushPendingSave,
  };
}
