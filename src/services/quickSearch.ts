import { DEMO_ROOT_ID } from '../../shared/files.ts';
import type { FileListing } from '../../shared/files.ts';
import type { SearchResult } from '../../server/searchIndex.ts';
import { api, isPagesDemo } from './api.ts';

export async function searchQuickFiles(query: string, signal: AbortSignal): Promise<SearchResult> {
  if (!isPagesDemo) return api<SearchResult>('/api/search?' + new URLSearchParams({ q: query, limit: '20' }), 'GET', undefined, signal);
  const params = new URLSearchParams({ rootId: DEMO_ROOT_ID, folder: '', kind: 'all', search: query, metadata: '1' });
  const response = await api<FileListing>('/api/files?' + params, 'GET', undefined, signal);
  return {
    limited: response.limited,
    items: response.files.slice(0, 20).map((file) => ({
      rootId: DEMO_ROOT_ID, rootLabel: '演示资料', path: file.path, kind: file.kind,
      title: file.path.split('/').at(-1) ?? file.path, snippet: '', modifiedAt: file.modifiedAt ?? 0, score: 0,
    })),
  };
}
