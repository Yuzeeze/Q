/**
 * Lightweight Cordis-inspired spatiotemporal plugin microkernel for My Learning Workspace.
 *
 * - Spatial composability: plugins declare provided services (`provide`) and dependencies (`inject`).
 *   Dependent child scopes automatically activate when all required services become available and
 *   automatically hibernate & roll back their effects when any dependency disappears.
 * - Temporal composability: every slot, command, listener, service, or custom side effect is recorded
 *   inside its owning plugin scope and disposed in strict LIFO reverse order on unload / hot-reload.
 */

export type Dispose = () => void;

export type CommandContribution = {
  id: string;
  pluginId: string;
  title: string;
  description?: string;
  group: '工作台' | '插件' | '预设' | '导航';
  keywords?: string[];
  run: () => void | Promise<void>;
};

export type SlotContribution<T = unknown> = {
  id: string;
  pluginId: string;
  order: number;
  payload: T;
};

export type KernelEventRecord = {
  at: number;
  event: string;
  source?: string;
  detail?: string;
};

export type PluginRecord = {
  id: string;
  name: string;
  kind: 'core' | 'widget' | 'sandbox';
  version: string;
  signature: string;
  status: 'active' | 'waiting' | 'error';
  waitingFor: string[];
  provides: string[];
  slotCount: number;
  commandCount: number;
  error?: string;
};

export type KernelPluginDef = {
  id: string;
  name: string;
  kind: 'core' | 'widget' | 'sandbox';
  version?: string;
  signature?: string;
  setup: (ctx: PluginContext) => void;
};

export type KernelSnapshot = {
  revision: number;
  plugins: PluginRecord[];
  services: string[];
  commands: CommandContribution[];
  events: KernelEventRecord[];
};

type EventHandler = (payload: unknown) => void;

type ServiceEntry = {
  id: number;
  owner: string;
  value: unknown;
};

type DependencyWatcher = {
  owner: PluginScope;
  deps: readonly string[];
  factory: (ctx: PluginContext, services: Record<string, unknown>) => void;
  child: PluginScope | null;
  resolvedIds: Map<string, number>;
  error?: string;
  active: boolean;
};

class PluginScope {
  readonly pluginId: string;
  readonly root: PluginScope;
  private readonly disposers: Dispose[] = [];
  private disposed = false;

  constructor(pluginId: string, parent?: PluginScope) {
    this.pluginId = pluginId;
    this.root = parent ? parent.root : this;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  track(dispose: Dispose): Dispose {
    if (this.disposed) {
      try { dispose(); } catch { /* Isolate failing cleanup from sibling plugins. */ }
      return () => undefined;
    }
    let called = false;
    const wrapped: Dispose = () => {
      if (called) return;
      called = true;
      const index = this.disposers.indexOf(wrapped);
      if (index >= 0) this.disposers.splice(index, 1);
      dispose();
    };
    this.disposers.push(wrapped);
    return wrapped;
  }

  /** Creates a child scope tracked directly on the parent's disposer stack for strict LIFO. */
  fork(): PluginScope {
    const child = new PluginScope(this.pluginId, this);
    if (this.disposed) {
      child.dispose();
      return child;
    }
    const detach = this.track(() => child.dispose());
    child.track(() => {
      const index = this.disposers.indexOf(detach);
      if (index >= 0) this.disposers.splice(index, 1);
    });
    return child;
  }

  /** Creates a child scope owned by an already-tracked dependency watcher slot. */
  createOwnedChild(): PluginScope {
    const child = new PluginScope(this.pluginId, this);
    if (this.disposed) child.dispose();
    return child;
  }

  /** Strict LIFO cleanup of registered effects and nested child scopes. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    while (this.disposers.length > 0) {
      const fn = this.disposers.pop()!;
      try { fn(); } catch { /* Isolate failing cleanup from sibling plugins. */ }
    }
  }
}

export type PluginContext = {
  readonly pluginId: string;
  effect: (dispose: Dispose) => Dispose;
  provide: <T>(name: string, service: T) => Dispose;
  service: <T>(name: string) => T | undefined;
  inject: (deps: readonly string[], factory: (ctx: PluginContext, services: Record<string, unknown>) => void) => Dispose;
  slot: <T>(name: string, id: string, payload: T, order?: number) => Dispose;
  command: (spec: Omit<CommandContribution, 'pluginId'>) => Dispose;
  on: <T = unknown>(event: string, handler: (payload: T) => void) => Dispose;
  emit: (event: string, payload?: unknown, detail?: string) => void;
};

type MountedPlugin = {
  def: KernelPluginDef;
  signature: string;
  scope: PluginScope;
  provides: Map<string, number>;
  slotCount: number;
  commandCount: number;
  watchers: Set<DependencyWatcher>;
  error?: string;
};

const MAX_EVENT_TRACE = 24;
const noop: Dispose = () => undefined;

export class PluginKernel {
  private readonly plugins = new Map<string, MountedPlugin>();
  private readonly services = new Map<string, ServiceEntry[]>();
  private readonly slots = new Map<string, SlotContribution[]>();
  private readonly commands = new Map<string, CommandContribution>();
  private readonly listeners = new Map<string, Set<EventHandler>>();
  private readonly watchers = new Set<DependencyWatcher>();
  private readonly subscribers = new Set<() => void>();
  private readonly trace: KernelEventRecord[] = [];
  private nextServiceId = 1;
  private serviceVersion = 0;
  private revision = 0;
  private batchDepth = 0;
  private dirty = false;
  private cachedSnapshot: KernelSnapshot | null = null;

  private activeService(name: string): ServiceEntry | undefined {
    const stack = this.services.get(name);
    return stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
  }

  private notify() {
    this.cachedSnapshot = null;
    if (this.batchDepth > 0) {
      this.dirty = true;
      return;
    }
    this.revision++;
    for (const listener of [...this.subscribers]) {
      try { listener(); } catch { /* Keep kernel subscribers isolated. */ }
    }
  }

  private recordEvent(event: string, source?: string, detail?: string) {
    this.trace.unshift({ at: Date.now(), event, source, detail });
    if (this.trace.length > MAX_EVENT_TRACE) this.trace.length = MAX_EVENT_TRACE;
  }

  private batch(run: () => void) {
    this.batchDepth++;
    try {
      run();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && this.dirty) {
        this.dirty = false;
        this.notify();
      }
    }
  }

  private makeContext(mounted: MountedPlugin, scope: PluginScope): PluginContext {
    return {
      pluginId: mounted.def.id,
      effect: (dispose) => scope.track(dispose),
      provide: (name, value) => {
        if (scope.isDisposed) return noop;
        const entry: ServiceEntry = { id: this.nextServiceId++, owner: mounted.def.id, value };
        const stack = this.services.get(name) ?? [];
        stack.push(entry);
        this.services.set(name, stack);
        this.serviceVersion++;
        mounted.provides.set(name, (mounted.provides.get(name) ?? 0) + 1);
        const dispose = scope.track(() => {
          const currentStack = this.services.get(name);
          let topChanged = false;
          if (currentStack) {
            const index = currentStack.indexOf(entry);
            if (index >= 0) {
              topChanged = index === currentStack.length - 1;
              currentStack.splice(index, 1);
              if (currentStack.length === 0) this.services.delete(name);
            }
          }
          const remaining = (mounted.provides.get(name) ?? 1) - 1;
          if (remaining > 0) mounted.provides.set(name, remaining);
          else mounted.provides.delete(name);
          if (topChanged) {
            this.serviceVersion++;
            this.syncWatchers();
          }
          this.notify();
        });
        this.syncWatchers();
        this.notify();
        return dispose;
      },
      service: <T>(name: string) => this.activeService(name)?.value as T | undefined,
      inject: (deps, factory) => {
        if (scope.isDisposed) return noop;
        const watcher: DependencyWatcher = {
          owner: scope,
          deps: [...deps],
          factory,
          child: null,
          resolvedIds: new Map(),
          active: true,
        };
        this.watchers.add(watcher);
        mounted.watchers.add(watcher);
        const dispose = scope.track(() => {
          watcher.active = false;
          watcher.error = undefined;
          this.watchers.delete(watcher);
          mounted.watchers.delete(watcher);
          const stale = watcher.child;
          watcher.child = null;
          watcher.resolvedIds.clear();
          stale?.dispose();
          this.notify();
        });
        this.evaluateWatcher(mounted, watcher);
        return dispose;
      },
      slot: (name, id, payload, order = 100) => {
        if (scope.isDisposed) return noop;
        const list = this.slots.get(name) ?? [];
        const entry: SlotContribution = { id, pluginId: mounted.def.id, order, payload };
        list.push(entry);
        list.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
        this.slots.set(name, list);
        mounted.slotCount++;
        this.notify();
        return scope.track(() => {
          const items = this.slots.get(name);
          if (items) {
            const index = items.indexOf(entry);
            if (index >= 0) items.splice(index, 1);
            if (items.length === 0) this.slots.delete(name);
          }
          mounted.slotCount = Math.max(0, mounted.slotCount - 1);
          this.notify();
        });
      },
      command: (spec) => {
        if (scope.isDisposed) return noop;
        const fullId = `${mounted.def.id}:${spec.id}`;
        const entry: CommandContribution = { ...spec, id: fullId, pluginId: mounted.def.id };
        this.commands.set(fullId, entry);
        mounted.commandCount++;
        this.notify();
        return scope.track(() => {
          if (this.commands.get(fullId) === entry) this.commands.delete(fullId);
          mounted.commandCount = Math.max(0, mounted.commandCount - 1);
          this.notify();
        });
      },
      on: <T = unknown>(event: string, handler: (payload: T) => void) => {
        if (scope.isDisposed) return noop;
        const bucket = this.listeners.get(event) ?? new Set<EventHandler>();
        const wrapped: EventHandler = (payload) => handler(payload as T);
        bucket.add(wrapped);
        this.listeners.set(event, bucket);
        return scope.track(() => {
          bucket.delete(wrapped);
          if (bucket.size === 0) this.listeners.delete(event);
        });
      },
      emit: (event, payload, detail) => {
        this.emit(event, payload, mounted.def.id, detail);
      },
    };
  }

  private evaluateWatcher(mounted: MountedPlugin, watcher: DependencyWatcher): boolean {
    if (!watcher.active || watcher.owner.isDisposed) return false;
    const entries = watcher.deps.map((dep) => [dep, this.activeService(dep)] as const);
    const ready = entries.every(([, entry]) => entry !== undefined);
    const sameIdentity = ready && watcher.child !== null
      && entries.every(([dep, entry]) => watcher.resolvedIds.get(dep) === entry!.id);

    if (sameIdentity) return false;

    if (watcher.child) {
      const stale = watcher.child;
      watcher.child = null;
      watcher.resolvedIds.clear();
      stale.dispose();
    }

    if (!ready) {
      watcher.error = undefined;
      return true;
    }

    if (!watcher.active || watcher.owner.isDisposed) return true;
    const freshEntries = watcher.deps.map((dep) => [dep, this.activeService(dep)] as const);
    if (!freshEntries.every(([, entry]) => entry !== undefined)) return true;

    const child = watcher.owner.createOwnedChild();
    watcher.child = child;
    watcher.error = undefined;
    watcher.resolvedIds = new Map(freshEntries.map(([dep, entry]) => [dep, entry!.id]));
    const resolved = Object.fromEntries(freshEntries.map(([dep, entry]) => [dep, entry!.value]));
    try {
      watcher.factory(this.makeContext(mounted, child), resolved);
    } catch (failure) {
      watcher.error = failure instanceof Error ? failure.message : '插件依赖初始化失败';
      watcher.child = null;
      watcher.resolvedIds.clear();
      child.dispose();
    }
    return true;
  }

  private syncWatchers() {
    // Repeat until fixed point so transitive provide -> inject and service override chains converge cleanly.
    for (let pass = 0; pass < 16; pass++) {
      const beforeVersion = this.serviceVersion;
      let changed = false;
      for (const watcher of [...this.watchers]) {
        const mounted = this.plugins.get(watcher.owner.pluginId);
        if (mounted && this.evaluateWatcher(mounted, watcher)) changed = true;
      }
      if (this.serviceVersion === beforeVersion && !changed) break;
    }
  }

  load(def: KernelPluginDef): Dispose {
    const signature = def.signature ?? `${def.version ?? '1.0.0'}:${def.name}`;
    this.batch(() => {
      if (this.plugins.has(def.id)) this.unload(def.id);
      const scope = new PluginScope(def.id);
      const mounted: MountedPlugin = {
        def,
        signature,
        scope,
        provides: new Map(),
        slotCount: 0,
        commandCount: 0,
        watchers: new Set(),
      };
      this.plugins.set(def.id, mounted);
      try {
        def.setup(this.makeContext(mounted, scope));
        this.recordEvent('plugin:loaded', def.id, def.name);
      } catch (failure) {
        mounted.error = failure instanceof Error ? failure.message : '插件加载失败';
        scope.dispose();
        this.recordEvent('plugin:error', def.id, mounted.error);
      }
      this.syncWatchers();
      this.notify();
    });
    return () => this.unload(def.id);
  }

  unload(id: string): boolean {
    const mounted = this.plugins.get(id);
    if (!mounted) return false;
    this.batch(() => {
      this.plugins.delete(id);
      mounted.scope.dispose();
      this.recordEvent('plugin:unloaded', id, mounted.def.name);
      this.syncWatchers();
      this.notify();
    });
    return true;
  }

  /** Minimal hot-swap: unloads removed or changed plugins and mounts new/updated ones. */
  reconcile(definitions: readonly KernelPluginDef[]): void {
    const desired = new Map(definitions.map((def) => [def.id, def]));
    this.batch(() => {
      for (const id of [...this.plugins.keys()].reverse()) {
        const next = desired.get(id);
        const current = this.plugins.get(id);
        if (!next || !current) {
          this.unload(id);
          continue;
        }
        const nextSig = next.signature ?? `${next.version ?? '1.0.0'}:${next.name}`;
        if (nextSig !== current.signature) this.unload(id);
      }
      for (const def of definitions) {
        if (!this.plugins.has(def.id)) this.load(def);
      }
    });
  }

  getSlot<T = unknown>(name: string): readonly SlotContribution<T>[] {
    return (this.slots.get(name) ?? []) as readonly SlotContribution<T>[];
  }

  getCommands(): readonly CommandContribution[] {
    return [...this.commands.values()];
  }

  getService<T = unknown>(name: string): T | undefined {
    return this.activeService(name)?.value as T | undefined;
  }

  on<T = unknown>(event: string, handler: (payload: T) => void): Dispose {
    const bucket = this.listeners.get(event) ?? new Set<EventHandler>();
    const wrapped: EventHandler = (payload) => handler(payload as T);
    bucket.add(wrapped);
    this.listeners.set(event, bucket);
    return () => {
      bucket.delete(wrapped);
      if (bucket.size === 0) this.listeners.delete(event);
    };
  }

  emit(event: string, payload?: unknown, source = 'host', detail?: string): void {
    this.recordEvent(event, source, detail);
    const bucket = this.listeners.get(event);
    if (bucket) {
      for (const handler of [...bucket]) {
        try { handler(payload); } catch { /* Isolate listener errors. */ }
      }
    }
    this.cachedSnapshot = null;
    this.notify();
  }

  subscribe(listener: () => void): Dispose {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  }

  inspect(): KernelSnapshot {
    if (this.cachedSnapshot) return this.cachedSnapshot;
    const plugins: PluginRecord[] = [...this.plugins.values()].map((mounted) => {
      const missing = new Set<string>();
      let watcherError: string | undefined;
      for (const watcher of mounted.watchers) {
        if (!watcherError && watcher.error) watcherError = watcher.error;
        for (const dep of watcher.deps) {
          if (!this.activeService(dep)) missing.add(dep);
        }
      }
      const error = mounted.error ?? watcherError;
      return {
        id: mounted.def.id,
        name: mounted.def.name,
        kind: mounted.def.kind,
        version: mounted.def.version ?? '1.0.0',
        signature: mounted.signature,
        status: error ? 'error' : missing.size > 0 ? 'waiting' : 'active',
        waitingFor: [...missing],
        provides: [...mounted.provides.keys()],
        slotCount: mounted.slotCount,
        commandCount: mounted.commandCount,
        error,
      };
    });
    this.cachedSnapshot = {
      revision: this.revision,
      plugins,
      services: [...this.services.keys()].sort(),
      commands: [...this.commands.values()],
      events: [...this.trace],
    };
    return this.cachedSnapshot;
  }
}

export const workspaceKernel = new PluginKernel();
