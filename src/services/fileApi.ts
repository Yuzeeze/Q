import type { FileLocation } from '../../shared/actions.ts';
import type { NoteDocument, NoteSaveResult } from '../../shared/files.ts';
import { ApiError, api } from './api.ts';

function query(location: FileLocation) {
  return new URLSearchParams({ rootId: location.rootId, path: location.path });
}

export const loadNote = (location: FileLocation) => api<NoteDocument>('/api/note?' + query(location));

export const saveNote = (location: FileLocation, text: string, version: string) =>
  api<NoteSaveResult>('/api/note', 'PUT', { rootId: location.rootId, path: location.path, text, version });

export async function loadPdf(location: FileLocation, signal: AbortSignal) {
  const response = await fetch('/api/pdf?' + query(location), { signal });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new ApiError(error?.message ?? '无法读取 PDF 文件。', response.status, error?.code ?? 'request_failed');
  }
  return new Uint8Array(await response.arrayBuffer());
}
