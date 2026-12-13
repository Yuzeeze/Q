import { useEffect, useState } from 'react';
import { MAX_HOME_PAGES } from '../../../shared/home.ts';
import type { HomePageConfig } from '../../../shared/home.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { useSlidingPill } from '../../components/useSlidingPill.ts';

type ChangePages = (update: (pages: HomePageConfig[], active: string) => {
  pages: HomePageConfig[]; active: string;
}, navigation?: boolean) => Promise<boolean>;

export function HomePageTabs({ pages, active, disabled, change }: {
  pages: HomePageConfig[];
  active: string;
  disabled: boolean;
  change: ChangePages;
}) {
  const [editor, setEditor] = useState<{
    mode: 'new' | 'rename' | 'copy'; title: string; pageId?: string; template?: 'blank' | 'learning';
  }>();
  const [dragged, setDragged] = useState<string>();
  const [error, setError] = useState('');
  const index = pages.findIndex(({ id }) => id === active);
  const selected = pages[index];
  const tabPill = useSlidingPill<HTMLElement>("button[aria-current='page']", `${active}:${pages.map((p) => p.id + p.title).join('|')}`);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (disabled || editor || event.isComposing || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || !/^Digit[1-9]$/u.test(event.code) || document.querySelector('[role="dialog"]')
        || (event.target instanceof HTMLElement && (event.target.isContentEditable || !!event.target.closest('input, textarea, select')))) return;
      const page = pages[Number(event.code.slice(-1)) - 1];
      if (!page) return;
      event.preventDefault();
      void change((latest) => ({ pages: latest, active: page.id }), true);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pages, disabled, editor, change]);

  function reorder(source: string, target: string) {
    void change((latest, current) => {
      const ordered = [...latest];
      const from = ordered.findIndex(({ id }) => id === source);
      const to = ordered.findIndex(({ id }) => id === target);
      if (from < 1 || to < 1 || to >= ordered.length) return { pages: latest, active: current };
      ordered.splice(to, 0, ...ordered.splice(from, 1));
      return { pages: ordered, active: current };
    });
  }

  function exportPage(page: HomePageConfig) {
    const cards = page.cards.map(({ id, kind, columns, height, hidden }) => ({ id, kind, columns, height, hidden }));
    const blob = new Blob([JSON.stringify({ title: page.title, cards }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `home-${page.id}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <nav ref={tabPill.containerRef} className="home-page-tabs" aria-label="首页标签页"
    data-multi={pages.length > 1 ? 'true' : undefined} data-has-pill={tabPill.ready ? 'true' : undefined}>
    {tabPill.ready && <span aria-hidden="true" className="sliding-pill"
      data-animated={tabPill.animated ? 'true' : undefined}
      data-moving={tabPill.moving ? 'true' : undefined}
      style={tabPill.pillStyle} />}
    {pages.map((page, index) => <button type="button" key={page.id} className="quiet-button"
      aria-current={page.id === active ? 'page' : undefined} disabled={disabled}
      draggable={!disabled && index > 0}
      onDragStart={(event) => { event.dataTransfer.setData('text/plain', page.id); setDragged(page.id); }}
      onDragEnd={() => setDragged(undefined)}
      onDragOver={(event) => { if (dragged && dragged !== page.id && index > 0 && !disabled) event.preventDefault(); }}
      onDrop={(event) => {
        if (!dragged || index === 0 || disabled) return;
        event.preventDefault();
        reorder(dragged, page.id);
        setDragged(undefined);
      }}
      onDoubleClick={() => { if (!disabled) { setError(''); setEditor({ mode: 'rename', title: page.title, pageId: page.id }); } }}
      onClick={() => void change((latest) => ({ pages: latest, active: page.id }), true)}>
      {page.icon && <span aria-hidden="true">{page.icon} </span>}{page.title}
    </button>)}
    <button type="button" className="quiet-button" disabled={disabled || pages.length >= MAX_HOME_PAGES}
      aria-label="新建首页标签页" onClick={() => { setError(''); setEditor({ mode: 'new', title: '', template: 'blank' }); }}>＋</button>
    {selected && pages.length > 1 && <span className="home-page-tab-actions">
      <button type="button" className="quiet-button" disabled={disabled}
        onClick={() => { setError(''); setEditor({ mode: 'rename', title: selected.title, pageId: active }); }}>重命名</button>
      <button type="button" className="quiet-button" disabled={disabled || pages.length >= MAX_HOME_PAGES}
        onClick={() => { setError(''); setEditor({ mode: 'copy', title: `${selected.title.slice(0, 36)} 副本` }); }}>复制标签页</button>
      <button type="button" className="quiet-button" disabled={disabled} onClick={() => exportPage(selected)}>导出布局</button>
      {index > 0 && <>
        <button type="button" className="quiet-button" aria-label="左移标签页" disabled={disabled || index === 1}
          onClick={() => reorder(active, pages[index - 1].id)}>←</button>
        <button type="button" className="quiet-button" aria-label="右移标签页" disabled={disabled || index === pages.length - 1}
          onClick={() => reorder(active, pages[index + 1].id)}>→</button>
        <button type="button" className="quiet-button danger-button" disabled={disabled} onClick={() => {
          if (window.confirm(`删除首页标签页「${selected.title}」及其中的组件配置？`)) {
            void change((latest, current) => ({
              pages: latest.filter(({ id }) => id !== active),
              active: current === active ? latest[0].id : current,
            }));
          }
        }}>删除标签页</button>
      </>}
    </span>}
    {editor && <Dialog title={editor.mode === 'rename' ? '重命名首页标签页' : editor.mode === 'copy' ? '复制首页标签页' : '新建首页标签页'}
      onClose={() => setEditor(undefined)}>
      <form className="form" onSubmit={async (event) => {
        event.preventDefault();
        const title = editor.title.trim();
        if (!title || disabled) return;
        const id = `page_${crypto.randomUUID()}`;
        const saved = await change((latest, current) => {
          if (editor.mode === 'rename') return {
            pages: latest.map((page) => page.id === editor.pageId ? { ...page, title } : page), active: current,
          };
          if (latest.length >= MAX_HOME_PAGES) return { pages: latest, active: current };
          const source = latest.find((page) => page.id === active) ?? latest[0];
          const learning = new Set(['focus', 'tasks', 'stopwatch', 'countdown']);
          const cards = editor.mode === 'copy' ? source.cards : latest[0].cards.filter((card) => card.id === card.kind)
            .map((card) => ({ ...card, hidden: editor.template !== 'learning' || !learning.has(card.kind) }));
          return { pages: [...latest, { id, title, cards }], active: id };
        });
        if (saved) setEditor(undefined);
        else setError('标签页未能保存。');
      }}>
        <label>标签页名称<input required maxLength={40} value={editor.title}
          onChange={(event) => setEditor({ ...editor, title: event.target.value })} /></label>
        {editor.mode === 'new' && <label>模板<select value={editor.template}
          onChange={(event) => setEditor({ ...editor, template: event.target.value === 'learning' ? 'learning' : 'blank' })}>
          <option value="blank">空白</option><option value="learning">学习</option>
        </select></label>}
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" className="primary" disabled={disabled || !editor.title.trim()}>保存</button>
      </form>
    </Dialog>}
  </nav>;
}
