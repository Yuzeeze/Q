import { useEffect, useId, useState } from 'react';
import type { FileListing, LibraryQuery, RootGrant } from '../../../shared/files.ts';
import type { Resource } from '../../../shared/actions.ts';
import { api, message } from '../../services/api.ts';
import { LocalPickerButton } from '../../components/LocalPickerButton.tsx';
import { ResourceAction } from '../../services/actionRouter.tsx';
import type { ActionContext } from '../../services/actionRouter.tsx';

export function rootOptions(roots: RootGrant[], current: string) {
  return <>
    <option value="">选择授权目录</option>
    {current && !roots.some((root) => root.id === current) && <option value={current}>{current}（尚未授权）</option>}
    {roots.map((root) => <option key={root.id} value={root.id}>{root.label} · {root.id}</option>)}
  </>;
}

function useFileList(rootId: string, folder: string, kind: LibraryQuery['kind'], search: string) {
  const [data, setData] = useState<FileListing>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let disposed = false;
    setData(undefined);
    setError('');
    if (!rootId) return;
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ rootId, folder, kind, search });
      void api<FileListing>('/api/files?' + params).then(
        (value) => { if (!disposed) setData(value); },
        (failure) => { if (!disposed) setError(message(failure)); },
      );
    }, 150);
    return () => { disposed = true; clearTimeout(timer); };
  }, [rootId, folder, kind, search, attempt]);
  return { data, error, refresh: () => setAttempt((number) => number + 1) };
}

export function FilePicker({ item, roots, update }: {
  item: Extract<Resource, { kind: 'pdf' | 'markdown' }>;
  roots: RootGrant[];
  update: (item: Resource) => void;
}) {
  const suggestions = useId();
  const { data } = useFileList(roots.some((root) => root.id === item.rootId) ? item.rootId : '', '', item.kind, '');
  return <>
    <label>授权目录<select required value={item.rootId}
      onChange={(event) => update({ ...item, rootId: event.target.value, path: '' })}>
      {rootOptions(roots, item.rootId)}
    </select></label>
    <div className="path-picker">
      <label>文件相对路径<input required maxLength={1600} list={suggestions} value={item.path} placeholder={'资料/文件.' + (item.kind === 'markdown' ? 'md' : 'pdf')}
        onChange={(event) => update({ ...item, path: event.target.value })} /></label>
      <LocalPickerButton key={item.kind} label="浏览文件…" request={{
        kind: item.kind, rootId: roots.some((root) => root.id === item.rootId) ? item.rootId : undefined,
      }} select={(selection) => {
        if (selection.kind === 'document') update({ ...item, ...selection.location });
      }} />
    </div>
    <datalist id={suggestions}>{data?.files.map(({ path }) => <option key={path} value={path} />)}</datalist>
  </>;
}

export function FileLibrary({ config, context }: {
  config: Pick<LibraryQuery, 'rootId' | 'folder' | 'kind'>; context: ActionContext;
}) {
  const [search, setSearch] = useState('');
  const validRoot = context.roots.some((root) => root.id === config.rootId);
  const { data, error, refresh } = useFileList(validRoot ? config.rootId : '', config.folder, config.kind, search);
  if (!config.rootId) return <p className="muted">请在组件配置中选择授权目录。</p>;
  if (!validRoot) return <p className="muted">目录 {config.rootId} 尚未授权。请在设置中授权同一 ID。</p>;
  return <div>
    <div className="row">
      <input className="file-search" type="search" aria-label="搜索文件名" placeholder="搜索文件名"
        value={search} maxLength={120} onChange={(event) => setSearch(event.target.value)} />
      <button type="button" onClick={refresh}>刷新文件列表</button>
    </div>
    {error ? <p className="error" role="alert">{error}</p> : data ? <>
      {data.limited && <p className="muted">目录扫描达到上限。可配置更具体的子目录或搜索文件名。</p>}
      {data.files.length === 0 && <p className="muted">没有匹配的 Markdown 或 PDF 文件。</p>}
      <ul className="resources">{data.files.map(({ path, kind }) => <li key={path}>
        <ResourceAction item={{ id: 'directory-file', title: path, icon: '', rootId: config.rootId, path, kind }}
          context={context} />
      </li>)}</ul>
    </> : <p role="status">正在读取授权目录…</p>}
  </div>;
}
