import { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, ChevronDown, ChevronRight, FileText, FolderOpen, Search } from 'lucide-react';
import type { FileListing, RootGrant } from '../../../shared/files.ts';
import { api, isPagesDemo, message } from '../../services/api.ts';
import type { StudioDocumentRef } from './studioDocuments.ts';

type TreeFolder = { name: string; path: string; folders: TreeFolder[]; files: Array<{ path: string; name: string; kind: 'markdown' | 'pdf' }> };

// Keep search and expansion state alive when the directory tab is hidden.
export function useStudioLibrary(roots: RootGrant[]) {
  const [selectedRootId, setSelectedRootId] = useState(roots[0]?.id ?? '');
  const [fileQuery, setFileQuery] = useState('');
  const recent = useRef<{ root:RootGrant; at:number; listing:FileListing } | undefined>(undefined);
  const [rootListing, setRootListing] = useState<FileListing>();
  const [rootLoading, setRootLoading] = useState(false);
  const [rootError, setRootError] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});

  // Browse files in selected authorized root
  useEffect(() => {
    if (!roots.some((r) => r.id === selectedRootId)) setSelectedRootId(roots[0]?.id ?? '');
  }, [roots, selectedRootId]);

  useEffect(() => {
    const selected = roots.find(r => r.id === selectedRootId);
    if (!selected || isPagesDemo) {
      recent.current = undefined;
      setRootListing(undefined);
      setRootLoading(false);
      return;
    }
    const cached = recent.current;
    const needle = fileQuery.trim().toLocaleLowerCase();
    if (cached?.root === selected && performance.now() - cached.at < 3000) {
      setRootListing({limited:false,files:cached.listing.files.filter(file =>
        file.path.toLocaleLowerCase().includes(needle))});
      setRootLoading(false);
      setRootError('');
      return;
    }
    let active = true;
    const abort = new AbortController();
    setRootListing(undefined);
    setRootLoading(true);
    setRootError('');
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({
        rootId: selectedRootId,
        folder: '',
        kind: 'all',
        search: fileQuery.trim(),
      });
      void api<FileListing>('/api/files?' + params, 'GET', undefined, abort.signal).then(
        (data) => {
          if (!active) return;
          if (!needle && !data.limited) recent.current = {root:selected, at:performance.now(), listing:data};
          setRootListing(data);
          setRootLoading(false);
        },
        (err) => {
          if (!active) return;
          setRootListing(undefined);
          setRootError(message(err));
          setRootLoading(false);
        },
      );
    }, fileQuery ? 160 : 0);
    return () => {
      active = false;
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [selectedRootId, fileQuery, roots]);

  const vaultTree = useMemo<TreeFolder>(() => {
    const root: TreeFolder = { name: '', path: '', folders: [], files: [] };
    const folderMap = new Map<string, TreeFolder>([['', root]]);
    const ensureFolder = (dirPath: string): TreeFolder => {
      const hit = folderMap.get(dirPath);
      if (hit) return hit;
      const parts = dirPath.split('/');
      const name = parts.at(-1) ?? dirPath;
      const parent = ensureFolder(parts.slice(0, -1).join('/'));
      const node: TreeFolder = { name, path: dirPath, folders: [], files: [] };
      parent.folders.push(node);
      folderMap.set(dirPath, node);
      return node;
    };
    const items = (rootListing?.files ?? []).slice(0, 300);
    for (const f of items) {
      const idx = f.path.lastIndexOf('/');
      const dir = idx === -1 ? '' : f.path.slice(0, idx);
      const name = idx === -1 ? f.path : f.path.slice(idx + 1);
      ensureFolder(dir).files.push({ path: f.path, name, kind: f.kind });
    }
    return root;
  }, [rootListing]);

  return { selectedRootId, setSelectedRootId, fileQuery, setFileQuery, rootListing, rootLoading,
    rootError, collapsedDirs, setCollapsedDirs, vaultTree };
}

export function StudioLibrary({ roots, library, activeDoc, dirtyNoteTitles, onOpen }: {
  roots: RootGrant[];
  library: ReturnType<typeof useStudioLibrary>;
  activeDoc?: StudioDocumentRef;
  dirtyNoteTitles: Record<string, string>;
  onOpen: (doc: StudioDocumentRef) => void;
}) {
  const { selectedRootId, setSelectedRootId, fileQuery, setFileQuery, rootListing, rootLoading,
    rootError, collapsedDirs, setCollapsedDirs, vaultTree } = library;

  function renderTreeNode(node: TreeFolder, depth = 0) {
    const searching = Boolean(fileQuery.trim());
    return (
      <>
        {node.folders.map((folder) => {
          const isCollapsed = !searching && (collapsedDirs[folder.path] ?? depth >= 1);
          return (
            <div key={folder.path} className="studio-folder-group">
              <button
                type="button"
                className="studio-folder-toggle"
                aria-expanded={!isCollapsed}
                onClick={() =>
                  setCollapsedDirs((prev) => ({ ...prev, [folder.path]: !isCollapsed }))
                }
              >
                {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                <span>{folder.name}</span>
              </button>
              {!isCollapsed && (
                <div className="studio-folder-children">{renderTreeNode(folder, depth + 1)}</div>
              )}
            </div>
          );
        })}
        {node.files.map((f) => {
          const active = activeDoc?.kind !== 'web' && activeDoc?.rootId === selectedRootId && activeDoc?.path === f.path;
          const itemKey = `${f.kind}:${selectedRootId}/${f.path}`;
          const isDirty = Boolean(dirtyNoteTitles[itemKey]);
          return (
            <button
              key={f.path}
              type="button"
              className={`studio-dir-item ${active ? 'is-active' : ''}`}
              title={f.path}
              onClick={() => {
                onOpen({ kind: f.kind, rootId: selectedRootId, path: f.path, title: f.name });
              }}
            >
              {f.kind === 'pdf' ? <BookOpen size={14} /> : <FileText size={14} />}
              <span>{f.name}{isDirty ? ' · 未保存' : ''}</span>
            </button>
          );
        })}
      </>
    );
  }

  return (
    <section className="studio-dir-section">
      <div className="studio-dir-label">已授权资料库</div>
      <div className="studio-root-pills">
        {roots.map((r) => (
          <button
            key={r.id}
            type="button"
            aria-pressed={r.id === selectedRootId}
            onClick={() => setSelectedRootId(r.id)}
          >
            <FolderOpen size={12} /> {r.label}
          </button>
        ))}
      </div>
      <label className="studio-dir-search">
        <Search size={12} />
        <input
          type="search"
          placeholder="筛选笔记或 PDF…"
          value={fileQuery}
          onChange={(e) => setFileQuery(e.target.value)}
        />
      </label>
      {rootLoading && <p className="studio-dir-empty">正在读取目录…</p>}
      {rootError && <p className="studio-dir-empty error">{rootError}</p>}
      {!rootLoading && !rootError && (rootListing?.files.length ?? 0) === 0 && (
        <p className="studio-dir-empty">{fileQuery.trim() ? '没有匹配的文件。' : '该目录下暂无 Markdown 或 PDF 文件。'}</p>
      )}
      {!rootLoading && !rootError && renderTreeNode(vaultTree)}
    </section>
  );
}
