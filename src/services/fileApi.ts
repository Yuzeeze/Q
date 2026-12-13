import type { FileLocation } from '../../shared/actions.ts';
import type { ImageMimeType, NoteDocument, NoteSaveResult } from '../../shared/files.ts';
import { ApiError, api } from './api.ts';

function query(location: FileLocation) {
  return new URLSearchParams({ rootId: location.rootId, path: location.path });
}

export const loadNote = (location: FileLocation) => api<NoteDocument>('/api/note?' + query(location));

export const createNote = (location: FileLocation, text = '') =>
  api<NoteDocument>('/api/note', 'POST', { rootId: location.rootId, path: location.path, text });

export const saveNote = (location: FileLocation, text: string, version: string) =>
  api<NoteSaveResult>('/api/note', 'PUT', { rootId: location.rootId, path: location.path, text, version });

export const uploadNoteAsset = (rootId: string, notePath: string, mimeType: ImageMimeType, dataBase64: string) =>
  api<{ relativePath: string; markdown: string }>('/api/note-asset', 'POST', { rootId, notePath, mimeType, dataBase64 });

export function noteAssetUrl(rootId: string, notePath: string, ref: string): string {
  return '/api/note-asset?' + new URLSearchParams({ rootId, notePath, ref });
}

export function pdfUrl(location: FileLocation): string {
  return '/api/pdf?' + query(location);
}

export function videoUrl(location: FileLocation): string {
  return '/api/video?' + query(location);
}

export async function loadPdf(location: FileLocation, signal: AbortSignal) {
  const response = await fetch(pdfUrl(location), { signal });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new ApiError(error?.message ?? '无法读取 PDF 文件。', response.status, error?.code ?? 'request_failed');
  }
  return new Uint8Array(await response.arrayBuffer());
}
