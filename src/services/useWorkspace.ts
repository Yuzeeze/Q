import { useCallback, useEffect, useRef, useState } from 'react';
import { workspaceSchema } from '../../shared/workspace.ts';
import type { Workspace } from '../../shared/workspace.ts';
import { ApiError, loadWorkspace, message, saveWorkspace } from './api.ts';
import type { ClientWorkspaceSnapshot } from './api.ts';
import { useBeforeUnloadWarning } from './useBeforeUnloadWarning.ts';

type SaveReason = 'changes' | 'course-navigation' | 'page-navigation' | 'pdf-position';
type SaveJob = {
  reason: SaveReason;
  update: (latest: Workspace) => Workspace;
  resolve: (saved: boolean) => void;
};

export function useWorkspace() {
  const [snapshot, setSnapshot] = useState<ClientWorkspaceSnapshot>();
  const [draft, setDraft] = useState<Workspace>();
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [savingReason, setSavingReason] = useState<SaveReason>();
  const savedSnapshotRef = useRef<ClientWorkspaceSnapshot>(undefined);
  const busy = useRef(false);
  const failed = useRef(false);
  const conflicted = useRef(false);
  const queue = useRef<SaveJob[]>([]);
  const drainPromiseRef = useRef<Promise<void> | null>(null);

  const reload = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setSavingReason('changes');
    setError('');
    try {
      savedSnapshotRef.current = await loadWorkspace();
      setSnapshot(savedSnapshotRef.current);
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
    if (busy.current) return drainPromiseRef.current ?? undefined;
    busy.current = true;
    // Publish the promise before processing even a no-op or a synchronous
    // validation failure. Otherwise finally can run before the assignment.
    const run = Promise.resolve().then(async () => {
      try {
        for (let job = queue.current.shift(); job; job = queue.current.shift()) {
          const base = savedSnapshotRef.current!;
          setSavingReason(job.reason);
          setError('');
          let attemptedSave = false;
          let attempted: Workspace | undefined;
          try {
            const next = job.update(base.workspace);
            if (next !== base.workspace) {
              // Navigation transforms change a single identifier; pdf-position and changes
              // validate full schema before hitting the server.
              const checked = job.reason === 'changes' || job.reason === 'pdf-position'
                ? workspaceSchema.safeParse(next)
                : { success: true as const, data: next };
              if (!checked.success) {
                const issue = checked.error.issues[0];
                throw new Error(issue.path.join('.') + ' · ' + issue.message);
              }
              if (job.reason === 'changes') setDraft(checked.data);
              attempted = checked.data;
              attemptedSave = true;
              savedSnapshotRef.current = await saveWorkspace(checked.data, base);
              setSnapshot(savedSnapshotRef.current);
              if (savedSnapshotRef.current.appearanceExtrasTemporary) setError('浏览器无法保存外观设置。本次外观调整仅在当前页面有效。');
            }
            setDraft(undefined);
            job.resolve(true);
          } catch (failure) {
            if (attempted) setDraft(attempted);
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
        drainPromiseRef.current = null;
      }
    });
    drainPromiseRef.current = run;
    return run;
  }, []);

  const flush = useCallback(async () => {
    while (drainPromiseRef.current || queue.current.length > 0) {
      if (drainPromiseRef.current) await drainPromiseRef.current;
      else await drain();
    }
    return !failed.current && !conflicted.current;
  }, [drain]);

  useEffect(() => {
    const onBeforeClose = (event: Event) => {
      const detail = (event as CustomEvent<Promise<void>[]>).detail;
      if (!Array.isArray(detail)) return;
      detail.push((async () => {
        const ok = await flush();
        if (!ok) throw new Error('Workspace changes have not finished saving');
      })());
    };
    window.addEventListener('q-before-close', onBeforeClose);
    return () => window.removeEventListener('q-before-close', onBeforeClose);
  }, [flush]);

  const commitTransform = useCallback((update: SaveJob['update'], reason: SaveReason = 'changes') => {
    // A reload owns busy without an active drain. Do not strand a queued write.
    if ((busy.current && !drainPromiseRef.current) || !savedSnapshotRef.current || conflicted.current || failed.current) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      if (reason === 'course-navigation' || reason === 'page-navigation') {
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

  return { workspace: draft ?? snapshot?.workspace, draft, error, conflict, saving: savingReason !== undefined, savingReason, commit, commitTransform, flush, reload };
}
