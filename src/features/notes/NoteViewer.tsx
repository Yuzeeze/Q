import { useEffect, useRef, useState } from 'react';
import { basicSetup } from 'codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import Preview from './MarkdownPreview.tsx';
import type { FileLocation } from '../../../shared/actions.ts';
import type { NoteDocument } from '../../../shared/files.ts';
import type { Home } from '../../../shared/home.ts';

type ReviewAnchor = NonNullable<NonNullable<Home['reviewItems']>[number]['anchor']>;

import { headingAt } from './heading.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { ErrorBoundary } from '../../components/ErrorBoundary.tsx';
import { ApiError, isPagesDemo, message } from '../../services/api.ts';
import { ReaderAssistant } from '../ai/ReaderAssistant.tsx';
import { loadNote, saveNote } from '../../services/fileApi.ts';
import { useBeforeUnloadWarning } from '../../services/useBeforeUnloadWarning.ts';
import { applyEditorChanges } from './editorText.ts';

function NoteEditor({ initial, writable, update }: {
  initial: string; writable: boolean; update: (text: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!container.current) return;
    let raw = initial;
    const view = new EditorView({
      parent: container.current,
      state: EditorState.create({
        doc: initial,
        extensions: [
          basicSetup,
          markdown(),
          EditorView.lineWrapping,
          EditorState.readOnly.of(!writable),
          EditorView.editable.of(writable),
          EditorView.contentAttributes.of({ 'aria-label': 'Markdown 原文', spellcheck: 'false' }),
          EditorView.updateListener.of((transaction) => {
            if (!transaction.docChanged) return;
            raw = applyEditorChanges(raw, transaction.changes);
            update(raw);
          }),
        ],
      }),
    });
    return () => view.destroy();
  }, [initial, writable, update]);
  return <div className="note-editor" ref={container} />;
}

function ConflictView({ draft, disk }: { draft: string; disk: string }) {
  const draftLines = draft.split(/\r\n|\n|\r/u);
  const diskLines = disk.split(/\r\n|\n|\r/u);
  let start = 0;
  const commonLength = Math.min(draftLines.length, diskLines.length);
  while (start < commonLength && draftLines[start] === diskLines[start]) start++;
  if (start === draftLines.length && start === diskLines.length) {
    return <p className="muted">可见文字一致，磁盘版本或行尾格式发生变化。</p>;
  }
  let suffix = 0;
  while (suffix < commonLength - start && draftLines.at(-1 - suffix) === diskLines.at(-1 - suffix)) suffix++;
  return <div className="comparison">
    <section><h3>编辑器中的更改，第 {start + 1} 行起</h3><pre>{draftLines.slice(start, draftLines.length - suffix).join('\n')}</pre></section>
    <section><h3>磁盘上的更改，第 {start + 1} 行起</h3><pre>{diskLines.slice(start, diskLines.length - suffix).join('\n')}</pre></section>
  </div>;
}

export default function NoteViewer({ location, title, initialHeading, onAddAnchor, close }: {
  location: FileLocation; title: string; initialHeading?: string;
  onAddAnchor?: (kind: 'review' | 'mistake', itemTitle: string, anchor: ReviewAnchor) => Promise<boolean>;
  close: () => void;
}) {
  const [loaded, setLoaded] = useState<NoteDocument>();
  const [initial, setInitial] = useState('');
  const [draft, setDraft] = useState('');
  const [generation, setGeneration] = useState(0);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [showPreview, setShowPreview] = useState(!!initialHeading);
  const [conflicted, setConflicted] = useState(false);
  const [disk, setDisk] = useState<NoteDocument>();
  const previewContainer = useRef<HTMLDivElement>(null);
  const [assistant,setAssistant] = useState(false);
  const editorContainer = useRef<HTMLDivElement>(null);
  const selection = useRef('');
  const previewHeading = useRef<string | undefined>(undefined);
  function anchorSelection() {
    const state = editor()?.state;
    const range = state?.selection.main;
    const selected = (selection.current || (state && range ? state.sliceDoc(range.from, range.to) : '')).trim().replace(/\s+/gu,' ').slice(0,220);
    const heading = selection.current ? previewHeading.current : state && range ? headingAt(state.doc.toString(), range.from) : undefined;
    return {selected, heading};
  }
  function editor() {
    const element=editorContainer.current?.querySelector<HTMLElement>('.cm-editor');
    return element ? EditorView.findFromDOM(element) : null;
  }
  useEffect(()=>{
    const capture=()=>{
      const range=window.getSelection();
      if(range?.anchorNode && previewContainer.current?.contains(range.anchorNode) && previewContainer.current.contains(range.focusNode))
      {
        selection.current=range.toString();
        const start = range.rangeCount ? range.getRangeAt(0).startContainer : range.anchorNode;
        const headings = Array.from(previewContainer.current.querySelectorAll('h1,h2,h3,h4,h5,h6'));
        previewHeading.current = headings.findLast(h => h.contains(start) || !!(h.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING))?.textContent?.trim().slice(0,160);
      }
    };
    document.addEventListener('selectionchange',capture);
    return ()=>document.removeEventListener('selectionchange',capture);
  },[]);
  const requestId = useRef(0);
  const mounted = useRef(true);
  const dirty = !!loaded && draft !== loaded.text;

  useEffect(() => {
    if (!initialHeading || !loaded || !showPreview) return;
    const container = previewContainer.current;
    if (!container) return;
    const target = Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6'))
      .find((node) => node.textContent?.trim() === initialHeading);
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [initialHeading, loaded, showPreview]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestId.current += 1;
    };
  }, []);

  function openVersion(note: NoteDocument) {
    setLoaded(note);
    setInitial(note.text);
    setDraft(note.text);
    setGeneration((previous) => previous + 1);
    setDisk(undefined);
    setConflicted(false);
    setError('');
    setFeedback('');
  }

  useEffect(() => {
    const id = ++requestId.current;
    void loadNote(location).then(
      (note) => { if (mounted.current && requestId.current === id) openVersion(note); },
      (failure) => { if (mounted.current && requestId.current === id) setError(message(failure)); },
    );
    return () => {
      if (requestId.current === id) requestId.current += 1;
    };
  }, [location]);

  useBeforeUnloadWarning(dirty);

  const saveRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void saveRef.current();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  async function reload() {
    if (dirty && !window.confirm('放弃编辑器里未保存的修改，并重新读取当前磁盘版本？')) return;
    const id = ++requestId.current;
    setBusy(true);
    try {
      const note = await loadNote(location);
      if (mounted.current && requestId.current === id) openVersion(note);
    } catch (failure) {
      if (mounted.current && requestId.current === id) setError(message(failure));
    } finally {
      if (mounted.current && requestId.current === id) setBusy(false);
    }
  }

  async function save() {
    if (!loaded || !dirty || conflicted) return;
    const id = ++requestId.current;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const result = await saveNote(location, draft, loaded.version);
      if (!mounted.current || requestId.current !== id) return;
      setLoaded(result.note);
      setFeedback('Markdown 已保存。上一个版本备份于 ' + result.backupFile);
    } catch (failure) {
      if (!mounted.current || requestId.current !== id) return;
      setError(message(failure));
      if (failure instanceof ApiError && failure.code === 'note_conflict') {
        setConflicted(true);
        const latest = await loadNote(location).catch(() => undefined);
        if (mounted.current && requestId.current === id) setDisk(latest);
      }
    } finally {
      if (mounted.current && requestId.current === id) setBusy(false);
    }
  }

  saveRef.current = save;

  return <Dialog title={title} className="reader-dialog" onClose={() => {
    if (!busy && (!dirty || window.confirm('笔记有未保存的修改。放弃修改并返回课程？'))) close();
  }}>
    <div className="file-viewer form">
      <p className="muted preserve-lines">{location.path}</p>
      <div className="row">
        <button type="button" disabled={busy} onClick={() => void reload()}>重新加载笔记</button>
        {loaded && <>
          <button type="button" aria-pressed={showPreview} onClick={() => setShowPreview(!showPreview)}>Markdown 预览</button>
          <button type="button" title="保存 Markdown (Ctrl+S)" disabled={busy || !dirty || !loaded.writable || conflicted} onClick={() => void save()}>
            保存 Markdown
          </button>
          <a href={loaded.obsidianUri}>在 Obsidian 定位</a>
          <button type="button" onClick={async () => {
            try {
              await navigator.clipboard.writeText(loaded.obsidianUri);
              setFeedback('已复制 Obsidian 地址');
            } catch {
              setFeedback(loaded.obsidianUri);
            }
          }}>复制 Obsidian 地址</button>
          {!isPagesDemo && <button aria-pressed={assistant} onClick={()=>setAssistant(!assistant)}>问 AI</button>}
          {onAddAnchor && <>
            <button type="button" className="quiet-button" disabled={busy} onClick={async () => {
              const { selected, heading } = anchorSelection();
              const label = selected || (heading ? `${title} · ${heading}` : title);
              const saved = await onAddAnchor('review', label.slice(0, 240), {
                kind: 'markdown',
                location: { rootId: location.rootId, path: location.path },
                title: title.slice(0, 160),
                ...(heading ? { heading } : {}),
                ...(selected ? { excerpt: selected } : {}),
              });
              if (saved) setFeedback('已锚定并加入复习清单');
              else setFeedback('未保存。请检查工作区状态或是否已达 300 条上限，已有记录已保留。');
            }}>加入复习</button>
            <button type="button" className="quiet-button" disabled={busy} onClick={async () => {
              const { selected, heading } = anchorSelection();
              const label = selected || (heading ? `${title} · ${heading}` : title);
              const saved = await onAddAnchor('mistake', label.slice(0, 240), {
                kind: 'markdown',
                location: { rootId: location.rootId, path: location.path },
                title: title.slice(0, 160),
                ...(heading ? { heading } : {}),
                ...(selected ? { excerpt: selected } : {}),
              });
              if (saved) setFeedback('已锚定并记入错题本');
              else setFeedback('未保存。请检查工作区状态或是否已达 300 条上限，已有记录已保留。');
            }}>记入错题</button>
          </>}
        </>}
      </div>
      {initialHeading && <p className="muted">锚点章节：{initialHeading}</p>}
      <div className="viewer-status-strip">
        {dirty && <span className="muted">有未保存的笔记修改</span>}
        {error && <span role="alert" className="error">{error}</span>}
        {feedback && <span role="status" className="muted preserve-lines">{feedback}</span>}
      </div>
      {loaded && <>
        {!loaded.writable && <p className="muted">当前目录仅授权读取。</p>}
        <small className="muted">打开 Obsidian 需要已注册该 URI 协议，且目标文件在已打开或已注册的 Vault 内。</small>
        <div ref={editorContainer} onPointerDown={()=>{selection.current='';}}>
          <NoteEditor key={generation} initial={initial} writable={loaded.writable} update={setDraft} />
        </div>
        {showPreview && <div ref={previewContainer}>
          <ErrorBoundary fallback={<p className="error" role="alert">无法显示预览。可以继续编辑或保存原文。</p>}>
            <Preview text={draft} />
          </ErrorBoundary>
        </div>}
        {conflicted && (disk ? <ConflictView draft={draft} disk={disk.text} />
          : <p className="muted">无法读取磁盘版本。编辑器仍保留你的修改，可复制后重新加载。</p>)}
      </>}
      {!error && !loaded && <p role="status">正在读取笔记…</p>}
    </div>
    {loaded && <ReaderAssistant open={assistant} close={()=>setAssistant(false)} quote={async()=>{
      const state=editor()?.state;
      const selected=selection.current || (state && state.sliceDoc(state.selection.main.from,state.selection.main.to));
      if(!selected?.trim())throw Error('请先在原文或预览中选中一段文字。');
      return title+'\n'+selected;
    }} insert={!loaded.writable||busy||conflicted?undefined:text=>{
      const view=editor();
      view?.dispatch({changes:{from:view.state.doc.length,insert:'\n\n'+text+'\n'}});
    }}/>}
  </Dialog>;
}
