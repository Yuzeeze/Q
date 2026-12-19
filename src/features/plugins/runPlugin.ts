import { pluginResultSchema } from '../../../shared/plugins.ts';
import type { PluginContextSlice, PluginResult, PluginSlot } from '../../../shared/plugins.ts';
import { isPagesDemo } from '../../services/api.ts';

type Pending = { resolve: (value: PluginResult) => void; reject: (reason: Error) => void };
type JobPriority = 'interactive' | 'background';
type QueuedJob = {
  code: string;
  slot: PluginSlot;
  action: string | null;
  options?: RunPluginOptions;
  priority: JobPriority;
  coalesceKey?: string;
  resolve: (value: PluginResult) => void;
  reject: (reason: Error) => void;
};

const MAX_PENDING_JOBS = 48;

export class PluginCancelledError extends Error {
  constructor() {
    super('插件任务已被新刷新取代。');
    this.name = 'PluginCancelledError';
  }
}

export function isPluginCancelled(error: unknown): boolean {
  return error instanceof PluginCancelledError;
}

let runner: Promise<Window> | undefined;
const pending = new Map<string, Pending>();
const queued: QueuedJob[] = [];
let running = false;

function getRunner() {
  if (runner) return runner;
  runner = new Promise<Window>((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('title', '插件沙箱');
    frame.src = '/plugin-runtime';

    function receive(event: MessageEvent) {
      if (!frame.contentWindow || event.source !== frame.contentWindow || event.origin !== 'null') return;
      if (event.data?.type === 'mlw-ready') {
        window.clearTimeout(timeout);
        resolve(frame.contentWindow);
      }
      if (event.data?.type !== 'mlw-result') return;
      const job = pending.get(event.data.id);
      if (!job) return;
      pending.delete(event.data.id);
      const parsed = pluginResultSchema.safeParse(event.data.result);
      if (typeof event.data.error === 'string') job.reject(new Error(event.data.error));
      else if (!parsed.success) job.reject(new Error('插件返回的组件结构无效。'));
      else job.resolve(parsed.data);
    }

    function fail(message: string) {
      window.removeEventListener('message', receive);
      frame.remove();
      runner = undefined;
      reject(new Error(message));
    }
    // Electron can take over 3s just to load a cold sandbox. Start the
    // handshake deadline only once the document can receive messages.
    let timeout = window.setTimeout(() => fail('插件沙箱加载超时。'), 15000);
    window.addEventListener('message', receive);
    frame.addEventListener('load', () => {
      window.clearTimeout(timeout);
      timeout = window.setTimeout(() => fail('无法连接插件沙箱。'), 3000);
      frame.contentWindow?.postMessage({ type: 'hello' }, '*');
    }, { once: true });
    document.body.append(frame);
  });
  return runner;
}

async function executeJob(job: QueuedJob): Promise<PluginResult> {
  const frame = await getRunner();
  return new Promise<PluginResult>((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = window.setTimeout(() => {
      pending.delete(id);
      reject(new Error('插件未在规定时间内响应。'));
    }, 2600);
    pending.set(id, {
      resolve: (value) => { window.clearTimeout(timer); resolve(value); },
      reject: (error) => { window.clearTimeout(timer); reject(error); },
    });
    frame.postMessage({
      type: 'run',
      id,
      code: job.code,
      input: {
        ...job.slot,
        action: job.action,
        ...(job.options?.payload !== undefined ? { payload: job.options.payload } : {}),
        ...(job.options?.value !== undefined ? { value: job.options.value } : {}),
        context: job.options?.context ?? {},
        today: new Date().toISOString(),
      },
    }, '*');
  });
}

function dequeueNext(): QueuedJob | undefined {
  const interactiveIndex = queued.findIndex((job) => job.priority === 'interactive');
  if (interactiveIndex >= 0) return queued.splice(interactiveIndex, 1)[0];
  return queued.shift();
}

function pumpQueue() {
  if (running) return;
  const next = dequeueNext();
  if (!next) return;
  running = true;
  void executeJob(next).then(next.resolve, next.reject).finally(() => {
    running = false;
    pumpQueue();
  });
}

/** Cancels queued-but-not-yet-started background jobs matching `coalesceKey`. */
export function cancelPluginJobs(coalesceKey: string): void {
  for (let i = queued.length - 1; i >= 0; i--) {
    const job = queued[i];
    if (job.coalesceKey === coalesceKey && job.priority === 'background') {
      queued.splice(i, 1);
      job.reject(new PluginCancelledError());
    }
  }
}

export type RunPluginOptions = {
  payload?: string;
  value?: string;
  context?: PluginContextSlice;
  priority?: JobPriority;
  coalesceKey?: string;
};

export function runPlugin(
  code: string,
  slot: PluginSlot,
  action: string | null,
  options?: RunPluginOptions,
): Promise<PluginResult> {
  if (isPagesDemo) return Promise.reject(new Error('自定义插件请在本机完整版中使用。'));
  const priority: JobPriority = options?.priority ?? (action === null ? 'background' : 'interactive');
  const coalesceKey = options?.coalesceKey;

  if (priority === 'background' && coalesceKey) {
    cancelPluginJobs(coalesceKey);
  }

  if (queued.length >= MAX_PENDING_JOBS) {
    const oldestBackground = queued.findIndex((job) => job.priority === 'background');
    if (oldestBackground >= 0) {
      const evicted = queued.splice(oldestBackground, 1)[0];
      evicted.reject(new PluginCancelledError());
    } else {
      return Promise.reject(new Error('插件队列繁忙，请稍后再试。'));
    }
  }

  return new Promise<PluginResult>((resolve, reject) => {
    queued.push({ code, slot, action, options, priority, coalesceKey, resolve, reject });
    pumpQueue();
  });
}

export async function runPluginTimed(
  code: string,
  slot: PluginSlot,
  action: string | null,
  options?: RunPluginOptions,
): Promise<{ result: PluginResult; durationMs: number }> {
  const started = performance.now();
  const result = await runPlugin(code, slot, action, options);
  return { result, durationMs: Math.max(1, Math.round(performance.now() - started)) };
}
