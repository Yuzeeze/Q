import { useState } from 'react';
import { DEMO_ROOT_ID, rootSchema } from '../../../shared/files.ts';
import type { RootGrant } from '../../../shared/files.ts';
import { api, message } from '../../services/api.ts';
import { LocalPickerButton } from '../../components/LocalPickerButton.tsx';

export function RootPanel({ roots, update, loadError, refresh }: {
  roots: RootGrant[]; update: (roots: RootGrant[]) => void; loadError: string; refresh: () => void;
}) {
  const [label, setLabel] = useState('');
  const [id, setId] = useState('');
  const [directory, setDirectory] = useState('');
  const [writable, setWritable] = useState(false);
  const [followLinks, setFollowLinks] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function perform(method: string, body: unknown, nextFeedback: string) {
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      update(await api<RootGrant[]>('/api/roots', method, body));
      setFeedback(nextFeedback);
      return true;
    } catch (failure) {
      setError(message(failure));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel form">
    <h3>本机目录授权</h3>
    <p className="muted">配置备份使用目录 ID 关联文件。迁移后可用同一 ID 授权新路径。</p>
    {loadError && <div><p role="alert" className="error">{loadError}</p><button type="button" onClick={refresh}>刷新授权</button></div>}
    {roots.length > 0 && <ul className="plain-list">{roots.map((root) => <li key={root.id}>
      <div className="row">
        <strong>{root.label}</strong>
        <code>{root.id}</code>
        <span className="muted">{root.writable ? '可保存 Markdown' : '只读'}</span>
        {root.followLinks && <span className="muted">· 允许软链接</span>}
        {root.id !== DEMO_ROOT_ID && <>
          <label className="check"><input type="checkbox" disabled={busy} checked={root.writable}
            onChange={(event) => void perform('PATCH', { id: root.id, writable: event.target.checked }, '权限已更新')} />可写</label>
          <label className="check"><input type="checkbox" disabled={busy} checked={root.followLinks}
            onChange={(event) => void perform('PATCH', { id: root.id, followLinks: event.target.checked }, '软链接策略已更新')} />允许软链接</label>
          <button type="button" disabled={busy} onClick={() => {
            if (window.confirm('撤销「' + root.label + '」的访问权限？已有文件不会删除。')) {
              void perform('DELETE', root.id, '已撤销授权');
            }
          }}>撤销授权</button>
        </>}
      </div>
      <small className="muted preserve-lines">{root.directory}</small>
    </li>)}</ul>}
    <form className="form" onSubmit={async (event) => {
      event.preventDefault();
      const parsed = rootSchema.safeParse({ label, id: id.trim(), directory, writable, followLinks });
      if (!parsed.success) {
        setError(parsed.error.issues[0].path.join('.') + ' · ' + parsed.error.issues[0].message);
        return;
      }
      const confirmMsg = '授权工作台读取此目录的 Markdown、PDF 和本地视频？\n' + directory
        + (writable ? '\n此授权也允许保存目录中的 Markdown。' : '')
        + (followLinks ? '\n此授权允许跟随该目录内的符号链接与目录联接（Windows mklink）。' : '');
      if (!window.confirm(confirmMsg)) return;
      if (await perform('POST', parsed.data, '目录已授权')) {
        setLabel('');
        setId('');
        setDirectory('');
        setWritable(false);
        setFollowLinks(false);
      }
    }}>
      <label>目录名称<input required maxLength={120} value={label} onChange={(event) => setLabel(event.target.value)} /></label>
      <label>目录 ID<input required maxLength={80} placeholder="my-notes" value={id}
        onChange={(event) => setId(event.target.value)} /></label>
      <div className="path-picker">
        <label>本机目录绝对路径<input required maxLength={1800} placeholder="C:\Study\Notes" value={directory}
          onChange={(event) => setDirectory(event.target.value)} /></label>
        <LocalPickerButton label="浏览目录…" request={{ kind: 'root-folder' }} select={(selection) => {
          if (selection.kind === 'path') setDirectory(selection.path);
        }} />
      </div>
      <label className="check"><input type="checkbox" checked={writable} onChange={(event) => setWritable(event.target.checked)} />允许保存 Markdown 到此目录</label>
      <label className="check"><input type="checkbox" checked={followLinks} onChange={(event) => setFollowLinks(event.target.checked)} />允许跟随此目录内的符号链接与目录联接（Windows mklink）</label>
      <button type="submit" disabled={busy || !!loadError}>授权目录</button>
    </form>
    {error && <p role="alert" className="error">{error}</p>}
    {feedback && <p role="status">{feedback}</p>}
  </section>;
}
