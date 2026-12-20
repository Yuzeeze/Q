import { useState } from 'react';
import type { FocusMode, FocusTimer } from '../../../shared/home.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { runSingleFlight } from '../../services/singleFlight.ts';

export function FocusCompleteBar({ timer, disabled, hasTask, canStart, finishTask, start, addReview, close }: {
  timer: FocusTimer;
  disabled: boolean;
  hasTask: boolean;
  canStart: boolean;
  finishTask: () => Promise<boolean>;
  start: (mode: FocusMode, seconds?: number) => Promise<boolean>;
  addReview: (title: string) => Promise<boolean>;
  close: () => void;
}) {
  const [review, setReview] = useState<string>();
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  return <aside className="focus-complete-bar" aria-label="计时结算">
    <strong role="status">{timer.mode === 'focus' ? '专注完成' : '休息结束'}</strong>
    {hasTask && <button type="button" disabled={disabled} onClick={() => void finishTask()}>标记任务完成</button>}
    {timer.mode === 'focus' ? <>
      <button type="button" disabled={disabled || !canStart} onClick={async () => { if (await start('focus', 300)) close(); }}>＋5 分钟</button>
      <button type="button" disabled={disabled} onClick={() => { setError(''); setReview(''); }}>记 1 条卡点</button>
      <button type="button" disabled={disabled || !canStart} onClick={async () => { if (await start('short')) close(); }}>开始短休</button>
      <button type="button" disabled={disabled || !canStart} onClick={async () => { if (await start('long')) close(); }}>开始长休</button>
    </> : <button type="button" disabled={disabled || !canStart} onClick={async () => { if (await start('focus')) close(); }}>开始专注</button>}
    <button type="button" className="quiet-button" onClick={close}>关闭结算</button>
    {review !== undefined && <Dialog title="记录卡点" onClose={() => setReview(undefined)}>
      <form className="form" onSubmit={async (event) => {
        event.preventDefault();
        if (!review.trim()) return;
        await runSingleFlight({
          busy: submitting,
          setBusy: setSubmitting,
          operation: () => addReview(review.trim()),
          success: () => setReview(undefined),
          failure: () => setError('卡点未能保存。'),
          rejected: () => setError('保存失败，请重试。'),
        });
      }}>
        <label>卡点内容<textarea value={review} maxLength={240} required onChange={(event) => setReview(event.target.value)} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" className="primary" disabled={disabled || submitting || !review.trim()}>保存卡点</button>
      </form>
    </Dialog>}
  </aside>;
}
