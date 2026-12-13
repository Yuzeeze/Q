import { snapshotSchema } from '../../shared/workspace.ts';
import type { PdfPosition, Snapshot, Workspace } from '../../shared/workspace.ts';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function api<T>(url: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: 'same-origin',
    signal,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(data?.message ?? '本地服务请求失败。', response.status, data?.code ?? 'request_failed');
  return data as T;
}

export async function loadWorkspace(): Promise<Snapshot> {
  return snapshotSchema.parse(await api('/api/workspace'));
}

export async function saveWorkspace(workspace: Workspace, revision: string): Promise<Snapshot> {
  return snapshotSchema.parse(await api('/api/workspace', 'PUT', { workspace, revision }));
}

export async function patchPdfPosition(position: PdfPosition): Promise<Snapshot> {
  return snapshotSchema.parse(await api('/api/workspace/pdf-position', 'PATCH', position));
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试。';
}
