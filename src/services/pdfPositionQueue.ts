import type { Workspace } from '../../shared/workspace.ts';

export type PdfPosition = Workspace['pdfPositions'][number];

export type PdfPositionEntry = {
  rootId: string;
  path: string;
  page: number;
  generation: number;
};

export type PdfPositionQueueState = {
  pending: boolean;
  failed: boolean;
  pendingCount: number;
};

export type PdfPositionQueueOptions = {
  commitBatch: (update: (latest: Workspace) => Workspace) => Promise<boolean>;
  debounceMs?: number;
  onStateChange?: (state: PdfPositionQueueState) => void;
};

export function pdfPositionKey(rootId: string, path: string): string {
  return `${rootId}/${path}`;
}

export function mergePdfPositions(latest: Workspace, batch: readonly PdfPosition[]): Workspace {
  if (!batch.length) return latest;
  const updates = new Map<string, PdfPosition>();
  for (const entry of batch) {
    const page = Math.max(1, Math.min(1_000_000, Math.trunc(entry.page)));
    updates.set(pdfPositionKey(entry.rootId, entry.path), {
      rootId: entry.rootId,
      path: entry.path,
      page,
    });
  }
  const existing = new Map(latest.pdfPositions.map((entry) => [pdfPositionKey(entry.rootId, entry.path), entry.page]));
  let changed = false;
  for (const [key, item] of updates) {
    if (existing.get(key) !== item.page) {
      changed = true;
      break;
    }
  }
  if (!changed) return latest;
  const kept = latest.pdfPositions.filter((entry) => !updates.has(pdfPositionKey(entry.rootId, entry.path)));
  const merged = [...kept, ...updates.values()].slice(-500);
  return { ...latest, pdfPositions: merged };
}

export function createPdfPositionQueue(options: PdfPositionQueueOptions) {
  const debounceMs = options.debounceMs ?? 500;
  const pending = new Map<string, PdfPositionEntry>();
  const waiters = new Set<{ key: string; generation: number; resolve: (saved: boolean) => void }>();
  let nextGeneration = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<boolean> | null = null;
  let lastFailed = false;
  let disposed = false;

  const notify = () => {
    options.onStateChange?.({
      pending: pending.size > 0 || inFlight !== null,
      failed: lastFailed,
      pendingCount: pending.size,
    });
  };

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const settleWaitersForBatch = (batch: readonly PdfPositionEntry[], saved: boolean) => {
    const persistedGen = new Map(batch.map((item) => [pdfPositionKey(item.rootId, item.path), item.generation]));
    for (const waiter of Array.from(waiters)) {
      const gen = persistedGen.get(waiter.key);
      if (gen !== undefined && waiter.generation <= gen) {
        waiters.delete(waiter);
        waiter.resolve(saved);
      }
    }
  };

  const drain = (): Promise<boolean> => {
    if (inFlight) return inFlight;
    const run = (async (): Promise<boolean> => {
      let ok = true;
      notify();
      while (pending.size > 0 && !disposed) {
        const batch = Array.from(pending.values());
        let saved = false;
        try {
          saved = await options.commitBatch((latest) => mergePdfPositions(latest, batch));
        } catch {
          saved = false;
        }
        if (!saved) {
          lastFailed = true;
          ok = false;
          settleWaitersForBatch(batch, false);
          break;
        }
        lastFailed = false;
        // Generation guard: only clear a document's pending entry if no newer page update
        // superseded it while the async workspace commit was in flight.
        for (const item of batch) {
          const key = pdfPositionKey(item.rootId, item.path);
          const current = pending.get(key);
          if (current && current.generation === item.generation) {
            pending.delete(key);
          }
        }
        settleWaitersForBatch(batch, true);
        notify();
      }
      return ok;
    })();
    inFlight = run;
    void run.finally(() => {
      if (inFlight === run) inFlight = null;
      notify();
    });
    return run;
  };

  const schedule = (
    rootId: string,
    path: string,
    page: number,
    opts?: { immediate?: boolean },
  ): Promise<boolean> => {
    if (disposed || !Number.isFinite(page) || page < 1) return Promise.resolve(false);
    const normalizedPage = Math.max(1, Math.min(1_000_000, Math.trunc(page)));
    const key = pdfPositionKey(rootId, path);
    const generation = ++nextGeneration;
    pending.set(key, { rootId, path, page: normalizedPage, generation });
    notify();

    const result = new Promise<boolean>((resolve) => {
      waiters.add({ key, generation, resolve });
    });

    if (opts?.immediate) {
      clearTimer();
      void drain();
    } else {
      clearTimer();
      timer = setTimeout(() => {
        timer = undefined;
        void drain();
      }, debounceMs);
    }
    return result;
  };

  const flush = async (): Promise<boolean> => {
    clearTimer();
    while (inFlight || pending.size > 0) {
      if (inFlight) {
        const ok = await inFlight;
        if (!ok) return false;
      }
      if (pending.size > 0) {
        const ok = await drain();
        if (!ok) return false;
      }
    }
    return !lastFailed;
  };

  const flushForClose = async (): Promise<void> => {
    const ok = await flush();
    if (!ok || pending.size > 0 || lastFailed) {
      throw new Error('PDF 阅读位置尚未保存完成');
    }
  };

  const clear = () => {
    clearTimer();
    pending.clear();
    lastFailed = false;
    for (const waiter of Array.from(waiters)) {
      waiters.delete(waiter);
      waiter.resolve(false);
    }
    notify();
  };

  const revive = () => {
    disposed = false;
  };

  const dispose = () => {
    disposed = true;
    clearTimer();
    for (const waiter of Array.from(waiters)) {
      waiters.delete(waiter);
      waiter.resolve(false);
    }
  };

  return {
    schedule,
    flush,
    flushForClose,
    clear,
    revive,
    dispose,
    get hasPending() { return pending.size > 0 || inFlight !== null; },
    get failed() { return lastFailed; },
    snapshotPending: () => Array.from(pending.values()),
  };
}
