import { watch } from 'node:fs';
import type { FSWatcher, WatchOptions } from 'node:fs';
import { basename } from 'node:path';
import { AppError, hasCode } from './filesystem.ts';

const DEFAULT_DEBOUNCE_MS = 400;
const DEFAULT_MAX_WATCHERS = 40;
const DEFAULT_MAX_PATHS_PER_EVENT = 200;
const DEFAULT_MAX_LISTENERS = 64;
const INTERNAL_TEMP_FILE = /^\.mlw-(?:lock-|stale-recover-)?[0-9a-f-]+\.(?:tmp|lock)$/iu;
const RECURSIVE_UNSUPPORTED_CODES = new Set([
  'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
]);

export interface RootWatchEvent {
  rootId: string;
  kind: 'change';
  paths: string[];
  at: number;
}

export type RootWatchListener = (event: RootWatchEvent) => void;

export interface WatchableRoot {
  id: string;
  directory: string;
}

export type FsWatchFn = (
  filename: string,
  options: WatchOptions,
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => FSWatcher;

export interface RootWatcherOptions {
  debounceMs?: number;
  maxWatchers?: number;
  maxPathsPerEvent?: number;
  maxListeners?: number;
  watchFn?: FsWatchFn;
  now?: () => number;
}

interface ActiveWatchEntry {
  rootId: string;
  directory: string;
  recursive: boolean;
  watcher: FSWatcher;
  pendingPaths: Set<string>;
  hasUnnamedChange: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

function normalizeRelativePath(raw: string | Buffer | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  const posix = text.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/^\/+/u, '').trim();
  if (!posix) return null;
  if (INTERNAL_TEMP_FILE.test(basename(posix))) return '';
  return posix;
}

function isRecursiveUnsupported(error: unknown): boolean {
  for (const code of RECURSIVE_UNSUPPORTED_CODES) {
    if (hasCode(error, code)) return true;
  }
  return false;
}

function safeCloseHandle(watcher: FSWatcher): void {
  try {
    watcher.close();
  } catch {
    // Ignore close errors on already-disposed or deleted directories.
  }
}

/**
 * Manages debounced directory watching across authorized workspace roots with
 * graceful non-recursive fallback, bounded watcher/path/listener counts, and
 * leak-free disposal suitable for SSE fan-out.
 */
export class RootWatcher {
  readonly #debounceMs: number;
  readonly #maxWatchers: number;
  readonly #maxPathsPerEvent: number;
  readonly #maxListeners: number;
  readonly #watchFn: FsWatchFn;
  readonly #now: () => number;
  readonly #entries = new Map<string, ActiveWatchEntry>();
  readonly #listeners = new Set<RootWatchListener>();
  #closed = false;

  constructor(options: RootWatcherOptions = {}) {
    this.#debounceMs = Math.max(0, Math.floor(options.debounceMs ?? DEFAULT_DEBOUNCE_MS));
    this.#maxWatchers = Math.max(1, Math.floor(options.maxWatchers ?? DEFAULT_MAX_WATCHERS));
    this.#maxPathsPerEvent = Math.max(1, Math.floor(options.maxPathsPerEvent ?? DEFAULT_MAX_PATHS_PER_EVENT));
    this.#maxListeners = Math.max(1, Math.floor(options.maxListeners ?? DEFAULT_MAX_LISTENERS));
    this.#watchFn = options.watchFn ?? ((dir, opts, listener) => watch(dir, opts, listener));
    this.#now = options.now ?? Date.now;
  }

  /**
   * Starts watching `directory` under `rootId`. Returns `true` when an active
   * watcher is attached, or `false` if closed, over capacity, or unreadable.
   */
  watch(rootId: string, directory: string): boolean {
    if (this.#closed || !rootId || !directory) return false;

    const existing = this.#entries.get(rootId);
    if (existing) {
      if (existing.directory === directory) return true;
      this.unwatch(rootId);
    }

    if (this.#entries.size >= this.#maxWatchers) return false;

    const onEvent = (_eventType: string, filename: string | Buffer | null) => {
      const current = this.#entries.get(rootId);
      if (!current || this.#closed) return;

      const normalized = normalizeRelativePath(filename);
      // Empty string indicates an internal atomicWrite temp file; ignore completely.
      if (normalized === '') return;

      if (normalized === null) {
        current.hasUnnamedChange = true;
      } else if (current.pendingPaths.size < this.#maxPathsPerEvent) {
        current.pendingPaths.add(normalized);
      } else if (!current.pendingPaths.has(normalized)) {
        current.hasUnnamedChange = true;
      }

      if (current.timer !== null) {
        clearTimeout(current.timer);
      }
      current.timer = setTimeout(() => {
        this.#flush(rootId);
      }, this.#debounceMs);
    };

    let recursive = true;
    let handle: FSWatcher;
    try {
      handle = this.#watchFn(directory, { recursive: true, persistent: false }, onEvent);
    } catch (error) {
      if (!isRecursiveUnsupported(error)) {
        return false;
      }
      recursive = false;
      try {
        handle = this.#watchFn(directory, { recursive: false, persistent: false }, onEvent);
      } catch {
        return false;
      }
    }

    const entry: ActiveWatchEntry = {
      rootId,
      directory,
      recursive,
      watcher: handle,
      pendingPaths: new Set(),
      hasUnnamedChange: false,
      timer: null,
    };
    this.#entries.set(rootId, entry);

    handle.on('error', () => {
      if (this.#entries.get(rootId) === entry) {
        this.unwatch(rootId);
      } else {
        safeCloseHandle(handle);
      }
    });

    handle.on('close', () => {
      if (this.#entries.get(rootId) === entry) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        entry.pendingPaths.clear();
        entry.hasUnnamedChange = false;
        this.#entries.delete(rootId);
      }
    });

    return true;
  }

  /**
   * Stops watching `rootId` and cancels any queued debounce timer.
   */
  unwatch(rootId: string): void {
    const entry = this.#entries.get(rootId);
    if (!entry) return;
    this.#entries.delete(rootId);
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.pendingPaths.clear();
    entry.hasUnnamedChange = false;
    safeCloseHandle(entry.watcher);
  }

  /**
   * Reconciles active watchers against the full list of currently authorized roots.
   */
  syncRoots(roots: readonly WatchableRoot[]): { active: string[]; skipped: string[] } {
    if (this.#closed) {
      return { active: [], skipped: roots.map((root) => root.id) };
    }

    const desiredIds = new Set(roots.map((root) => root.id));
    for (const activeId of [...this.#entries.keys()]) {
      if (!desiredIds.has(activeId)) {
        this.unwatch(activeId);
      }
    }

    const active: string[] = [];
    const skipped: string[] = [];
    for (const root of roots) {
      if (this.watch(root.id, root.directory)) {
        active.push(root.id);
      } else {
        skipped.push(root.id);
      }
    }
    return { active, skipped };
  }

  /**
   * Subscribes an SSE event listener. Returns an idempotent unsubscribe callback.
   */
  subscribe(listener: RootWatchListener): () => void {
    if (this.#closed) return () => undefined;
    if (!this.#listeners.has(listener) && this.#listeners.size >= this.#maxListeners) {
      throw new AppError(503, 'too_many_subscribers', '文件变更订阅连接数已达上限。');
    }
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  getWatchedRootIds(): string[] {
    return [...this.#entries.keys()];
  }

  isRecursive(rootId: string): boolean | undefined {
    return this.#entries.get(rootId)?.recursive;
  }

  listenerCount(): number {
    return this.#listeners.size;
  }

  isClosed(): boolean {
    return this.#closed;
  }

  /**
   * Disposes every active watcher, clears every pending debounce timer, and drops
   * all listeners. Safe to call multiple times.
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    this.#listeners.clear();
    for (const entry of entries) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.pendingPaths.clear();
      entry.hasUnnamedChange = false;
      safeCloseHandle(entry.watcher);
    }
  }

  #flush(rootId: string): void {
    const entry = this.#entries.get(rootId);
    if (!entry || this.#closed) return;
    entry.timer = null;
    if (entry.pendingPaths.size === 0 && !entry.hasUnnamedChange) return;

    const paths = entry.hasUnnamedChange ? [] : [...entry.pendingPaths].sort();
    entry.pendingPaths.clear();
    entry.hasUnnamedChange = false;

    if (this.#listeners.size === 0) return;

    const event: RootWatchEvent = {
      rootId,
      kind: 'change',
      paths,
      at: this.#now(),
    };

    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate misbehaving SSE listeners so other subscribers continue receiving updates.
      }
    }
  }
}

export function createRootWatcher(options?: RootWatcherOptions): RootWatcher {
  return new RootWatcher(options);
}
