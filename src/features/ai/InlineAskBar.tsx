import { useState } from 'react';
import { Sparkles, BookmarkPlus, ExternalLink } from 'lucide-react';
import { formatAnchorLabel } from '../../../shared/ai.ts';
import type { AiPreferences, AiSkill, SourceAnchor } from '../../../shared/ai.ts';
import type { DocumentContextSnapshot, InlineAskAction } from '../workbench/types.ts';

export function InlineAskBar({ context, aiPrefs, hasProvider, onAsk, onAddReview, onDismiss }: {
  context: DocumentContextSnapshot;
  aiPrefs: AiPreferences;
  hasProvider: boolean;
  onAsk: (action: InlineAskAction) => void;
  onAddReview: (prompt: string, anchor: SourceAnchor) => void;
  onDismiss: () => void;
}) {
  const [webTargetId, setWebTargetId] = useState(
    aiPrefs.defaultWebTargetId ?? aiPrefs.webTargets[0]?.id ?? '',
  );
  const quickSkills: AiSkill[] = aiPrefs.skills.slice(0, 3);
  const snippet = context.selectionText.trim();
  if (!snippet) return null;

  return <div className="inline-ask-bar" role="region" aria-label="划选追问工具条">
    <div className="inline-ask-meta">
      <Sparkles className="tool-icon" aria-hidden="true" />
      <span className="inline-ask-quote" title={snippet}>
        已选 {snippet.length} 字 · {formatAnchorLabel(context.anchor)}
      </span>
      <button type="button" className="quiet-button inline-ask-close" aria-label="收起划选工具条" onClick={onDismiss}>×</button>
    </div>
    <div className="row inline-ask-actions">
      {quickSkills.map((skill) => (
        <button key={skill.id} type="button" className="inline-ask-pill"
          onClick={() => onAsk({ skill, mode: hasProvider ? 'api' : 'web', webTargetId, context })}>
          {skill.label}
        </button>
      ))}
      {aiPrefs.webTargets.length > 0 && (
        <div className="inline-ask-web">
          <select aria-label="选择网页 AI" value={webTargetId} onChange={(event) => setWebTargetId(event.target.value)}>
            {aiPrefs.webTargets.map((target) => <option key={target.id} value={target.id}>{target.name}</option>)}
          </select>
          <button type="button" className="inline-ask-pill"
            onClick={() => onAsk({ skill: quickSkills[0], mode: 'web', webTargetId, context })}>
            <ExternalLink className="tool-icon" aria-hidden="true" />打包去网页 AI
          </button>
        </div>
      )}
      <button type="button" className="inline-ask-pill"
        onClick={() => {
          onAddReview(snippet.slice(0, 140), context.anchor);
          onDismiss();
        }}>
        <BookmarkPlus className="tool-icon" aria-hidden="true" />记入待巩固
      </button>
    </div>
  </div>;
}
