import { useState, type Dispatch, type SetStateAction, type RefObject } from 'react';
import { SlidersHorizontal, Trash2 } from 'lucide-react';
import type { StudioState, StudioTemplate } from '../../../shared/studio.ts';

type Toggle = Dispatch<SetStateAction<boolean>>;

export function StudioTemplateMenu({ templates, updateStudio, tplPopoverRef, tplMenuOpen, setTplMenuOpen, setAiMenuOpen }: {
  templates: StudioState['templates'];
  updateStudio: (update: (state: StudioState) => StudioState, immediate?: boolean) => void;
  tplPopoverRef: RefObject<HTMLDivElement | null>;
  tplMenuOpen: boolean;
  setTplMenuOpen: Toggle;
  setAiMenuOpen: Toggle;
}) {
  const [newTplTitle, setNewTplTitle] = useState('');
  const [newTplBody, setNewTplBody] = useState('');
  const [newTplColor, setNewTplColor] = useState('#0F766E');

  return (
    <div className="studio-pop-anchor">
      <button type="button" className="quiet-button" aria-expanded={tplMenuOpen} onClick={() => { setTplMenuOpen((v) => !v); setAiMenuOpen(false); }}>
        <SlidersHorizontal size={14} /> 模板
      </button>
      {tplMenuOpen && (
        <div ref={tplPopoverRef} className="studio-popover studio-tpl-popover" role="region" aria-label="划词提问模板设置">
          <div className="studio-pop-head">
            <strong>划词提问模板</strong>
            <button type="button" className="quiet-button" onClick={() => setTplMenuOpen(false)}>关闭</button>
          </div>
          <div className="studio-tpl-list">
            {templates.map((tpl) => (
              <div key={tpl.id} className="studio-tpl-row">
                <label>
                  <input
                    type="checkbox"
                    checked={tpl.enabled}
                    onChange={(e) =>
                      updateStudio((prev) => ({
                        ...prev,
                        templates: prev.templates.map((t) => (t.id === tpl.id ? { ...t, enabled: e.target.checked } : t)),
                      }), true)
                    }
                  />
                  <span className="studio-ask-dot" style={{ background: tpl.color }} />
                  <span>{tpl.title}</span>
                </label>
                {!tpl.builtIn && (
                  <button
                    type="button"
                    aria-label={`删除模板 ${tpl.title}`}
                    onClick={() =>
                      updateStudio((prev) => ({
                        ...prev,
                        templates: prev.templates.filter((t) => t.id !== tpl.id),
                      }), true)
                    }
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>
          <form
            className="studio-tpl-add"
            onSubmit={(e) => {
              e.preventDefault();
              if (!newTplTitle.trim() || !newTplBody.trim()) return;
              const created: StudioTemplate = {
                id: 'tpl-' + crypto.randomUUID().slice(0, 8),
                title: newTplTitle.trim().slice(0, 40),
                body: newTplBody.trim().slice(0, 1000),
                color: newTplColor,
                kind: 'ask',
                enabled: true,
              };
              updateStudio((prev) => ({ ...prev, templates: [...prev.templates, created] }), true);
              setNewTplTitle('');
              setNewTplBody('');
            }}
          >
            <div className="studio-tpl-add-row">
              <input type="color" aria-label="模板颜色" value={newTplColor} onChange={(e) => setNewTplColor(e.target.value)} />
              <input placeholder="新模板名称（如：举反例）" maxLength={40} value={newTplTitle} onChange={(e) => setNewTplTitle(e.target.value)} />
            </div>
            <textarea rows={2} placeholder="提问指令，例如：针对这段结论构造一个边界反例…" value={newTplBody} onChange={(e) => setNewTplBody(e.target.value)} />
            <button type="submit" className="primary" disabled={!newTplTitle.trim() || !newTplBody.trim()}>添加模板</button>
          </form>
        </div>
      )}
    </div>
  );
}
