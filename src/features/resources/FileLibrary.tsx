import { useEffect, useId, useState } from 'react';
import type { FileListing, LibraryQuery, RootGrant } from '../../../shared/files.ts';
import type { Resource } from '../../../shared/actions.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { api, message } from '../../services/api.ts';
import { createNote } from '../../services/fileApi.ts';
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
  item: Extract<Resource, { kind: 'pdf' | 'markdown' | 'video' }>;
  roots: RootGrant[];
  update: (item: Resource) => void;
}) {
  const suggestions = useId();
  const { data } = useFileList(roots.some((root) => root.id === item.rootId) ? item.rootId : '', '', item.kind, '');
  const ext = item.kind === 'markdown' ? 'md' : item.kind === 'pdf' ? 'pdf' : 'mp4';
  return <>
    <label>授权目录<select required value={item.rootId}
      onChange={(event) => update({ ...item, rootId: event.target.value, path: '' })}>
      {rootOptions(roots, item.rootId)}
    </select></label>
    <div className="path-picker">
      <label>文件相对路径<input required maxLength={1600} list={suggestions} value={item.path} placeholder={'资料/文件.' + ext}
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

export function NewNoteDialog({ rootId, folder, courseName, close, created }: {
  rootId: string; folder: string; courseName: string;
  close: () => void; created: (path: string) => void;
}) {
  const [name, setName] = useState('');
  const [template, setTemplate] = useState<'lecture' | 'blank'>('lecture');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit() {
    const trimmed = name.trim().replaceAll('\\', '/').replace(/^\/+/u, '');
    if (!trimmed) return setError('请输入笔记文件名。');
    const filename = /\.md$/iu.test(trimmed) ? trimmed : trimmed + '.md';
    const fullPath = folder ? folder + '/' + filename : filename;
    const today = new Date().toISOString().slice(0, 10);
    const title = filename.split('/').at(-1)!.replace(/\.md$/iu, '');
    const initialText = template === 'lecture'
      ? `---\ncourse: ${courseName}\ndate: ${today}\n---\n\n# ${title}\n\n## 核心概念\n\n\n## 推导与例题\n\n\n## 疑问与待巩固\n\n- [ ] \n`
      : `# ${title}\n\n`;
    setBusy(true);
    setError('');
    try {
      await createNote({ rootId, path: fullPath }, initialText);
      created(fullPath);
      close();
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title="新建 Markdown 笔记" onClose={() => { if (!busy) close(); }}>
    <form className="form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <p className="muted">保存位置：{rootId}{folder ? ' / ' + folder : ''}</p>
      <label>笔记名称（支持子目录，如 Week04/特征值.md）
        <input autoFocus required maxLength={200} placeholder="Lecture-01.md" value={name} disabled={busy}
          onChange={(event) => setName(event.target.value)} />
      </label>
      <label>初始模板
        <select value={template} disabled={busy} onChange={(event) => setTemplate(event.target.value as 'lecture' | 'blank')}>
          <option value="lecture">课堂学习模板（含 Frontmatter、核心概念与待巩固）</option>
          <option value="blank">极简空白笔记</option>
        </select>
      </label>
      {error && <p role="alert" className="error">{error}</p>}
      <button type="submit" className="primary" disabled={busy || !name.trim()}>创建并打开</button>
    </form>
  </Dialog>;
}

export function FileLibrary({ config, context }: {
  config: Pick<LibraryQuery, 'rootId' | 'folder' | 'kind'>; context: ActionContext;
}) {
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const root = context.roots.find((entry) => entry.id === config.rootId);
  const { data, error, refresh } = useFileList(root ? config.rootId : '', config.folder, config.kind, search);
  if (!config.rootId) return <p className="muted">请在组件配置中选择授权目录。</p>;
  if (!root) return <p className="muted">目录 {config.rootId} 尚未授权。请在设置中授权同一 ID。</p>;
  const canCreateNote = root.writable && (config.kind === 'all' || config.kind === 'markdown');
  return <div>
    <div className="row">
      <input className="file-search" type="search" aria-label="搜索文件名" placeholder="搜索文件名"
        value={search} maxLength={120} onChange={(event) => setSearch(event.target.value)} />
      <button type="button" onClick={refresh}>刷新文件列表</button>
      {canCreateNote && <button type="button" disabled={context.disabled} onClick={() => setCreating(true)}>新建笔记</button>}
    </div>
    {error ? <p className="error" role="alert">{error}</p> : data ? <>
      {data.limited && <p className="muted">目录扫描达到上限。可配置更具体的子目录或搜索文件名。</p>}
      {data.files.length === 0 && <p className="muted">没有匹配的 Markdown、PDF 或视频文件。</p>}
      <ul className="resources">{data.files.map(({ path, kind }) => <li key={path}>
        <ResourceAction item={{ id: 'directory-file', title: path, icon: '', rootId: config.rootId, path, kind }}
          context={context} />
      </li>)}</ul>
    </> : <p role="status">正在读取授权目录…</p>}
    {creating && <NewNoteDialog rootId={config.rootId} folder={config.folder} courseName={context.course.name}
      close={() => setCreating(false)} created={(path) => {
        refresh();
        context.openFile({ id: 'created-note', kind: 'markdown', title: path.split('/').at(-1) ?? path, icon: '', rootId: config.rootId, path });
      }} />}
  </div>;
}
