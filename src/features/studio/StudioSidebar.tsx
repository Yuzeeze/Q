import { useMemo, useState } from 'react';
import { BookOpen, FileText, Globe, Search, Trash2 } from 'lucide-react';
import type { RootGrant } from '../../../shared/files.ts';
import type { StudioCard } from '../../../shared/studio.ts';
import { StudioLibrary, useStudioLibrary } from './StudioLibrary.tsx';
import { StudioPaneResizer } from './StudioPaneResizer.tsx';
import { studioDocKey, type StudioDocumentRef } from './studioDocuments.ts';
import type { useStudioLayout } from './useStudioLayout.ts';

type SidebarLayout = Pick<ReturnType<typeof useStudioLayout>,
  'dirOpen' | 'dirWidth' | 'setDirWidth' | 'persistUserSceneLayout'>;

export function StudioSidebar({ layout, roots, cards, courseDocs, activeDoc, dirtyNoteTitles, onOpen, onReveal, onDelete }: {
  layout: SidebarLayout;
  roots: RootGrant[];
  cards: StudioCard[];
  courseDocs: StudioDocumentRef[];
  activeDoc?: StudioDocumentRef;
  dirtyNoteTitles: Record<string, string>;
  onOpen: (doc: StudioDocumentRef) => void;
  onReveal: (card: StudioCard) => void;
  onDelete: (id: string) => void;
}) {
  const { dirOpen, dirWidth, setDirWidth, persistUserSceneLayout } = layout;
  const [dirTab, setDirTab] = useState<'files' | 'cards'>('files');
  const library = useStudioLibrary(roots);
  const [cardQuery, setCardQuery] = useState('');
  const activeDocKeyStr = activeDoc ? studioDocKey(activeDoc) : '';
  const filteredCards = useMemo(() => {
    const q = cardQuery.trim().toLowerCase();
    return cards
      .filter((c) => !q || c.title.toLowerCase().includes(q) || c.source.quote.toLowerCase().includes(q))
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [cards, cardQuery]);

  // Preserve the selected tab and searches across sidebar toggles.
  if (!dirOpen) return null;
  return (
    <aside className="studio-sidebar" style={{ width: `${dirWidth}px` }}>
      <div className="studio-sidebar-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={dirTab === 'files'} onClick={() => setDirTab('files')}>
          资料
        </button>
        <button type="button" role="tab" aria-selected={dirTab === 'cards'} onClick={() => setDirTab('cards')}>
          卡片 ({cards.length})
        </button>
      </div>

      {dirTab === 'files' ? (
        <div className="studio-sidebar-scroll">
          {courseDocs.length > 0 && (
            <section className="studio-dir-section">
              <div className="studio-dir-label">本课绑定资料</div>
              {courseDocs.map((doc) => {
                const key = studioDocKey(doc);
                const active = activeDocKeyStr === key;
                const isDirty = Boolean(dirtyNoteTitles[key]);
                return (
                  <button
                    key={key}
                    type="button"
                    className={`studio-dir-item ${active ? 'is-active' : ''}`}
                    onClick={() => onOpen(doc)}
                  >
                    {doc.kind === 'web'
                      ? <Globe size={14} />
                      : doc.kind === 'pdf'
                        ? <BookOpen size={14} />
                        : <FileText size={14} />}
                    <span>{doc.title}{isDirty ? ' · 未保存' : ''}</span>
                  </button>
                );
              })}
            </section>
          )}

          {roots.length > 0 && (
            <StudioLibrary roots={roots} library={library} activeDoc={activeDoc} dirtyNoteTitles={dirtyNoteTitles}
              onOpen={onOpen} />
          )}
        </div>
      ) : (
        <div className="studio-sidebar-scroll">
          <label className="studio-dir-search">
            <Search size={12} />
            <input
              type="search"
              placeholder="搜索问答与便签…"
              value={cardQuery}
              onChange={(e) => setCardQuery(e.target.value)}
            />
          </label>
          {filteredCards.length === 0 && (
            <p className="studio-dir-empty">在右侧原文划词或框选公式，即可生成独立问答卡片并持久化在这里。</p>
          )}
          {filteredCards.map((card) => (
            <div key={card.id} className="studio-card-list-row">
              <button
                type="button"
                className="studio-dir-item"
                onClick={() => onReveal(card)}
              >
                <span className="studio-ask-dot" style={{ background: card.color }} />
                <span className="studio-card-list-text">
                  <strong>{card.title}</strong>
                  <small>{card.source.title}{card.frame.open ? '' : ' · 已隐藏'}</small>
                </span>
              </button>
              <button
                type="button"
                className="studio-card-list-del"
                title="删除卡片与高亮"
                aria-label={`删除卡片 ${card.title}`}
                onClick={() => onDelete(card.id)}
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      <StudioPaneResizer pane="directory" width={dirWidth} onResize={setDirWidth}
        onCommit={(dirWidth) => persistUserSceneLayout({ dirWidth })} />
    </aside>
  );
}
