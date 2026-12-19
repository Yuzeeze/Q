import { useEffect, useState } from 'react';
import { DEFAULT_HOME_PAGE_ID } from '../../../shared/home.ts';
import type { Workspace } from '../../../shared/workspace.ts';
import type { HomeLayoutDraft } from './HomeLayoutEditor.tsx';

export function useHomeLayoutDrafts(workspace: Workspace | undefined, saving: boolean, workspaceDraft: Workspace | undefined) {
  const homePageId = workspace?.home.activePageId ?? workspace?.home.pages?.[0].id ?? DEFAULT_HOME_PAGE_ID;
  const [homeDrafts, setHomeDrafts] = useState(() => new Map<string, HomeLayoutDraft>());
  const homeDraft = homeDrafts.get(homePageId);
  const isEdited = (draft: HomeLayoutDraft) => draft.original !== draft.cards
    && JSON.stringify(draft.original) !== JSON.stringify(draft.cards);
  const homeChanged = Array.from(homeDrafts.values()).some(isEdited);
  function setHomeDraft(next?: HomeLayoutDraft) {
    setHomeDrafts((current) => {
      const drafts = new Map(current);
      if (next) drafts.set(next.pageId, next);
      else drafts.delete(homePageId);
      return drafts;
    });
  }
  const homePages = workspace?.home.pages;
  useEffect(() => {
    if (!workspace || saving || workspaceDraft) return;
    const ids = new Set(homePages?.map(({ id }) => id) ?? [DEFAULT_HOME_PAGE_ID]);
    setHomeDrafts((current) => {
      if (Array.from(current.keys()).every((id) => ids.has(id))) return current;
      return new Map(Array.from(current).filter(([id]) => ids.has(id)));
    });
  }, [homePages, saving, workspaceDraft, workspace]);
  return {
    homePageId, homeDraft, homeChanged, setHomeDraft,
    activePageChanged: !!homeDraft && isEdited(homeDraft),
    clearHomeDrafts: () => setHomeDrafts(new Map()),
  };
}
