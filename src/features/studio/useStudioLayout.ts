import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StudioDocumentRef } from './studioDocuments.ts';
import {
  classifyReadingScene,
  computeVideoFocusLayout,
  getDefaultSceneLayout,
  loadStudioLayoutPrefs,
  resolveSceneLayout,
  saveStudioLayoutPrefs,
  type SceneLayoutPref,
  type StudioLayoutPrefsMap,
  type StudioReadingScene,
} from './layoutPrefs.ts';

export function useStudioLayout(initialDoc?: StudioDocumentRef, activeDoc?: StudioDocumentRef) {
  // Scene-aware layout preferences (doc / web / video), respecting user manual adjustments
  const layoutPrefsRef = useRef<StudioLayoutPrefsMap | null>(null);
  if (layoutPrefsRef.current === null) {
    layoutPrefsRef.current = loadStudioLayoutPrefs();
  }
  const initialScene = classifyReadingScene(initialDoc);
  const initialLayout = useMemo(
    () => resolveSceneLayout(initialScene, layoutPrefsRef.current ?? {}, typeof window !== 'undefined' ? window.innerWidth : 1380),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Layout panels
  const [dirOpen, setDirOpen] = useState(initialLayout.dirOpen);
  const [dirWidth, setDirWidth] = useState(initialLayout.dirWidth);
  const [readerOpen, setReaderOpen] = useState(true);
  const [readerMax, setReaderMax] = useState(false);
  const [videoFocus, setVideoFocus] = useState(false);
  const [canvasHiddenInFocus, setCanvasHiddenInFocus] = useState(false);
  const preFocusLayoutRef = useRef<SceneLayoutPref | null>(null);
  const [readerWidth, setReaderWidth] = useState(initialLayout.readerWidth);
  const [readerFontPx, setReaderFontPx] = useState(15);

  const activeScene: StudioReadingScene = classifyReadingScene(activeDoc);
  const prevSceneRef = useRef<StudioReadingScene>(initialScene);
  const layoutStateRef = useRef({ dirOpen, dirWidth, readerWidth });
  layoutStateRef.current = { dirOpen, dirWidth, readerWidth };

  const exitVideoFocus = useCallback((restoreLayout = true) => {
    setCanvasHiddenInFocus(false);
    setVideoFocus((wasFocused) => {
      if (!wasFocused) return false;
      const saved = preFocusLayoutRef.current;
      preFocusLayoutRef.current = null;
      if (restoreLayout && saved) {
        setDirOpen(saved.dirOpen);
        setDirWidth(saved.dirWidth);
        setReaderWidth(saved.readerWidth);
      }
      return false;
    });
  }, []);

  const toggleVideoFocus = useCallback(() => {
    if (videoFocus) {
      exitVideoFocus(true);
      return;
    }
    // Reversible Video Focus: widens the player pane while explicitly preserving the right thinking canvas.
    // Never mutates user's saved manual layout preferences in localStorage.
    preFocusLayoutRef.current = { ...layoutStateRef.current };
    setReaderMax(false);
    setReaderOpen(true);
    setCanvasHiddenInFocus(false);
    const focused = computeVideoFocusLayout(typeof window !== 'undefined' ? window.innerWidth : 1380);
    setDirOpen(focused.dirOpen);
    setReaderWidth(focused.readerWidth);
    setVideoFocus(true);
  }, [videoFocus, exitVideoFocus]);

  const persistUserSceneLayout = useCallback(
    (patch: Partial<{ dirOpen: boolean; dirWidth: number; readerWidth: number }>, scene: StudioReadingScene = activeScene) => {
      // Manual adjustment during temporary Video Focus exits focus cleanly and persists the user's explicit geometry
      if (videoFocus) {
        preFocusLayoutRef.current = null;
        setVideoFocus(false);
        setCanvasHiddenInFocus(false);
      }
      const next = {
        ...layoutStateRef.current,
        ...patch,
        userCustomized: true,
      };
      layoutStateRef.current = {
        dirOpen: next.dirOpen,
        dirWidth: next.dirWidth,
        readerWidth: next.readerWidth,
      };
      const nextMap: StudioLayoutPrefsMap = {
        ...(layoutPrefsRef.current ?? {}),
        [scene]: next,
      };
      layoutPrefsRef.current = nextMap;
      saveStudioLayoutPrefs(nextMap);
    },
    [activeScene, videoFocus],
  );

  const resetSceneLayoutToDefault = useCallback(
    (scene: StudioReadingScene = activeScene) => {
      if (videoFocus) exitVideoFocus(false);
      const nextMap: StudioLayoutPrefsMap = { ...(layoutPrefsRef.current ?? {}) };
      delete nextMap[scene];
      layoutPrefsRef.current = nextMap;
      saveStudioLayoutPrefs(nextMap);
      const def = getDefaultSceneLayout(scene, typeof window !== 'undefined' ? window.innerWidth : 1380);
      setDirOpen(def.dirOpen);
      setDirWidth(def.dirWidth);
      setReaderWidth(def.readerWidth);
    },
    [activeScene, videoFocus, exitVideoFocus],
  );

  // When switching between distinct reading scenes (e.g. doc <-> video <-> web), apply that scene's saved preference or smart default.
  // Never overrides a scene where the user has already saved a manual preference, and never alters layout when staying within the same scene.
  useEffect(() => {
    if (prevSceneRef.current === activeScene) return;
    prevSceneRef.current = activeScene;
    if (videoFocus) {
      preFocusLayoutRef.current = null;
      setVideoFocus(false);
      setCanvasHiddenInFocus(false);
    }
    const resolved = resolveSceneLayout(
      activeScene,
      layoutPrefsRef.current ?? {},
      typeof window !== 'undefined' ? window.innerWidth : 1380,
    );
    setDirOpen(resolved.dirOpen);
    setDirWidth(resolved.dirWidth);
    setReaderWidth(resolved.readerWidth);
  }, [activeScene, videoFocus]);

  return {
    dirOpen, setDirOpen,
    dirWidth, setDirWidth, readerOpen, setReaderOpen,
    readerMax, setReaderMax, videoFocus, canvasHiddenInFocus,
    setCanvasHiddenInFocus, readerWidth, setReaderWidth, readerFontPx,
    setReaderFontPx, exitVideoFocus, toggleVideoFocus, persistUserSceneLayout,
    resetSceneLayoutToDefault,
  };
}
