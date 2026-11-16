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
        {root.id !== DEMO_ROOT_ID && <button type="button" disabled={busy} onClick={() => {
          if (window.confirm('撤销「' + root.label + '」的访问权限？已有文件不会删除。')) {
            void perform('DELETE', root.id, '已撤销授权');
          }
        }}>撤销授权</button>}
      </div>
      <small className="muted preserve-lines">{root.directory}</small>
    </li>)}</ul>}
    <form className="form" onSubmit={async (event) => {
      event.preventDefault();
      const parsed = rootSchema.safeParse({ label, id: id.trim(), directory, writable });
      if (!parsed.success) {
        setError(parsed.error.issues[0].path.join('.') + ' · ' + parsed.error.issues[0].message);
        return;
      }
      if (!window.confirm('授权工作台读取此目录的 Markdown 和 PDF？\n' + directory + (writable ? '\n此授权也允许保存目录中的 Markdown。' : ''))) return;
      if (await perform('POST', parsed.data, '目录已授权')) {
        setLabel('');
        setId('');
        setDirectory('');
        setWritable(false);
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
      <button type="submit" disabled={busy || !!loadError}>授权目录</button>
    </form>
    {error && <p role="alert" className="error">{error}</p>}
    {feedback && <p role="status">{feedback}</p>}
  </section>;
}
