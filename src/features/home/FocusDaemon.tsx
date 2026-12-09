import { useEffect, useRef, useState } from 'react';
import { finishFocus, focusRemaining } from '../../../shared/home.ts';
import type { FocusTimer, Home } from '../../../shared/home.ts';
import { playFocusChime } from '../../services/ambientAudio.ts';
import { notifyFocusComplete, syncDocumentTitle } from '../../services/notifications.ts';

type Settlement = { timer: FocusTimer; nextId: string };

export function FocusDaemon({ timer, disabled, compact, settle, onComplete }: {
  timer: FocusTimer;
  disabled: boolean;
  compact: boolean;
  settle: (update: (home: Home) => Home) => Promise<boolean>;
  onComplete: (timer: FocusTimer) => void;
}) {
  const [now, setNow] = useState(Date.now);
  const pending = useRef<Settlement>(undefined);
  const inFlight = useRef(false);
  const attempts = useRef<Settlement>(undefined);
  const remaining = focusRemaining(timer, now);
  const display = [Math.floor(remaining / 60), remaining % 60].map((value) => String(value).padStart(2, '0')).join(':');

  useEffect(() => {
    if (timer.deadline === null) return;
    const tick = () => setNow(Date.now());
    tick();
    const interval = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [timer.deadline]);

  useEffect(() => {
    syncDocumentTitle(timer.deadline === null ? null : { display, mode: timer.mode, label: timer.label });
  }, [display, timer.deadline, timer.label, timer.mode]);
  useEffect(() => () => syncDocumentTitle(), []);

  useEffect(() => {
    if (inFlight.current) return;
    const previous = pending.current;
    if (previous && previous.timer.deadline !== timer.deadline) pending.current = undefined;
    if (disabled || timer.deadline === null || timer.deadline > now) return;
    const job = pending.current ?? { timer, nextId: `fs_${crypto.randomUUID()}` };
    if (attempts.current === job) return;
    pending.current = job;
    attempts.current = job;
    inFlight.current = true;
    let changed = false;
    void settle((latest) => {
      if (latest.timer.deadline !== job.timer.deadline || latest.timer.sessionId !== job.timer.sessionId) return latest;
      const next = finishFocus(latest, now, job.nextId);
      changed = next !== latest;
      return next;
    }).then((saved) => {
      if (!saved) return;
      pending.current = undefined;
      if (changed) {
        playFocusChime();
        void notifyFocusComplete('计时结束', job.timer.label);
        onComplete(job.timer);
      }
    }).finally(() => { inFlight.current = false; });
  }, [disabled, now, onComplete, settle, timer]);

  const paused = timer.deadline === null && timer.sessionId && timer.seconds > 0;
  return compact && (timer.deadline !== null || paused)
    ? <span className="home-focus-mini" aria-label="番茄钟剩余时间">{display}</span> : null;
}
