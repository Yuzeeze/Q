import { useCallback, useEffect, useRef, useState } from 'react';
import { snapshotSchema, workspaceSchema } from '../../shared/workspace.ts';
import type { PdfPosition, Snapshot, Workspace } from '../../shared/workspace.ts';
import { ApiError, loadWorkspace, message, patchPdfPosition as patchPdfApi, saveWorkspace } from './api.ts';

type SaveReason = 'changes' | 'course-navigation';
type PendingOperation = { reason: 'reload' } | { reason: SaveReason; result: Promise<Snapshot> };
const syncChannelName = 'mlw-workspace-sync';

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
  const channelRef = useRef<BroadcastChannel>(undefined);
  const draftRef = useRef<Workspace>(undefined);
  draftRef.current = draft;

  const broadcast = useCallback((next: Snapshot) => {
    try {
      channelRef.current?.postMessage({ type: 'snapshot', snapshot: next });
    } catch {
      // Ignore closed channel
    }
  }, []);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(syncChannelName);
    channelRef.current = channel;
    channel.onmessage = (event: MessageEvent) => {
      if (event.data?.type !== 'snapshot') return;
      const parsed = snapshotSchema.safeParse(event.data.snapshot);
      if (!parsed.success) return;
      if (!pending.current && !draftRef.current) {
        setSnapshot(parsed.data);
        setConflict(false);
        setError('');
      }
    };
    return () => {
      channel.close();
      channelRef.current = undefined;
    };
  }, []);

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
    const base = previous?.reason === 'course-navigation' ? previous.result.catch((failure) => {
      if (isRevisionConflict(failure)) throw failure;
      return snapshot;
    }) : Promise.resolve(snapshot);

    const runSave = async (target: Workspace, rev: string): Promise<Snapshot> => {
      try {
        return await saveWorkspace(target, rev);
      } catch (failure) {
        // Multi-tab resilience: rebase passive course-navigation updates onto the latest server revision.
        if (reason === 'course-navigation' && isRevisionConflict(failure)) {
          const latest = await loadWorkspace();
          if (latest.workspace.activeCourseId === target.activeCourseId) return latest;
          return saveWorkspace({ ...latest.workspace, activeCourseId: target.activeCourseId }, latest.revision);
        }
        throw failure;
      }
    };

    const result = base.then(({ revision }) => runSave(checked.data, revision));
    const operation = { reason, result };
    pending.current = operation;
    setSavingReason(reason);
    setDraft(checked.data);
    setError('');
    try {
      const saved = await result;
      setSnapshot(saved);
      broadcast(saved);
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

  const patchPdfPosition = useCallback(async (position: PdfPosition): Promise<boolean> => {
    try {
      const saved = await patchPdfApi(position);
      if (!pending.current && !draftRef.current) setSnapshot(saved);
      broadcast(saved);
      return true;
    } catch {
      return false;
    }
  }, [broadcast]);

  return {
    workspace: draft ?? snapshot?.workspace,
    draft,
    error,
    conflict,
    saving: savingReason !== undefined,
    savingReason,
    commit,
    patchPdfPosition,
    reload,
  };
}
