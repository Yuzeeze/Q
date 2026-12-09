import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { idSchema, relativePathSchema } from '../../shared/actions.ts';
import { isPagesDemo } from './api.ts';

const eventSchema = z.object({ rootId: idSchema, paths: z.array(relativePathSchema).max(200) });
const RETRY_DELAYS = [1000, 2000, 4000, 10000] as const;
type Subscription = { rootId: string; path: string; refresh: () => void };
const subscriptions = new Set<Subscription>();
let connection: EventSource | undefined;
let retry: number | undefined;
let attempt = 0;

function resync() {
  for (const subscription of subscriptions) subscription.refresh();
}

function connect() {
  if (connection || !subscriptions.size) return;
  const source = new EventSource('/api/watch/events');
  connection = source;
  source.onopen = () => {
    if (connection !== source) return;
    attempt = 0;
    resync();
  };
  source.onerror = () => {
    if (connection !== source) return;
    source.close();
    connection = undefined;
    const delay = RETRY_DELAYS[Math.min(attempt++, RETRY_DELAYS.length - 1)];
    retry = window.setTimeout(() => {
      retry = undefined;
      connect();
    }, delay);
  };
  source.addEventListener('roots-changed', resync);
  source.addEventListener('root-revoked', resync);
  source.addEventListener('resync', resync);
  source.addEventListener('root-change', (event: MessageEvent<string>) => {
    if (connection !== source) return;
    let data: unknown;
    try { data = JSON.parse(event.data); }
    catch { return; }
    const parsed = eventSchema.safeParse(data);
    if (!parsed.success) return;
    const { rootId, paths } = parsed.data;
    for (const subscription of subscriptions) {
      if (subscription.rootId !== rootId) continue;
      // Windows file system aliases can differ in case from the configured path.
      const base = subscription.path.toLowerCase();
      const affected = !base || !paths.length || paths.some((name) => {
        const path = name.toLowerCase();
        return path === base || path.startsWith(base + '/') || base.startsWith(path + '/');
      });
      if (affected) subscription.refresh();
    }
  });
}

export function useRootWatch(rootId: string | undefined, path: string, refresh: () => void) {
  const callback = useRef(refresh);
  callback.current = refresh;
  useEffect(() => {
    if (isPagesDemo || !rootId || typeof EventSource === 'undefined') return;
    const subscription = { rootId, path, refresh: () => callback.current() };
    subscriptions.add(subscription);
    if (retry === undefined) connect();
    return () => {
      subscriptions.delete(subscription);
      if (subscriptions.size) return;
      window.clearTimeout(retry);
      retry = undefined;
      attempt = 0;
      connection?.close();
      connection = undefined;
    };
  }, [rootId, path]);
}
