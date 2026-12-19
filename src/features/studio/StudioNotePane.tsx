import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import { basicSetup } from 'codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { BookOpen, FileCode2, RefreshCw, Save } from 'lucide-react';
import type { FileLocation } from '../../../shared/actions.ts';
import type { NoteDocument } from '../../../shared/files.ts';
import type { StudioCard, StudioSource } from '../../../shared/studio.ts';
import MarkdownPreview from '../notes/MarkdownPreview.tsx';
import { applyEditorChanges } from '../notes/editorText.ts';
import { ApiError, message } from '../../services/api.ts';
import { loadNote, saveNote } from '../../services/fileApi.ts';
import { extractSelectionWithTex } from '../ai/selectionTex.ts';
import { applyDomHighlights, findMarkedCard, type InlineHighlightSpec } from './domHighlights.ts';

export interface StudioNoteHandle {
  appendMarkdown: (text: string) => void;
  locateSource: (source: StudioSource) => void;
  canWrite: () => boolean;
}

export interface NoteSessionSnapshot {
  draft: string;
  loadedText: string;
  loadedVersion: string;
  editing: boolean;
  scrollTop: number;
  dirty: boolean;
  title: string;
}

function cardPreviewText(card: StudioCard): string {
  if (card.kind === 'note') return card.noteText?.trim() || '（空便签）';
  const lastAssistant = [...card.messages].reverse().find((m) => m.role === 'assistant');
  return lastAssistant?.content.replace(/[#*`$>]/g, '').trim() || card.title;
}

const CONTEXT_BLOCK_SELECTOR = 'p, li, blockquote, pre, td, th, h1, h2, h3, h4, h5, h6, .katex-display';
const STEM_BLOCK_RE = /^(?:例\s*\d|例题|定理|引理|命题|推论|定义|证明|习题|解\s*[（(]|Example\b|Theorem\b|Lemma\b|Proposition\b|Definition\b|Proof\b|Problem\b|Exercise\b)/i;
const CONTEXT_BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'UL', 'OL', 'BLOCKQUOTE', 'PRE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE', 'FIGCAPTION', 'DT', 'DD',
]);

/**
 * Extracts clean plain text from a rendered Markdown block, replacing KaTeX nodes with their
 * original TeX annotation (`$...$` / `$$...$$`) and skipping MathML/HTML duplicates.
 */
export function extractCleanBlockText(el: Element): string {
  const readAnnotation = (katex: Element) =>
    katex.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ?? '';

  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const element = node as Element;
    const tag = element.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE') return '';
    if (element.classList.contains('katex-html') || element.classList.contains('studio-anchor-badge')) return '';
    if (element.classList.contains('katex-display')) {
      const tex = readAnnotation(element);
      if (tex) return `$$${tex}$$`;
    } else if (element.classList.contains('katex')) {
      const tex = readAnnotation(element);
      if (tex) return `$${tex}$`;
    } else if (element.classList.contains('katex-mathml')) {
      return '';
    }
    if (tag === 'BR') return '\n';
    const inner = Array.from(element.childNodes).map(walk).join('');
    return CONTEXT_BLOCK_TAGS.has(tag) ? `\n${inner}\n` : inner;
  };

  const raw = walk(el).replace(/\r\n?/g, '\n');
  if (el.tagName === 'PRE') return raw.trim();
  return raw
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function surroundingContextFromSelection(selection: Selection, container: HTMLElement): { context: string; heading?: string } {
  const range = selection.rangeCount ? selection.getRangeAt(0) : null;
  const startNode = range ? range.startContainer : selection.anchorNode;
  const startEl = startNode instanceof Element ? startNode : startNode?.parentElement;
  const block = startEl?.closest<Element>(CONTEXT_BLOCK_SELECTOR) ?? null;

  // Smart backtrack: collect up to 10 preceding sibling blocks (<= 1500 chars), stopping right after
  // including a heading or a stem/theorem/example block so the full problem statement enters context.
  const before: string[] = [];
  if (block) {
    let prev: Element | null = block.previousElementSibling;
    let prevBudget = 1500;
    let prevCount = 0;
    while (prev && prevCount < 10 && prevBudget > 0) {
      const text = extractCleanBlockText(prev);
      prevCount++;
      if (text) {
        const isHeading = /^H[1-6]$/.test(prev.tagName);
        const isStem = STEM_BLOCK_RE.test(text.replace(/\s+/g, ' ').trim());
        if (text.length > prevBudget) {
          before.unshift(text.slice(-prevBudget));
          prevBudget = 0;
        } else {
          before.unshift(text);
          prevBudget -= text.length;
        }
        if (isHeading || isStem) break;
      }
      prev = prev.previousElementSibling;
    }
  }

  const current = block ? extractCleanBlockText(block) : '';

  // Forward fill: up to 2 adjacent sibling blocks (<= 500 chars) so trailing sub-questions are not cut mid-sentence.
  const after: string[] = [];
  if (block) {
    let next: Element | null = block.nextElementSibling;
    let nextBudget = 500;
    let nextCount = 0;
    while (next && nextCount < 2 && nextBudget > 0) {
      const text = extractCleanBlockText(next);
      nextCount++;
      if (text) {
        if (text.length > nextBudget) {
          after.push(text.slice(0, nextBudget));
          nextBudget = 0;
        } else {
          after.push(text);
          nextBudget -= text.length;
        }
      }
      next = next.nextElementSibling;
    }
  }

  const headings = Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6'));
  const heading = startNode
    ? headings.findLast((h) => h.contains(startNode) || !!(h.compareDocumentPosition(startNode) & Node.DOCUMENT_POSITION_FOLLOWING))?.textContent?.trim().slice(0, 160)
    : undefined;
  const parts = [...before, current, ...after].filter(Boolean);
  return {
    context: parts.join('\n\n').slice(0, 2600),
    heading,
  };
}

export function StudioNotePane({
  location,
  title,
  cards,
  fontPx,
  handleRef,
  sessionState,
  onSessionChange,
  onSelectAsk,
  onOpenCard,
  onHoverPreview,
  onAnchorOrderChange,
}: {
  location: FileLocation;
  title: string;
  cards: StudioCard[];
  fontPx: number;
  handleRef?: Ref<StudioNoteHandle>;
  sessionState?: NoteSessionSnapshot;
  onSessionChange?: (snapshot: NoteSessionSnapshot) => void;
  onSelectAsk: (payload: { rect: DOMRect; source: StudioSource }) => void;
  onOpenCard: (cardId: string) => void;
  onHoverPreview: (info: { text: string; x: number; y: number } | null) => void;
  onAnchorOrderChange?: (orderMap: Record<string, number>) => void;
}) {
  const [loaded, setLoaded] = useState<NoteDocument>();
  const [draft, setDraft] = useState(sessionState?.draft ?? '');
  const [editing, setEditing] = useState(sessionState?.editing ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [conflicted, setConflicted] = useState(false);

  const previewRef = useRef<HTMLDivElement>(null);
  const editorHostRef = useRef<HTMLDivElement>(null);
  const editorViewRef = useRef<EditorView | null>(null);
  const scrollTopRef = useRef<number>(sessionState?.scrollTop ?? 0);
  const restoredScrollRef = useRef(false);
  const initialSessionRef = useRef(sessionState);
  initialSessionRef.current = sessionState;
  const onSessionRef = useRef(onSessionChange);
  onSessionRef.current = onSessionChange;
  const onAnchorOrderChangeRef = useRef(onAnchorOrderChange);
  onAnchorOrderChangeRef.current = onAnchorOrderChange;
  const dirty = !!loaded && draft !== loaded.text;

  const locateTimer = useRef<number | undefined>(undefined);
  const flashTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    window.clearTimeout(locateTimer.current);
    window.clearTimeout(flashTimer.current);
  }, []);
  const docHighlights = useMemo<InlineHighlightSpec[]>(
    () =>
      cards
        .filter((c) => c.source.surface === 'markdown' && c.source.rootId === location.rootId && c.source.path === location.path && c.source.quote.trim())
        .map((c) => ({
          id: c.id,
          color: c.color,
          quote: c.source.quote,
          preview: cardPreviewText(c),
        })),
    [cards, location.rootId, location.path],
  );

  // Load Markdown note while preserving any unsaved session draft & scroll position
  useEffect(() => {
    let active = true;
    const abort = new AbortController();
    const saved = initialSessionRef.current;
    setError('');
    setFeedback('');
    setConflicted(false);
    setEditing(saved?.editing ?? false);
    scrollTopRef.current = saved?.scrollTop ?? 0;
    restoredScrollRef.current = false;
    void loadNote(location, abort.signal).then(
      (doc) => {
        if (!active) return;
        setLoaded(doc);
        if (saved && saved.dirty) {
          setDraft(saved.draft);
          if (saved.loadedVersion && saved.loadedVersion !== doc.version) {
            setConflicted(true);
            setFeedback('已保留未保存草稿；磁盘上的原笔记已变化，请核对后重新加载或另存。');
          }
        } else {
          setDraft(doc.text);
        }
      },
      (err) => {
        if (active) setError(message(err));
      },
    );
    return () => { active = false; abort.abort(); };
  }, [location.rootId, location.path]);

  // Restore reading scroll position AFTER loaded Markdown DOM has actually committed
  useEffect(() => {
    if (!loaded || editing || restoredScrollRef.current || scrollTopRef.current <= 0) return;
    const target = scrollTopRef.current;
    restoredScrollRef.current = true;
    const apply = () => {
      if (previewRef.current) previewRef.current.scrollTop = target;
    };
    apply();
    const raf = window.requestAnimationFrame(apply);
    return () => window.cancelAnimationFrame(raf);
  }, [loaded, editing]);

  // Report live session snapshot to StudyStudio so switching docs preserves draft, mode & scrollTop
  useEffect(() => {
    if (!loaded) return;
    onSessionRef.current?.({
      draft,
      loadedText: loaded.text,
      loadedVersion: loaded.version,
      editing,
      scrollTop: scrollTopRef.current,
      dirty: draft !== loaded.text,
      title,
    });
  }, [loaded, draft, editing, title]);

  // Mount CodeMirror only when editing mode is toggled on
  useEffect(() => {
    if (!editing || !loaded || !editorHostRef.current) return;
    let raw = draft;
    const view = new EditorView({
      parent: editorHostRef.current,
      state: EditorState.create({
        doc: draft,
        extensions: [
          basicSetup,
          markdown(),
          EditorView.lineWrapping,
          EditorState.readOnly.of(!loaded.writable),
          EditorView.editable.of(loaded.writable),
          EditorView.contentAttributes.of({ 'aria-label': '精读笔记原文编辑', spellcheck: 'false' }),
          EditorView.updateListener.of((tx) => {
            if (!tx.docChanged) return;
            raw = applyEditorChanges(raw, tx.changes);
            setDraft(raw);
          }),
        ],
      }),
    });
    editorViewRef.current = view;
    return () => {
      editorViewRef.current = null;
      view.destroy();
    };
  }, [editing, loaded]);

  // Apply non-destructive inline highlights in reading view
  useEffect(() => {
    if (editing || !previewRef.current) {
      if (editing) onAnchorOrderChangeRef.current?.({});
      return;
    }
    const article = previewRef.current.querySelector<HTMLElement>('.markdown-preview');
    const raf = window.requestAnimationFrame(() => {
      const orderMap = applyDomHighlights(article, docHighlights);
      onAnchorOrderChangeRef.current?.(orderMap);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [editing, loaded, draft, docHighlights]);

  async function handleSave() {
    if (!loaded || !dirty || !loaded.writable || conflicted) return;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const res = await saveNote(location, draft, loaded.version);
      setLoaded(res.note);
      setFeedback('已保存 Markdown（备份：' + res.backupFile + '）');
    } catch (err) {
      setError(message(err));
      if (err instanceof ApiError && err.code === 'note_conflict') setConflicted(true);
    } finally {
      setBusy(false);
    }
  }

  async function handleReload() {
    if (dirty && !window.confirm('放弃当前未保存修改并重新加载磁盘版本？')) return;
    setBusy(true);
    setError('');
    setFeedback('');
    setConflicted(false);
    try {
      const doc = await loadNote(location);
      setLoaded(doc);
      setDraft(doc.text);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  useImperativeHandle(handleRef, () => ({
    canWrite: () => Boolean(loaded?.writable && !conflicted),
    appendMarkdown: (text: string) => {
      if (!loaded?.writable || conflicted) return;
      if (editorViewRef.current) {
        const view = editorViewRef.current;
        view.dispatch({ changes: { from: view.state.doc.length, insert: '\n\n' + text + '\n' } });
      } else {
        setDraft((prev) => prev + '\n\n' + text + '\n');
      }
      setFeedback('已追加到笔记草稿，点击「保存」写入磁盘。');
    },
    locateSource: (source: StudioSource) => {
      setEditing(false);
      window.clearTimeout(locateTimer.current);
      locateTimer.current = window.setTimeout(() => {
        const container = previewRef.current;
        if (!container) return;
        const mark = container.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(source.parentCardId ?? '')}"]`);
        if (mark) {
          mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
        const needle = source.quote.replace(/\s+/g, ' ').trim().slice(0, 40).toLowerCase();
        const blocks = Array.from(container.querySelectorAll<HTMLElement>('p, li, blockquote, h1, h2, h3, h4, h5, h6'));
        const hit = (needle && blocks.find((b) => (b.textContent ?? '').replace(/\s+/g, ' ').toLowerCase().includes(needle)))
          || (source.heading ? blocks.find((b) => b.textContent?.trim() === source.heading) : undefined);
        if (hit) {
          container.querySelector('.q-anchor-flash')?.classList.remove('q-anchor-flash');
          hit.scrollIntoView({ behavior: 'smooth', block: 'center' });
          hit.classList.remove('q-anchor-flash');
          void hit.offsetWidth;
          hit.classList.add('q-anchor-flash');
          window.clearTimeout(flashTimer.current);
          flashTimer.current = window.setTimeout(() => hit.classList.remove('q-anchor-flash'), 2400);
        }
      }, 60);
    },
  }), [loaded, conflicted]);

  // Ctrl+S save shortcut while editing or dirty
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's' && dirty) {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dirty, loaded, draft, conflicted]);

  return (
    <div className="studio-doc-pane">
      <div className="studio-doc-toolbar">
        <span className="studio-doc-path" title={location.path}>{location.path}</span>
        <div className="studio-doc-actions">
          <button type="button" className="quiet-button" aria-pressed={editing} onClick={() => setEditing((v) => !v)}>
            {editing ? <><BookOpen size={14} /> 阅读视图</> : <><FileCode2 size={14} /> 编辑原文</>}
          </button>
          {dirty && loaded?.writable && (
            <button type="button" className="primary" disabled={busy || conflicted} onClick={() => void handleSave()}>
              <Save size={14} /> 保存
            </button>
          )}
          <button type="button" className="quiet-button" title="重新加载" disabled={busy} onClick={() => void handleReload()}>
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {error && <div className="studio-doc-banner is-error" role="alert">{error}</div>}
      {feedback && <div className="studio-doc-banner" role="status">{feedback}</div>}
      {!loaded && !error && <p className="studio-doc-empty">正在读取笔记…</p>}

      {loaded && editing && (
        <div className="studio-editor-wrap" ref={editorHostRef} />
      )}

      {loaded && !editing && (
        <div
          ref={previewRef}
          className="studio-reader-scroll"
          style={{ fontSize: `${fontPx}px` }}
          onScroll={(event) => {
            scrollTopRef.current = event.currentTarget.scrollTop;
            if (loaded) {
              onSessionRef.current?.({
                draft,
                loadedText: loaded.text,
                loadedVersion: loaded.version,
                editing,
                scrollTop: scrollTopRef.current,
                dirty: draft !== loaded.text,
                title,
              });
            }
          }}
          onClick={(event) => {
            const hit = findMarkedCard(event.target);
            if (!hit) return;
            event.preventDefault();
            event.stopPropagation();
            onOpenCard(hit.cardId);
          }}
          onMouseMove={(event) => {
            const hit = findMarkedCard(event.target);
            onHoverPreview(hit?.preview ? { text: hit.preview, x: event.clientX, y: event.clientY } : null);
          }}
          onMouseLeave={() => onHoverPreview(null)}
          onMouseUp={() => {
            const sel = window.getSelection();
            const container = previewRef.current;
            const extracted = extractSelectionWithTex(sel, container);
            if (!extracted || !sel || !container) return;
            const { context, heading } = surroundingContextFromSelection(sel, container);
            onSelectAsk({
              rect: extracted.rect,
              source: {
                surface: 'markdown',
                rootId: location.rootId,
                path: location.path,
                title: title.slice(0, 180),
                ...(heading ? { heading } : {}),
                quote: extracted.text.slice(0, 3500),
                contextSnippet: context || extracted.text.slice(0, 2000),
              },
            });
          }}
        >
          <MarkdownPreview text={draft} />
        </div>
      )}
    </div>
  );
}
