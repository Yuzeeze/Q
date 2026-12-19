import { z } from 'zod';
import type { AiModel, Provider } from '../../shared/ai.ts';
import { appearanceSchema } from '../../shared/appearance.ts';
import { rootSchema } from '../../shared/files.ts';
import type { RootGrant } from '../../shared/files.ts';
import { snapshotSchema } from '../../shared/workspace.ts';
import type { Snapshot, Workspace } from '../../shared/workspace.ts';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const isPagesDemo = import.meta.env?.MODE === 'pages';

export async function api<T>(url: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  if (isPagesDemo) {
    const { demoRequest } = await import('./pagesDemo.ts');
    return await demoRequest(url, method, body, signal) as T;
  }
  const response = await fetch(url, {
    method,
    credentials: 'same-origin',
    signal,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.message ?? '本地服务请求失败。', response.status, data?.code ?? 'request_failed');
  }
  const data = await response.json().catch((failure: unknown) => {
    if (failure instanceof SyntaxError) throw invalidResponse(response.status);
    throw failure;
  });
  if (data === null) throw invalidResponse(response.status);
  return data as T;
}

function invalidResponse(status: number) {
  return new ApiError('本地服务返回了无效的数据。请重试。', status, 'invalid_response');
}

const rootsSchema = z.array(rootSchema);

export async function requestRoots(method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET', body?: RootGrant | string) {
  const result = rootsSchema.safeParse(await api('/api/roots', method, body));
  if (!result.success) throw invalidResponse(200);
  return result.data;
}

const extrasKey = 'mlw-appearance-extras';
const extrasSchema = appearanceSchema.pick({ dialogTransparency: true, dialogTint: true, liquidGlass: true }).extend({ revision: z.uuid() });
type AppearanceExtras = Pick<Workspace['appearance'], 'dialogTransparency' | 'dialogTint' | 'liquidGlass'>;

/** Client-only appearance capabilities and fallback status, outside the persisted Snapshot. */
export type ClientWorkspaceSnapshot = Snapshot & {
  supportsAppearanceExtras: boolean;
  appearanceExtrasTemporary?: boolean;
};

function readSnapshot(value: unknown): ClientWorkspaceSnapshot {
  const snapshot = snapshotSchema.parse(value);
  // The parsed schema fills in defaults, so capability detection uses the actual response.
  const appearance = (value as { workspace: { appearance?: object } }).workspace.appearance;
  return {
    ...snapshot,
    supportsAppearanceExtras: !!appearance && Object.hasOwn(appearance, 'dialogTransparency')
      && Object.hasOwn(appearance, 'dialogTint') && Object.hasOwn(appearance, 'liquidGlass'),
  };
}

function withExtras(snapshot: ClientWorkspaceSnapshot, extras: AppearanceExtras): ClientWorkspaceSnapshot {
  const { dialogTransparency, dialogTint, liquidGlass } = extras;
  return {
    ...snapshot,
    workspace: {
      ...snapshot.workspace,
      appearance: { ...snapshot.workspace.appearance, dialogTransparency, dialogTint, liquidGlass },
    },
  };
}

export async function loadWorkspace(): Promise<ClientWorkspaceSnapshot> {
  const snapshot = readSnapshot(await api('/api/workspace'));
  const { dialogTransparency, dialogTint, liquidGlass } = snapshot.workspace.appearance;
  if (dialogTransparency !== null || dialogTint !== null || liquidGlass) return snapshot;
  try {
    const saved = extrasSchema.safeParse(JSON.parse(localStorage.getItem(extrasKey) ?? 'null'));
    // The revision also lets the same workspace keep its settings after the backend is upgraded.
    if (saved.success && saved.data.revision === snapshot.revision) return withExtras(snapshot, saved.data);
  } catch { /* Storage is optional for reading the workspace. */ }
  return snapshot;
}

export async function saveWorkspace(workspace: Workspace, previous: ClientWorkspaceSnapshot): Promise<ClientWorkspaceSnapshot> {
  const { dialogTransparency, dialogTint, liquidGlass, ...legacyAppearance } = workspace.appearance;
  const payload = previous.supportsAppearanceExtras ? workspace : { ...workspace, appearance: legacyAppearance };
  const snapshot = readSnapshot(await api('/api/workspace', 'PUT', { workspace: payload, revision: previous.revision }));
  if (previous.supportsAppearanceExtras) {
    try { localStorage.removeItem(extrasKey); } catch { /* The workspace already holds the settings. */ }
    return snapshot;
  }
  if (dialogTransparency === null && dialogTint === null && !liquidGlass) return snapshot;

  const settings = { dialogTransparency, dialogTint, liquidGlass };
  const merged = withExtras(snapshot, settings);
  try {
    localStorage.setItem(extrasKey, JSON.stringify({ ...settings, revision: snapshot.revision }));
    return merged;
  } catch {
    // The server already saved other changes. Keep its new revision even if the browser blocks local storage.
    return { ...merged, appearanceExtrasTemporary: true };
  }
}

export async function testAiConnection(
  provider: Provider,
  key?: string,
): Promise<{ ok: boolean; latencyMs: number; models: AiModel[] }> {
  return await api('/api/ai/test', 'POST', key ? { provider, key } : { provider });
}

export function message(error: unknown): string {
  if (error instanceof ApiError && ['root_not_granted', 'root_changed', 'root_unavailable'].includes(error.code)) {
    return '暂时打不开这个文件。请到「设置 → 资料文件夹」添加或重新连接文件夹。';
  }
  return error instanceof Error ? error.message : '操作失败，请重试。';
}
