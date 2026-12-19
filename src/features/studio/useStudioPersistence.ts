import { useCallback, useEffect, useRef, useState } from 'react';
import { defaultStudioState, type StudioState } from '../../../shared/studio.ts';
import { studioWrites } from './studioWrites.ts';
import { ApiError, isPagesDemo, message } from '../../services/api.ts';

// The caller flushes the old course before advancing activeCourseKeyRef.
export function useStudioPersistence(courseKey: string) {
  const [studio, renderStudio] = useState<StudioState>(() => defaultStudioState(courseKey));
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'local-only' | 'blocked'>('idle');
  const [saveError, setSaveError] = useState('');
  const [studioLoadBlocked, setStudioLoadBlocked] = useState('');
  const saveTimer = useRef<number | undefined>(undefined);
  const pendingSaveStateRef = useRef<StudioState | null>(null);
  const activeCourseKeyRef = useRef(courseKey);
  const studioLoadBlockedRef = useRef(false);
  const studioRef = useRef(studio);
  const setStudio = useCallback((change: StudioState | ((prev: StudioState) => StudioState)) => {
    const next = typeof change === 'function' ? change(studioRef.current) : change;
    studioRef.current = next;
    renderStudio(next);
    return next;
  }, []);
  studioLoadBlockedRef.current = Boolean(studioLoadBlocked);
  const flushPendingSave = useCallback(() => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
    }
    const pending = pendingSaveStateRef.current;
    pendingSaveStateRef.current = null;
    if (pending && !isPagesDemo && !studioLoadBlockedRef.current) {
      const seq = saveSeqRef.current;
      void studioWrites.enqueue(pending).then(() => {
        if (seq === saveSeqRef.current && activeCourseKeyRef.current === pending.courseId) setSaveState('saved');
      }, (err) => {
        if (seq !== saveSeqRef.current || activeCourseKeyRef.current !== pending.courseId) return;
        if (err instanceof ApiError && err.code === 'studio_incompatible') {
          studioLoadBlockedRef.current = true;
          setStudioLoadBlocked(message(err));
          setSaveState('blocked');
        } else {
          setSaveError(message(err));
          setSaveState('local-only');
        }
      });
    }
  }, []);
  useEffect(() => {
    window.addEventListener('q-flush-studio', flushPendingSave);
    return () => window.removeEventListener('q-flush-studio', flushPendingSave);
  }, [flushPendingSave]);

  useEffect(() => {
    if (!saveError) return;
    const warn = (event: Event) => {
      (event as CustomEvent<Promise<void>[]>).detail.push(Promise.reject(new Error('Unsaved canvas')));
    };
    window.addEventListener('q-before-close', warn);
    return () => window.removeEventListener('q-before-close', warn);
  }, [saveError]);

  const saveSeqRef = useRef(0);
  const persistStudio = useCallback((next: StudioState, immediate = false) => {
    if (isPagesDemo || studioLoadBlockedRef.current) return;
    if (next.courseId !== activeCourseKeyRef.current) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    pendingSaveStateRef.current = next;
    saveSeqRef.current++;
    setSaveError('');
    setSaveState('saving');
    if (immediate) flushPendingSave();
    else saveTimer.current = window.setTimeout(flushPendingSave, 300);
  }, [flushPendingSave]);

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
    activeCourseKeyRef, persistStudio, updateStudio, flushPendingSave,
  };
}
