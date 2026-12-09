import type { ServerResponse } from 'node:http';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { relativePathSchema } from '../shared/actions.ts';
import { AppError } from './filesystem.ts';
import { createRootWatcher } from './watcher.ts';
import type { WatchableRoot } from './watcher.ts';

const CONNECTION_LIMIT = 16;
const HEARTBEAT_MS = 25_000;

export function createWatchStreams(invalidateRoot: (rootId: string) => void) {
  const watcher = createRootWatcher();
  const connections = new Map<ServerResponse, { blocked: boolean; missed: boolean }>();
  let known = new Map<string, string>();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  function write(response: ServerResponse, value: string) {
    const state = connections.get(response);
    if (!state || response.destroyed || response.writableEnded) return;
    if (state.blocked) { state.missed = true; return; }
    if (!response.write(value)) state.blocked = true;
  }

  function broadcast(event: string, data: object) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const response of connections.keys()) write(response, frame);
  }

  watcher.subscribe(({ rootId, paths, at }) => {
    invalidateRoot(rootId);
    const safe = paths.every((path) => relativePathSchema.safeParse(path).success) ? paths : [];
    broadcast('root-change', { rootId, paths: safe, at });
  });

  function syncRoots(roots: readonly WatchableRoot[], force = false) {
    if (closed) return;
    const next = new Map(roots.map(({ id, directory }) => [id, directory]));
    const changed = next.size !== known.size || Array.from(next).some(([id, directory]) => known.get(id) !== directory);
    for (const [id, directory] of known) {
      if (next.get(id) !== directory) invalidateRoot(id);
      if (!next.has(id)) broadcast('root-revoked', { rootId: id });
    }
    for (const id of next.keys()) if (!known.has(id)) invalidateRoot(id);
    known = next;
    const result = watcher.syncRoots(roots);
    if (changed || force) broadcast('roots-changed', result);
  }

  function attach(request: FastifyRequest, reply: FastifyReply) {
    if (closed) throw new AppError(503, 'watch_unavailable', '目录监听正在关闭。');
    if (connections.size >= CONNECTION_LIMIT) throw new AppError(429, 'watch_connections_exceeded', '目录监听连接数已达上限。');
    request.raw.setTimeout(0);
    const response = reply.raw;
    const state = { blocked: false, missed: false };
    const onDrain = () => {
      state.blocked = false;
      if (state.missed) {
        state.missed = false;
        write(response, 'event: resync\ndata: {}\n\n');
      }
    };
    const onClose = () => {
      response.off('drain', onDrain);
      response.off('error', onError);
      connections.delete(response);
      if (!connections.size && heartbeat) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    };
    const onError = () => response.destroy();
    reply.hijack();
    connections.set(response, state);
    response.once('close', onClose);
    response.on('drain', onDrain);
    response.on('error', onError);
    const headers = {
      ...reply.getHeaders(),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    };
    for (const [key, value] of Object.entries(headers)) if (value !== undefined) response.setHeader(key, value);
    response.writeHead(200);
    write(response, ': connected\n\n');
    heartbeat ??= setInterval(() => {
      for (const [client, current] of connections) {
        if (current.blocked) client.destroy();
        else write(client, ': keepalive\n\n');
      }
    }, HEARTBEAT_MS);
    heartbeat.unref();
  }

  function close() {
    closed = true;
    watcher.close();
    clearInterval(heartbeat);
    heartbeat = undefined;
    for (const [response, state] of connections) {
      if (state.blocked) response.destroy();
      else response.end();
    }
  }

  return { attach, syncRoots, close };
}
