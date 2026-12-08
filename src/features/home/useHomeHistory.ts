import { useCallback, useReducer } from 'react';

export const MAX_HOME_HISTORY = 40;

export type HomeHistoryState<T> = {
  readonly past: readonly T[];
  readonly present: T;
  readonly future: readonly T[];
};

export type HomeHistoryOptions<T> = {
  maxPast?: number;
  equals?: (a: T, b: T) => boolean;
};

export type HomeHistoryController<T> = {
  readonly present: T;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly undoCount: number;
  readonly redoCount: number;
  readonly push: (next: T) => void;
  readonly undo: () => void;
  readonly redo: () => void;
  readonly reset: (next: T) => void;
};

export function isStructurallyEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!isStructurallyEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((key) => objA[key] !== undefined);
  const keysB = Object.keys(objB).filter((key) => objB[key] !== undefined);
  if (keysA.length !== keysB.length) return false;

  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!isStructurallyEqual(objA[key], objB[key])) return false;
  }
  return true;
}

function clampMaxPast(maxPast: number | undefined): number {
  if (typeof maxPast !== 'number' || !Number.isFinite(maxPast)) return MAX_HOME_HISTORY;
  return Math.max(1, Math.min(200, Math.floor(maxPast)));
}

export function createHistory<T>(initial: T): HomeHistoryState<T> {
  return {
    past: [],
    present: initial,
    future: [],
  };
}

export function pushHistory<T>(
  state: HomeHistoryState<T>,
  next: T,
  options: HomeHistoryOptions<T> = {},
): HomeHistoryState<T> {
  const equals = options.equals ?? isStructurallyEqual;
  if (equals(state.present, next)) {
    return state;
  }
  const limit = clampMaxPast(options.maxPast);
  const combinedPast = [...state.past, state.present];
  const past = combinedPast.length > limit
    ? combinedPast.slice(combinedPast.length - limit)
    : combinedPast;
  return {
    past,
    present: next,
    future: [],
  };
}

export function undoHistory<T>(state: HomeHistoryState<T>): HomeHistoryState<T> {
  if (state.past.length === 0) return state;
  const previous = state.past[state.past.length - 1];
  return {
    past: state.past.slice(0, -1),
    present: previous,
    future: [state.present, ...state.future],
  };
}

export function redoHistory<T>(state: HomeHistoryState<T>): HomeHistoryState<T> {
  if (state.future.length === 0) return state;
  const [next, ...remainingFuture] = state.future;
  return {
    past: [...state.past, state.present],
    present: next,
    future: remainingFuture,
  };
}

export function resetHistory<T>(next: T): HomeHistoryState<T> {
  return createHistory(next);
}

type HistoryAction<T> =
  | { type: 'push'; next: T; options?: HomeHistoryOptions<T> }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'reset'; next: T };

function historyReducer<T>(state: HomeHistoryState<T>, action: HistoryAction<T>): HomeHistoryState<T> {
  switch (action.type) {
    case 'push':
      return pushHistory(state, action.next, action.options);
    case 'undo':
      return undoHistory(state);
    case 'redo':
      return redoHistory(state);
    case 'reset':
      return resetHistory(action.next);
  }
}

export function useHomeHistory<T>(
  initial: T,
  options?: HomeHistoryOptions<T>,
): HomeHistoryController<T> {
  const [state, dispatch] = useReducer(historyReducer<T>, initial, createHistory);
  const maxPast = options?.maxPast;
  const equals = options?.equals;

  const push = useCallback((next: T) => {
    dispatch({ type: 'push', next, options: { maxPast, equals } });
  }, [maxPast, equals]);

  const undo = useCallback(() => {
    dispatch({ type: 'undo' });
  }, []);

  const redo = useCallback(() => {
    dispatch({ type: 'redo' });
  }, []);

  const reset = useCallback((next: T) => {
    dispatch({ type: 'reset', next });
  }, []);

  return {
    present: state.present,
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
    undoCount: state.past.length,
    redoCount: state.future.length,
    push,
    undo,
    redo,
    reset,
  };
}
