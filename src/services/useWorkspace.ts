import { useCallback, useEffect, useRef, useState } from 'react';
import { workspaceSchema } from '../../shared/workspace.ts';
import type { Snapshot, Workspace } from '../../shared/workspace.ts';
import { ApiError, loadWorkspace, message, saveWorkspace } from './api.ts';

type SaveReason = 'changes' | 'course-navigation';
type PendingOperation = { reason: 'reload' } | { reason: SaveReason; result: Promise<Snapshot> };

function isRevisionConflict(failure: unknown) {
  return failure instanceof ApiError && failure.code === 'stale_revision';
}

export function useWorkspace() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [draft, setDraft] = useState<Workspace>();
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [savingReason, setSavingReason] = useState<SaveReason>();
  const pending = useRef<PendingOperation>(undefined);

  const reload = useCallback(async () => {
    if (pending.current) return;
    pending.current = { reason: 'reload' };
    setSavingReason('changes');
    setError('');
    try {
      setSnapshot(await loadWorkspace());
      setDraft(undefined);
      setConflict(false);
    } catch (failure) {
      setError(message(failure));
    } finally {
      pending.current = undefined;
      setSavingReason(undefined);
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  useEffect(() => {
    if (!draft || savingReason === 'course-navigation') return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [draft, savingReason]);

  async function commit(next: Workspace, reason: SaveReason = 'changes'): Promise<boolean> {
    const previous = pending.current;
    if (!snapshot || conflict || (previous && (previous.reason !== 'course-navigation' || reason !== 'changes'))) return false;
    const checked = workspaceSchema.safeParse(next);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      throw new Error(issue.path.join('.') + ' · ' + issue.message);
    }
    // An edit can wait for the metadata write and then use its returned revision.
    const base = previous?.reason === 'course-navigation' ? previous.result.catch((failure) => {
      if (isRevisionConflict(failure)) throw failure;
      return snapshot;
    }) : Promise.resolve(snapshot);
    const result = base.then(({ revision }) => saveWorkspace(checked.data, revision));
    const operation = { reason, result };
    pending.current = operation;
    setSavingReason(reason);
    setDraft(checked.data);
    setError('');
    try {
      setSnapshot(await result);
      if (pending.current === operation) setDraft(undefined);
      return true;
    } catch (failure) {
      if (pending.current === operation) {
        if (isRevisionConflict(failure)) setConflict(true);
        setError(message(failure));
      }
      return false;
    } finally {
      if (pending.current === operation) {
        pending.current = undefined;
        setSavingReason(undefined);
      }
    }
  }

  return { workspace: draft ?? snapshot?.workspace, draft, error, conflict, saving: savingReason !== undefined, savingReason, commit, reload };
}
