import { useCallback, useEffect, useRef, useState } from 'react';
import { basicSetup } from 'codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import Preview from './MarkdownPreview.tsx';
import type { FileLocation } from '../../../shared/actions.ts';
import type { AiAnchor, Provider } from '../../../shared/ai.ts';
import type { NoteDocument } from '../../../shared/files.ts';
import type { Home } from '../../../shared/home.ts';

type ReviewAnchor = NonNullable<NonNullable<Home['reviewItems']>[number]['anchor']>;

import { headingAt } from './heading.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { ErrorBoundary } from '../../components/ErrorBoundary.tsx';
import { ApiError, isPagesDemo, message } from '../../services/api.ts';
import { platform } from '../../platform/adapter.ts';
import { ReaderAssistant } from '../ai/ReaderAssistant.tsx';
import type { AssistantJumpTarget, IncomingAiPayload } from '../ai/contracts.ts';
import { SelectionMenu, type SelectionMenuAnchor } from '../ai/SelectionMenu.tsx';
import { extractSelectionWithTex } from '../ai/selectionTex.ts';
import { RelatedAnswersButton } from '../ai/RelatedAnswersButton.tsx';
import { loadNote, saveNote } from '../../services/fileApi.ts';
import { runSingleFlight } from '../../services/singleFlight.ts';
import { useBeforeUnloadWarning } from '../../services/useBeforeUnloadWarning.ts';
import { applyEditorChanges } from './editorText.ts';

function NoteEditor({ initial, writable, update, onSelection }: {
  initial: string;
  writable: boolean;
  update: (text: string) => void;
  onSelection: (info: { text: string; rect: DOMRect; heading?: string } | null) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const onSelectionRef = useRef(onSelection);
  onSelectionRef.current = onSelection;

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
            if (transaction.docChanged) {
              raw = applyEditorChanges(raw, transaction.changes);
              update(raw);
            }
            if (transaction.selectionSet || transaction.docChanged) {
              const range = transaction.state.selection.main;
              if (range.empty) {
                onSelectionRef.current(null);
              } else {
                const selected = transaction.state.sliceDoc(range.from, range.to).trim();
                if (!selected) {
                  onSelectionRef.current(null);
                } else {
                  const startCoord = transaction.view.coordsAtPos(range.from);
                  const endCoord = transaction.view.coordsAtPos(range.to);
                  if (startCoord && endCoord) {
                    const left = Math.min(startCoord.left, endCoord.left);
                    const right = Math.max(startCoord.right, endCoord.right, left + 8);
                    const top = Math.min(startCoord.top, endCoord.top);
                    const bottom = Math.max(startCoord.bottom, endCoord.bottom, top + 16);
                    const rect = new DOMRect(left, top, right - left, bottom - top);
                    const heading = headingAt(transaction.state.doc.toString(), range.from);
                    onSelectionRef.current({ text: selected, rect, heading });
                  }
                }
              }
            }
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

function flashElement(el: HTMLElement) {
  el.classList.remove('q-anchor-flash');
  void el.offsetWidth;
  el.classList.add('q-anchor-flash');
  window.setTimeout(() => el.classList.remove('q-anchor-flash'), 2600);
}

export default function NoteViewer({
  location,
  title,
  initialHeading,
  initialAnchor,
  initialAnchorNonce,
  courseContext,
  onAddAnchor,
  onOpenAnchor,
  onOpenStudio,
  close,
}: {
  location: FileLocation;
  title: string;
  initialHeading?: string;
  initialAnchor?: AiAnchor;
  initialAnchorNonce?: number;
  courseContext?: { id: string; name: string };
  onAddAnchor?: (kind: 'review' | 'mistake', itemTitle: string, anchor: ReviewAnchor) => Promise<boolean>;
  onOpenAnchor?: (anchor: AiAnchor) => void;
  onOpenStudio?: () => void;
  close: () => void;
}) {
  const [loaded, setLoaded] = useState<NoteDocument>();
  const [initial, setInitial] = useState('');
  const [draft, setDraft] = useState('');
  const [generation, setGeneration] = useState(0);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [anchorBusy, setAnchorBusy] = useState(false);
  const [showPreview, setShowPreview] = useState(Boolean(initialHeading || initialAnchor));
  const [conflicted, setConflicted] = useState(false);
  const [disk, setDisk] = useState<NoteDocument>();
  const previewContainer = useRef<HTMLDivElement>(null);
  const [assistant, setAssistant] = useState(false);
  const editorContainer = useRef<HTMLDivElement>(null);
  const selection = useRef('');
  const previewHeading = useRef<string | undefined>(undefined);
  const [selectionMenu, setSelectionMenu] = useState<(SelectionMenuAnchor & { heading?: string }) | null>(null);
  const [incoming, setIncoming] = useState<IncomingAiPayload>();
  const [jumpTarget, setJumpTarget] = useState<AssistantJumpTarget>();
  const [liveAnchors, setLiveAnchors] = useState<AiAnchor[]>([]);
  const seqRef = useRef(0);

  function editor() {
    const element = editorContainer.current?.querySelector<HTMLElement>('.cm-editor');
    return element ? EditorView.findFromDOM(element) : null;
  }

  function anchorSelection() {
    const state = editor()?.state;
    const range = state?.selection.main;
    const selected = (selection.current || (state && range ? state.sliceDoc(range.from, range.to) : '')).trim().replace(/\s+/gu, ' ').slice(0, 220);
    const heading = selection.current ? previewHeading.current : state && range ? headingAt(state.doc.toString(), range.from) : undefined;
    return { selected, heading };
  }

  async function addToolbarAnchor(kind: 'review' | 'mistake') {
    if (!onAddAnchor) return;
    await runSingleFlight({
      busy: anchorBusy,
      setBusy: setAnchorBusy,
      operation: () => {
        const { selected, heading } = anchorSelection();
        const label = selected || (heading ? `${title} · ${heading}` : title);
        return onAddAnchor(kind, label.slice(0, 240), {
          kind: 'markdown',
          location: { rootId: location.rootId, path: location.path },
          title: title.slice(0, 160),
          ...(heading ? { heading } : {}),
          ...(selected ? { excerpt: selected } : {}),
        });
      },
      success: () => setFeedback(kind === 'review' ? '已锚定并加入复习清单' : '已锚定并记入错题本'),
      failure: () => setFeedback('未保存。请检查工作区状态或是否已达 300 条上限，已有记录已保留。'),
      rejected: () => setFeedback('保存失败，请重试。已有记录已保留。'),
    });
  }

  // Track Markdown preview selection (with KaTeX TeX source extraction!)
  useEffect(() => {
    const capture = () => {
      const sel = window.getSelection();
      const extracted = extractSelectionWithTex(sel, previewContainer.current);
      if (extracted && previewContainer.current) {
        selection.current = extracted.text;
        const start = sel?.rangeCount ? sel.getRangeAt(0).startContainer : sel?.anchorNode;
        const headings = Array.from(previewContainer.current.querySelectorAll('h1,h2,h3,h4,h5,h6'));
        const heading = start
          ? headings.findLast((h) => h.contains(start) || !!(h.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING))?.textContent?.trim().slice(0, 160)
          : undefined;
        previewHeading.current = heading;
        setSelectionMenu({ text: extracted.text, rect: extracted.rect, heading });
      } else if (sel && sel.isCollapsed) {
        setSelectionMenu((prev) => (selection.current ? null : prev));
      }
    };
    document.addEventListener('selectionchange', capture);
    return () => document.removeEventListener('selectionchange', capture);
  }, []);

  const handleEditorSelection = useCallback((info: { text: string; rect: DOMRect; heading?: string } | null) => {
    if (!info) {
      setSelectionMenu(null);
      return;
    }
    selection.current = '';
    setSelectionMenu(info);
  }, []);

  const requestId = useRef(0);
  const mounted = useRef(true);
  const dirty = !!loaded && draft !== loaded.text;

  // Locate a heading/excerpt inside the current note (handles duplicate headings via excerpt disambiguation)
  const locateInCurrentNote = useCallback((heading?: string, excerpt?: string) => {
    const snippet = excerpt?.trim().slice(0, 48).toLowerCase();
    const container = previewContainer.current;
    if (container) {
      const headings = Array.from(container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'));
      const blocks = Array.from(container.querySelectorAll<HTMLElement>('p, li, blockquote, pre, tr, h1, h2, h3, h4, h5, h6'));
      if (snippet) {
        // Prefer a block that matches excerpt (and falls after the requested heading if duplicate headings exist)
        let afterHeading = !heading;
        let fallbackMatch: HTMLElement | undefined;
        for (const el of blocks) {
          if (heading && /^H[1-6]$/.test(el.tagName)) {
            afterHeading = el.textContent?.trim() === heading;
          }
          const text = el.textContent?.replace(/\s+/g, ' ').trim().toLowerCase() ?? '';
          if (text.includes(snippet)) {
            if (afterHeading) {
              el.scrollIntoView({ behavior: 'smooth', block: 'center' });
              flashElement(el);
              return true;
            }
            if (!fallbackMatch) fallbackMatch = el;
          }
        }
        if (fallbackMatch) {
          fallbackMatch.scrollIntoView({ behavior: 'smooth', block: 'center' });
          flashElement(fallbackMatch);
          return true;
        }
      }
      if (heading) {
        const target = headings.find((node) => node.textContent?.trim() === heading);
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          flashElement(target);
          return true;
        }
      }
    }
    // Fallback: select/scroll in CodeMirror editor
    const view = editor();
    if (view) {
      const doc = view.state.doc.toString();
      const needle = excerpt?.trim().slice(0, 40) || heading;
      if (needle) {
        const idx = doc.indexOf(needle);
        if (idx >= 0) {
          view.dispatch({
            selection: { anchor: idx, head: Math.min(doc.length, idx + needle.length) },
            effects: EditorView.scrollIntoView(idx, { y: 'center' }),
          });
          return true;
        }
      }
    }
    return false;
  }, []);

  useEffect(() => {
    const targetHeading = initialAnchor?.heading ?? initialHeading;
    const targetExcerpt = initialAnchor?.excerpt;
    if ((!targetHeading && !targetExcerpt) || !loaded) return;
    if (!showPreview) {
      setShowPreview(true);
      return;
    }
    const timer = window.setTimeout(() => {
      const found = locateInCurrentNote(targetHeading, targetExcerpt);
      if (!found && targetHeading) {
        setFeedback(`未在当前笔记中找到「${targetHeading}」，原文可能已修改。`);
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [initialHeading, initialAnchor, initialAnchorNonce, loaded, showPreview, locateInCurrentNote]);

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

  function askFromSelection(selectedText: string, heading?: string) {
    const cleanExcerpt = selectedText.replace(/\s+/gu, ' ').trim().slice(0, 240);
    const anchor: AiAnchor = {
      kind: 'markdown',
      rootId: location.rootId,
      path: location.path,
      title: title.slice(0, 180),
      ...(heading ? { heading: heading.slice(0, 180) } : {}),
      ...(cleanExcerpt ? { excerpt: cleanExcerpt } : {}),
    };
    const header = heading ? `${title} · ${heading}` : title;
    setAssistant(true);
    setIncoming({ id: ++seqRef.current, text: `${header}\n${selectedText}`, anchor });
    setSelectionMenu(null);
  }

  function handleJumpAnchor(anchor: AiAnchor) {
    if (anchor.kind === 'markdown' && anchor.rootId === location.rootId && anchor.path === location.path) {
      if (!showPreview) setShowPreview(true);
      window.setTimeout(() => {
        const ok = locateInCurrentNote(anchor.heading, anchor.excerpt);
        setFeedback(ok ? '已定位到笔记对应位置。' : '未在当前笔记中找到原摘录，原文可能已修改。');
      }, showPreview ? 0 : 80);
      return;
    }
    if (dirty && !window.confirm('当前笔记有未保存修改，跳转到其他资料会关闭当前窗口并放弃未保存更改。继续吗？')) {
      return;
    }
    onOpenAnchor?.(anchor);
  }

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
          <a
            href={loaded.obsidianUri}
            onClick={(event) => {
              if (!platform.isDesktop) return;
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              void platform.openExternal(loaded.obsidianUri).then((opened) => {
                if (!opened) setFeedback('无法打开 Obsidian，请确认已安装并注册 obsidian:// 协议。');
              });
            }}
          >在 Obsidian 定位</a>
          <button type="button" onClick={async () => {
            try {
              await navigator.clipboard.writeText(loaded.obsidianUri);
              setFeedback('已复制 Obsidian 地址');
            } catch {
              setFeedback(loaded.obsidianUri);
            }
          }}>复制 Obsidian 地址</button>
          {!isPagesDemo && <button aria-pressed={assistant} onClick={() => setAssistant(!assistant)}>问 AI</button>}
          {!isPagesDemo && onOpenStudio && (
            <button type="button" className="primary" onClick={() => {
              if (!dirty || window.confirm('切换到精读画布会关闭当前弹窗（未保存的更改将丢失）。继续吗？')) onOpenStudio();
            }}>精读画布</button>
          )}
          <RelatedAnswersButton
            location={location}
            liveAnchors={liveAnchors}
            onSelect={(hit: { provider?: Provider; threadId?: string; turnIndex: number }) => {
              setAssistant(true);
              setJumpTarget({ id: ++seqRef.current, ...hit });
            }}
          />
          {onAddAnchor && <>
            <button type="button" className="quiet-button" disabled={busy || anchorBusy} onClick={() => void addToolbarAnchor('review')}>加入复习</button>
            <button type="button" className="quiet-button" disabled={busy || anchorBusy} onClick={() => void addToolbarAnchor('mistake')}>记入错题</button>
          </>}
        </>}
      </div>
      {(initialAnchor?.heading || initialHeading) && <p className="muted">锚点章节：{initialAnchor?.heading || initialHeading}</p>}
      <div className="viewer-status-strip">
        {dirty && <span className="muted">有未保存的笔记修改</span>}
        {error && <span role="alert" className="error">{error}</span>}
        {feedback && <span role="status" className="muted preserve-lines">{feedback}</span>}
      </div>
      {loaded && <>
        {!loaded.writable && <p className="muted">当前目录仅授权读取。</p>}
        <small className="muted">打开 Obsidian 需要已注册该 URI 协议，且目标文件在已打开或已注册的 Vault 内。</small>
        <div ref={editorContainer} onPointerDown={() => { selection.current = ''; }}>
          <NoteEditor key={generation} initial={initial} writable={loaded.writable} update={setDraft} onSelection={handleEditorSelection} />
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
      <SelectionMenu
        anchor={selectionMenu}
        onAskAi={!isPagesDemo && selectionMenu ? () => askFromSelection(selectionMenu.text, selectionMenu.heading) : undefined}
        onReview={onAddAnchor && selectionMenu ? () => {
          const excerpt = selectionMenu.text.replace(/\s+/gu, ' ').trim().slice(0, 220);
          void onAddAnchor('review', excerpt.slice(0, 240), {
            kind: 'markdown',
            location: { rootId: location.rootId, path: location.path },
            title: title.slice(0, 160),
            ...(selectionMenu.heading ? { heading: selectionMenu.heading } : {}),
            excerpt,
          }).then((saved) => setFeedback(saved ? '已锚定并加入复习清单' : '未保存，请检查上限。'));
          setSelectionMenu(null);
        } : undefined}
        onMistake={onAddAnchor && selectionMenu ? () => {
          const excerpt = selectionMenu.text.replace(/\s+/gu, ' ').trim().slice(0, 220);
          void onAddAnchor('mistake', excerpt.slice(0, 240), {
            kind: 'markdown',
            location: { rootId: location.rootId, path: location.path },
            title: title.slice(0, 160),
            ...(selectionMenu.heading ? { heading: selectionMenu.heading } : {}),
            excerpt,
          }).then((saved) => setFeedback(saved ? '已锚定并记入错题本' : '未保存，请检查上限。'));
          setSelectionMenu(null);
        } : undefined}
        onCopy={selectionMenu ? () => {
          void navigator.clipboard.writeText(selectionMenu.text).then(
            () => setFeedback('已复制选中内容（公式保留原始 TeX）'),
            () => setFeedback('无法复制，请按 Ctrl+C 手动复制。'),
          );
          setSelectionMenu(null);
        } : undefined}
        onDismiss={() => setSelectionMenu(null)}
      />
    </div>
    {loaded && <ReaderAssistant
      open={assistant}
      close={() => setAssistant(false)}
      courseContext={courseContext}
      sourceLocation={location}
      incoming={incoming}
      jumpTarget={jumpTarget}
      onJumpAnchor={handleJumpAnchor}
      onAnchorsChanged={setLiveAnchors}
      quote={async () => {
        const state = editor()?.state;
        const selected = selection.current || (state && state.sliceDoc(state.selection.main.from, state.selection.main.to));
        if (!selected?.trim()) throw Error('请先在原文或预览中选中一段文字。');
        const heading = selection.current ? previewHeading.current : (state ? headingAt(state.doc.toString(), state.selection.main.from) : undefined);
        return {
          text: (heading ? `${title} · ${heading}` : title) + '\n' + selected,
          anchor: {
            kind: 'markdown',
            rootId: location.rootId,
            path: location.path,
            title: title.slice(0, 180),
            ...(heading ? { heading: heading.slice(0, 180) } : {}),
            excerpt: selected.replace(/\s+/gu, ' ').trim().slice(0, 240),
          },
        };
      }}
      insert={!loaded.writable || busy || conflicted ? undefined : (text) => {
        const view = editor();
        view?.dispatch({ changes: { from: view.state.doc.length, insert: '\n\n' + text + '\n' } });
      }}
    />}
  </Dialog>;
}
