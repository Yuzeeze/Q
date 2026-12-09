import { useCallback, useEffect, useRef, useState } from 'react';
import { workspaceSchema } from '../../shared/workspace.ts';
import type { Workspace } from '../../shared/workspace.ts';
import { ApiError, loadWorkspace, message, saveWorkspace } from './api.ts';
import type { WorkspaceSnapshot } from './api.ts';
import { useBeforeUnloadWarning } from './useBeforeUnloadWarning.ts';

type SaveReason = 'changes' | 'course-navigation' | 'page-navigation';
type SaveJob = {
  reason: SaveReason;
  update: (latest: Workspace) => Workspace;
  resolve: (saved: boolean) => void;
};

export function useWorkspace() {
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot>();
  const [draft, setDraft] = useState<Workspace>();
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [savingReason, setSavingReason] = useState<SaveReason>();
  const current = useRef<WorkspaceSnapshot>(undefined);
  const busy = useRef(false);
  const failed = useRef(false);
  const conflicted = useRef(false);
  const queue = useRef<SaveJob[]>([]);

  const reload = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setSavingReason('changes');
    setError('');
    try {
      current.current = await loadWorkspace();
      setSnapshot(current.current);
      setDraft(undefined);
      failed.current = false;
      conflicted.current = false;
      setConflict(false);
    } catch (failure) {
      setError(message(failure));
    } finally {
      busy.current = false;
      setSavingReason(undefined);
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);
  useBeforeUnloadWarning(!!draft && (savingReason === undefined || savingReason === 'changes'));

  const drain = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      for (let job = queue.current.shift(); job; job = queue.current.shift()) {
        const base = current.current!;
        setSavingReason(job.reason);
        setError('');
        let attemptedSave = false;
        try {
          const next = job.update(base.workspace);
          if (next !== base.workspace) {
            const checked = workspaceSchema.safeParse(next);
            if (!checked.success) {
              const issue = checked.error.issues[0];
              throw new Error(issue.path.join('.') + ' · ' + issue.message);
            }
            setDraft(checked.data);
            attemptedSave = true;
            current.current = await saveWorkspace(checked.data, base);
            setSnapshot(current.current);
            if (current.current.dialogAppearanceTemporary) setError('浏览器无法保存弹窗外观。本次外观调整仅在当前页面有效。');
          }
          setDraft(undefined);
          job.resolve(true);
        } catch (failure) {
          conflicted.current = failure instanceof ApiError && failure.code === 'stale_revision';
          failed.current = attemptedSave || conflicted.current;
          setConflict(conflicted.current);
          setError(message(failure));
          job.resolve(false);
          for (const queued of queue.current.splice(0)) queued.resolve(false);
        }
      }
    } finally {
      busy.current = false;
      setSavingReason(undefined);
    }
  }, []);

  const commitTransform = useCallback((update: SaveJob['update'], reason: SaveReason = 'changes') => {
    if (!current.current || conflicted.current || failed.current) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      if (reason !== 'changes') {
        const previous = queue.current.findIndex((job) => job.reason === reason);
        if (previous !== -1) queue.current.splice(previous, 1)[0].resolve(false);
      }
      queue.current.push({ reason, update, resolve });
      if (reason === 'changes') setSavingReason('changes');
      void drain();
    });
  }, [drain]);

  const commit = useCallback((next: Workspace, reason: SaveReason = 'changes') => {
    if (failed.current && draft === next && !conflicted.current) {
      failed.current = false;
      return commitTransform(() => next, reason);
    }
    const rendered = draft ?? snapshot?.workspace;
    if (!rendered) return Promise.resolve(false);
    const patch = Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== rendered[key as keyof Workspace]));
    return commitTransform((latest) => ({ ...latest, ...patch }), reason);
  }, [commitTransform, draft, snapshot]);

  return { workspace: draft ?? snapshot?.workspace, draft, error, conflict, saving: savingReason !== undefined, savingReason, commit, commitTransform, reload };
}
