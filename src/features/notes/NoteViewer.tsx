import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { basicSetup } from 'codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { ListTree } from 'lucide-react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import type { FileLocation } from '../../../shared/actions.ts';
import type { AiPreferences, SourceAnchor } from '../../../shared/ai.ts';
import type { ImageMimeType, NoteDocument } from '../../../shared/files.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { ApiError, message } from '../../services/api.ts';
import { loadNote, noteAssetUrl, saveNote, uploadNoteAsset } from '../../services/fileApi.ts';
import { InlineAskBar } from '../ai/InlineAskBar.tsx';
import type { DocumentContextSnapshot, InlineAskAction } from '../workbench/types.ts';
import { parseTimestamp } from '../workbench/types.ts';
import { applyEditorChanges } from './editorText.ts';

export type NoteBridge = {
  appendMarkdown: (markdownText: string) => void;
  insertAtCursor: (markdownText: string) => void;
  jumpToLine: (line: number) => void;
  uploadAndInsertImage: (mimeType: ImageMimeType, dataBase64: string, caption?: string) => Promise<void>;
};

type HeadingEntry = { level: number; text: string; line: number };

function extractHeadings(text: string): HeadingEntry[] {
  const lines = text.split(/\r\n|\n|\r/u);
  const headings: HeadingEntry[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/u.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const match = /^(#{1,4})\s+(.+?)\s*#*$/u.exec(line);
    if (match) headings.push({ level: match[1].length, text: match[2], line: i + 1 });
  }
  return headings;
}

function extractCurrentSection(text: string, lineNumber: number): { heading: string; sectionText: string } {
  const lines = text.split(/\r\n|\n|\r/u);
  const idx = Math.max(0, Math.min(lines.length - 1, lineNumber - 1));
  let start = 0;
  let heading = '';
  for (let i = idx; i >= 0; i--) {
    const match = /^#{1,4}\s+(.+?)\s*#*$/u.exec(lines[i]);
    if (match) {
      start = i;
      heading = match[1];
      break;
    }
  }
  let end = lines.length;
  for (let i = Math.max(start + 1, idx + 1); i < lines.length; i++) {
    if (/^#{1,4}\s+/u.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { heading, sectionText: lines.slice(start, end).join('\n').slice(0, 12_000) };
}

function preprocessPreviewMarkdown(raw: string): string {
  // Read-only transform for preview only; raw file text in CodeMirror is untouched.
  let out = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, '');
  // Obsidian image embed: ![[img.png]] or ![[img.png|300]]
  out = out.replace(/!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu, (_m, target: string, alias?: string) => (
    `![${(alias ?? target).trim()}](mlw-asset://${encodeURIComponent(target.trim())})`
  ));
  // Obsidian wikilink: [[Note Name]] or [[Note Name|Label]]
  out = out.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu, (_m, target: string, alias?: string) => (
    `[${(alias ?? target).trim()}](mlw-wikilink://${encodeURIComponent(target.trim())})`
  ));
  // Standalone timestamps like [12:34] or [1:02:15] not followed by (
  out = out.replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\](?!\()/gu, (_m, ts: string) => `[⏱ ${ts}](mlw-time://${ts})`);
  return out;
}

function resolveRelativePath(notePath: string, href: string): string {
  const cleaned = href.replaceAll('\\', '/').replace(/^\.\//u, '');
  const dir = notePath.includes('/') ? notePath.slice(0, notePath.lastIndexOf('/')) : '';
  const combined = dir ? dir + '/' + cleaned : cleaned;
  const segments: string[] = [];
  for (const part of combined.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') segments.pop();
    else segments.push(part);
  }
  return segments.join('/');
}

function NoteEditor({
  initial, writable, update, onSelection, onSaveShortcut, onPasteImage, editorViewRef,
}: {
  initial: string;
  writable: boolean;
  update: (text: string) => void;
  onSelection: (selection: string, line: number) => void;
  onSaveShortcut: () => void;
  onPasteImage: (file: File) => void;
  editorViewRef: React.MutableRefObject<EditorView | undefined>;
}) {
  const container = useRef<HTMLDivElement>(null);
  const saveRef = useRef(onSaveShortcut);
  saveRef.current = onSaveShortcut;
  const selectionRef = useRef(onSelection);
  selectionRef.current = onSelection;
  const pasteRef = useRef(onPasteImage);
  pasteRef.current = onPasteImage;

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
          keymap.of([{
            key: 'Mod-s',
            preventDefault: true,
            run: () => { saveRef.current(); return true; },
          }]),
          EditorView.domEventHandlers({
            paste: (event) => {
              if (!writable) return false;
              const items = event.clipboardData?.items;
              if (!items) return false;
              for (const item of items) {
                if (item.kind === 'file' && /^image\/(?:png|jpeg|webp|gif)$/iu.test(item.type)) {
                  const file = item.getAsFile();
                  if (file) {
                    event.preventDefault();
                    pasteRef.current(file);
                    return true;
                  }
                }
              }
              return false;
            },
          }),
          EditorView.updateListener.of((transaction) => {
            if (transaction.docChanged) {
              raw = applyEditorChanges(raw, transaction.changes);
              update(raw);
            }
            if (transaction.selectionSet || transaction.docChanged) {
              const range = transaction.state.selection.main;
              const line = transaction.state.doc.lineAt(range.from).number;
              const selected = range.empty ? '' : transaction.state.sliceDoc(range.from, range.to).trim();
              selectionRef.current(selected, line);
            }
          }),
        ],
      }),
    });
    editorViewRef.current = view;
    return () => {
      editorViewRef.current = undefined;
      view.destroy();
    };
  }, [initial, writable, update, editorViewRef]);

  return <div className="note-editor" ref={container} />;
}

function LocalImage({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span className="muted">{alt || '图片'}</span>;
  return <img className="md-local-image" src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} />;
}

function Preview({
  text, location, onOpenLinkedFile, onSeekTime, onPreviewSelect,
}: {
  text: string;
  location: FileLocation;
  onOpenLinkedFile?: (target: { kind: 'markdown' | 'pdf'; rootId: string; path: string; title: string }) => void;
  onSeekTime?: (seconds: number) => void;
  onPreviewSelect?: (selected: string) => void;
}) {
  const transformed = useMemo(() => preprocessPreviewMarkdown(text), [text]);
  return <article className="markdown-preview" onMouseUp={() => {
    const selected = window.getSelection()?.toString().trim() ?? '';
    if (selected.length >= 2) onPreviewSelect?.(selected.slice(0, 4000));
  }}>
    <Markdown
      skipHtml
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={[[rehypeKatex, { trust: false, strict: 'warn' }]]}
      urlTransform={(url) => {
        if (/^(?:https?:|mlw-asset:|mlw-wikilink:|mlw-time:)/iu.test(url)) return url;
        if (!/^[a-z]+:/iu.test(url) && !url.startsWith('//')) return url;
        return '';
      }}
      components={{
        img: ({ src, alt }) => {
          if (!src) return <span>{alt || '图片'}</span>;
          if (/^https?:\/\//iu.test(src)) return <span className="muted">{alt || '外部图片'}</span>;
          const ref = src.startsWith('mlw-asset://') ? decodeURIComponent(src.slice('mlw-asset://'.length)) : src;
          const assetSrc = noteAssetUrl(location.rootId, location.path, ref);
          return <LocalImage key={assetSrc} src={assetSrc} alt={alt || ref} />;
        },
        a: ({ href, children }) => {
          if (!href) return <span>{children}</span>;
          if (href.startsWith('mlw-time://')) {
            const ts = href.slice('mlw-time://'.length);
            const seconds = parseTimestamp(ts);
            if (seconds !== undefined && onSeekTime) {
              return <button type="button" className="md-time-chip" onClick={() => onSeekTime(seconds)}>{children}</button>;
            }
            return <span>{children}</span>;
          }
          if (href.startsWith('mlw-wikilink://')) {
            const rawTarget = decodeURIComponent(href.slice('mlw-wikilink://'.length)).split('#')[0].trim();
            const resolved = resolveRelativePath(location.path, /\.md$/iu.test(rawTarget) ? rawTarget : rawTarget + '.md');
            if (onOpenLinkedFile && resolved) {
              return <button type="button" className="md-internal-link" onClick={() => onOpenLinkedFile({
                kind: 'markdown', rootId: location.rootId, path: resolved, title: rawTarget,
              })}>{children}</button>;
            }
            return <span className="md-wikilink-text">[[{children}]]</span>;
          }
          if (/^https?:\/\//iu.test(href)) {
            return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
          }
          if (/\.(?:md|pdf)$/iu.test(href) && onOpenLinkedFile) {
            const decoded = (() => { try { return decodeURIComponent(href); } catch { return href; } })();
            const resolved = resolveRelativePath(location.path, decoded);
            const kind = /\.pdf$/iu.test(resolved) ? 'pdf' : 'markdown';
            return <button type="button" className="md-internal-link" onClick={() => onOpenLinkedFile({
              kind, rootId: location.rootId, path: resolved, title: resolved.split('/').at(-1) ?? resolved,
            })}>{children}</button>;
          }
          return <span>{children}</span>;
        },
      }}
    >{transformed}</Markdown>
  </article>;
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

export default function NoteViewer({
  location, title, close, embedded = false, jumpLine, jumpNonce,
  aiPrefs, hasProvider = false, onContextChange, onAsk, onAddReview, onOpenLinkedFile, onSeekTime, bridgeRef,
}: {
  location: FileLocation;
  title: string;
  close: () => void;
  embedded?: boolean;
  jumpLine?: number;
  jumpNonce?: number;
  aiPrefs?: AiPreferences;
  hasProvider?: boolean;
  onContextChange?: (snapshot: DocumentContextSnapshot) => void;
  onAsk?: (action: InlineAskAction) => void;
  onAddReview?: (prompt: string, anchor: SourceAnchor) => void;
  onOpenLinkedFile?: (target: { kind: 'markdown' | 'pdf'; rootId: string; path: string; title: string }) => void;
  onSeekTime?: (seconds: number) => void;
  bridgeRef?: React.MutableRefObject<NoteBridge | undefined>;
}) {
  const [loaded, setLoaded] = useState<NoteDocument>();
  const [initial, setInitial] = useState('');
  const [draft, setDraft] = useState('');
  const [generation, setGeneration] = useState(0);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [viewMode, setViewMode] = useState<'edit' | 'split' | 'preview'>('edit');
  const [showToc, setShowToc] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const [disk, setDisk] = useState<NoteDocument>();
  const [cursorLine, setCursorLine] = useState(1);
  const [selectionText, setSelectionText] = useState('');
  const editorViewRef = useRef<EditorView>(undefined);
  const dirty = !!loaded && draft !== loaded.text;

  const headings = useMemo(() => extractHeadings(draft), [draft]);
  const outlineText = useMemo(
    () => headings.slice(0, 60).map((item) => '  '.repeat(item.level - 1) + '- ' + item.text + ' (L' + item.line + ')').join('\n'),
    [headings],
  );
  const { heading, sectionText } = useMemo(() => extractCurrentSection(draft, cursorLine), [draft, cursorLine]);

  const currentAnchor: SourceAnchor = useMemo(() => ({
    kind: 'markdown',
    rootId: location.rootId,
    path: location.path,
    title,
    line: cursorLine,
    heading,
    quote: selectionText.slice(0, 1200),
  }), [location.rootId, location.path, title, cursorLine, heading, selectionText]);

  const contextSnapshot: DocumentContextSnapshot = useMemo(() => ({
    anchor: currentAnchor,
    selectionText,
    sectionText,
    outlineText,
  }), [currentAnchor, selectionText, sectionText, outlineText]);

  useEffect(() => {
    if (loaded) onContextChange?.(contextSnapshot);
  }, [loaded, contextSnapshot, onContextChange]);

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
    let done = false;
    void loadNote({ rootId: location.rootId, path: location.path }).then((note) => { if (!done) openVersion(note); }, (failure) => {
      if (!done) setError(message(failure));
    });
    return () => { done = true; };
  }, [location.rootId, location.path]);

  useEffect(() => {
    if (!dirty) return;
    const listener = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', listener);
    return () => window.removeEventListener('beforeunload', listener);
  }, [dirty]);

  const jumpToLine = useCallback((line: number) => {
    const view = editorViewRef.current;
    if (!view) return;
    const clamped = Math.max(1, Math.min(view.state.doc.lines, line));
    const lineInfo = view.state.doc.line(clamped);
    view.dispatch({
      selection: { anchor: lineInfo.from, head: lineInfo.to },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
    });
    view.focus();
    setCursorLine(clamped);
  }, []);

  useEffect(() => {
    if (jumpLine && jumpNonce !== undefined && loaded) {
      if (viewMode === 'preview') setViewMode('split');
      requestAnimationFrame(() => jumpToLine(jumpLine));
    }
  }, [jumpLine, jumpNonce, loaded, viewMode, jumpToLine]);

  const insertAtCursor = useCallback((markdownText: string) => {
    const view = editorViewRef.current;
    if (!view || !loaded?.writable) return;
    const { from, to } = view.state.selection.main;
    view.dispatch({
      changes: { from, to, insert: markdownText },
      selection: { anchor: from + markdownText.length },
      effects: EditorView.scrollIntoView(from + markdownText.length, { y: 'nearest' }),
    });
    view.focus();
  }, [loaded?.writable]);

  const appendMarkdown = useCallback((markdownText: string) => {
    const view = editorViewRef.current;
    if (!view || !loaded?.writable) return;
    const end = view.state.doc.length;
    const prefix = end > 0 && !view.state.sliceDoc(Math.max(0, end - 2), end).endsWith('\n\n') ? '\n\n' : '';
    const insertion = prefix + markdownText.trim() + '\n';
    view.dispatch({
      changes: { from: end, insert: insertion },
      selection: { anchor: end + insertion.length },
      effects: EditorView.scrollIntoView(end + insertion.length, { y: 'end' }),
    });
    setFeedback('已追加内容到笔记末尾（按 Ctrl+S 保存）');
  }, [loaded?.writable]);

  const uploadAndInsertImage = useCallback(async (mimeType: ImageMimeType, dataBase64: string, caption?: string) => {
    if (!loaded?.writable) {
      setError('当前目录仅授权读取，无法保存粘贴的图片。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await uploadNoteAsset(location.rootId, location.path, mimeType, dataBase64);
      insertAtCursor((caption ? caption + '\n' : '') + result.markdown + '\n');
      setFeedback('图片已保存至 ' + result.relativePath + '（按 Ctrl+S 保存笔记）');
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }, [loaded?.writable, location.rootId, location.path, insertAtCursor]);

  useEffect(() => {
    if (!bridgeRef) return;
    bridgeRef.current = { appendMarkdown, insertAtCursor, jumpToLine, uploadAndInsertImage };
    return () => { bridgeRef.current = undefined; };
  }, [bridgeRef, appendMarkdown, insertAtCursor, jumpToLine, uploadAndInsertImage]);

  const handlePasteFile = useCallback((file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        void uploadAndInsertImage(file.type as ImageMimeType, reader.result);
      }
    };
    reader.readAsDataURL(file);
  }, [uploadAndInsertImage]);

  async function reload() {
    if (dirty && !window.confirm('放弃编辑器里未保存的修改，并重新读取当前磁盘版本？')) return;
    setBusy(true);
    try {
      openVersion(await loadNote(location));
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }

  const save = useCallback(async () => {
    if (!loaded || !dirty || conflicted || busy) return;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const result = await saveNote(location, draft, loaded.version);
      setLoaded(result.note);
      setFeedback('Markdown 已保存。上一个版本备份于 ' + result.backupFile);
    } catch (failure) {
      setError(message(failure));
      if (failure instanceof ApiError && failure.code === 'note_conflict') {
        setConflicted(true);
        setDisk(await loadNote(location).catch(() => undefined));
      }
    } finally {
      setBusy(false);
    }
  }, [loaded, dirty, conflicted, busy, location, draft]);

  function handleClose() {
    if (!busy && (!dirty || window.confirm('笔记有未保存的修改。放弃修改并关闭？'))) close();
  }

  const showPreview = viewMode !== 'edit';
  const body = <div className={'file-viewer form note-reader' + (embedded ? ' embedded-viewer' : '')}>
    {embedded && <div className="pane-toolbar">
      <div className="pane-title-group">
        <strong>{title}{dirty ? ' *' : ''}</strong>
        <small className="muted preserve-lines">{location.path}</small>
      </div>
      <div className="row pane-toolbar-actions">
        <button type="button" className="quiet-button" onClick={handleClose}>关闭</button>
      </div>
    </div>}
    {!embedded && <p className="muted preserve-lines">{location.path}</p>}
    <div className="row note-toolbar">
      {headings.length > 0 && (
        <button type="button" className="quiet-button" aria-pressed={showToc} onClick={() => setShowToc(!showToc)}>
          <ListTree className="tool-icon" aria-hidden="true" />大纲
        </button>
      )}
      <button type="button" disabled={busy} onClick={() => void reload()}>重新加载笔记</button>
      {loaded && <>
        <button type="button" aria-pressed={showPreview} onClick={() => setViewMode(showPreview ? 'edit' : 'split')}>Markdown 预览</button>
        {showPreview && (
          <button type="button" className="quiet-button" onClick={() => setViewMode(viewMode === 'preview' ? 'split' : 'preview')}>
            {viewMode === 'preview' ? '分屏编辑' : '仅预览'}
          </button>
        )}
        <button type="button" className={dirty ? 'primary' : undefined}
          disabled={busy || !dirty || !loaded.writable || conflicted}
          title="快捷键 Ctrl+S"
          onClick={() => void save()}>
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
      </>}
    </div>
    {error && <p role="alert" className="error">{error}</p>}
    {feedback && <p role="status" className="preserve-lines">{feedback}</p>}
    {dirty && <span className="muted">有未保存的笔记修改（Ctrl+S 保存 · Ctrl+V 可粘贴截图至 assets/）</span>}
    {selectionText && aiPrefs && onAsk && onAddReview && (
      <InlineAskBar context={contextSnapshot} aiPrefs={aiPrefs} hasProvider={hasProvider}
        onAsk={onAsk} onAddReview={onAddReview} onDismiss={() => setSelectionText('')} />
    )}
    {loaded && <>
      {!loaded.writable && <p className="muted">当前目录仅授权读取。</p>}
      <small className="muted">打开 Obsidian 需要已注册该 URI 协议，且目标文件在已打开或已注册的 Vault 内。</small>
      <div className={'note-workspace-body' + (showToc ? ' with-outline' : '') + (viewMode === 'split' ? ' split-preview' : '')}>
        {showToc && headings.length > 0 && (
          <aside className="doc-outline" aria-label="Markdown 标题大纲">
            <ul className="plain-list">
              {headings.map((item, idx) => (
                <li key={idx} style={{ paddingInlineStart: (item.level - 1) * 12 + 'px' }}>
                  <button type="button" className="quiet-button outline-item" onClick={() => jumpToLine(item.line)}>
                    <span>{item.text}</span><small className="muted">L{item.line}</small>
                  </button>
                </li>
              ))}
            </ul>
          </aside>
        )}
        {viewMode !== 'preview' && (
          <NoteEditor key={generation} initial={initial} writable={loaded.writable} update={setDraft}
            onSelection={(sel, line) => { setSelectionText(sel); setCursorLine(line); }}
            onSaveShortcut={() => void save()}
            onPasteImage={handlePasteFile}
            editorViewRef={editorViewRef} />
        )}
        {showPreview && (
          <Preview text={draft} location={location} onOpenLinkedFile={onOpenLinkedFile}
            onSeekTime={onSeekTime} onPreviewSelect={setSelectionText} />
        )}
      </div>
      {conflicted && (disk ? <ConflictView draft={draft} disk={disk.text} />
        : <p className="muted">无法读取磁盘版本。编辑器仍保留你的修改，可复制后重新加载。</p>)}
    </>}
    {!error && !loaded && <p role="status">正在读取笔记…</p>}
  </div>;

  if (embedded) return body;
  return <Dialog title={title} className="reader-dialog" onClose={handleClose}>{body}</Dialog>;
}
