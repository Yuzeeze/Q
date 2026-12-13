import type { FileLocation } from '../../shared/actions.ts';
import { DEMO_ROOT_ID } from '../../shared/files.ts';
import type { NoteDocument, NoteSaveResult } from '../../shared/files.ts';
import type {
  CreateMarkdownTaskInput, CreateMarkdownTaskResult, MarkdownTaskItem, RenameMarkdownTaskResult,
  ScanMarkdownTasksInput, ScanMarkdownTasksResult, ToggleMarkdownTaskResult,
} from '../../server/markdownTasks.ts';
import type { MarkdownTaskStatus } from '../../shared/markdownTasks.ts';
import type { VaultStats, VaultStatsQuery, OnThisDayResult } from '../../server/vaultStats.ts';
import type { DashboardFolderQuery, DashboardFolderResult } from '../../server/dashboardFolder.ts';
import { ApiError, api, isPagesDemo } from './api.ts';

function query(location: FileLocation) {
  return new URLSearchParams({ rootId: location.rootId, path: location.path });
}

export const loadNote = (location: FileLocation, signal?: AbortSignal) => api<NoteDocument>('/api/note?' + query(location), 'GET', undefined, signal);

export const saveNote = (location: FileLocation, text: string, version: string) =>
  api<NoteSaveResult>('/api/note', 'PUT', { rootId: location.rootId, path: location.path, text, version });

export function loadMarkdownTasks(input: ScanMarkdownTasksInput, signal?: AbortSignal) {
  const params = new URLSearchParams({ rootId: input.rootId, folder: input.folder ?? '' });
  for (const path of input.excludeFolders ?? []) params.append('exclude', path);
  return api<ScanMarkdownTasksResult>('/api/markdown-tasks?' + params, 'GET', undefined, signal);
}

function markdownTaskGuard({ rootId, path, line, fileVersion, lineHash }: MarkdownTaskItem) {
  return { rootId, path, line, fileVersion, lineHash };
}

export const toggleMarkdownTask = (item: MarkdownTaskItem, status: MarkdownTaskStatus) =>
  api<ToggleMarkdownTaskResult>('/api/markdown-tasks/toggle', 'POST', { ...markdownTaskGuard(item), status });
export const renameMarkdownTask = (item: MarkdownTaskItem, title: string) =>
  api<RenameMarkdownTaskResult>('/api/markdown-tasks/rename', 'POST', { ...markdownTaskGuard(item), title });
export const createMarkdownTask = (input: CreateMarkdownTaskInput) =>
  api<CreateMarkdownTaskResult>('/api/markdown-tasks/create', 'POST', input);

function vaultQuery({ rootId, folder, excludeFolders }: VaultStatsQuery) {
  const params = new URLSearchParams({ rootId, folder: folder ?? '' });
  excludeFolders?.forEach((path) => params.append('exclude', path));
  return params;
}

export function loadVaultStats(input: VaultStatsQuery, signal?: AbortSignal) {
  const params = vaultQuery(input);
  if (input.force) params.set('force', 'true');
  return api<VaultStats>('/api/vault/stats?' + params, 'GET', undefined, signal);
}

export function wallpaperImageUrl(location: FileLocation) {
  return isPagesDemo ? undefined : '/api/image?' + query(location);
}

export function loadDashboardFolder(query: DashboardFolderQuery, signal?: AbortSignal) {
  const params = new URLSearchParams({ rootId: query.rootId, folder: query.folder, kind: query.kind });
  if (query.filePattern) params.set('filePattern', query.filePattern);
  return api<DashboardFolderResult>('/api/home-pages/folder-entries?' + params, 'GET', undefined, signal);
}

export function loadOnThisDay(input: VaultStatsQuery, today: string, frontmatter: boolean, signal?: AbortSignal) {
  const params = vaultQuery(input);
  params.set('today', today);
  params.set('frontmatter', String(frontmatter));
  return api<OnThisDayResult>('/api/vault/onthisday?' + params, 'GET', undefined, signal);
}

function pdfResourceUrl(location: FileLocation) {
  if (!isPagesDemo) return '/api/pdf?' + query(location);
  return location.rootId === DEMO_ROOT_ID && location.path === '教材示例.pdf'
    ? import.meta.env.BASE_URL + 'demo-material.pdf' : '';
}

export async function loadPdf(location: FileLocation, signal: AbortSignal) {
  const url = pdfResourceUrl(location);
  if (!url) throw new ApiError('体验版仅提供网页自带的示例 PDF。', 404, 'demo_file_only');
  const response = await fetch(url, { signal });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new ApiError(error?.message ?? '无法读取 PDF 文件。', response.status, error?.code ?? 'request_failed');
  }
  return new Uint8Array(await response.arrayBuffer());
}

export type LocalPluginScanResponse = {
  plugins: Array<{ path: string; manifest: import('../../shared/plugins.ts').PluginPackage; hash: string; modifiedAt: number }>;
  errors: Array<{ path: string; message: string }>;
  limited: boolean;
};

export function scanLocalPlugins(rootId: string, folder: string, signal?: AbortSignal) {
  const params = new URLSearchParams({ rootId });
  if (folder) params.set('folder', folder);
  return api<LocalPluginScanResponse>('/api/local-plugins?' + params, 'GET', undefined, signal);
}
