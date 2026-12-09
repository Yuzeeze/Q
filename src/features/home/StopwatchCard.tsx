import { Timer } from 'lucide-react';
import { stopwatchElapsed } from '../../../shared/home.ts';
import { HomeWidgetFrame, type HomeWidgetContext } from './HomeWidgetFrame.tsx';

export function StopwatchCard({ context }: { context: HomeWidgetContext }) {
  const { getConfig, now, disabled, save } = context;
  const stopwatch = getConfig('stopwatch') ?? { startedAt: null, elapsedMs: 0 };
  const { startedAt, elapsedMs } = stopwatch;
  const running = startedAt !== null;
  const seconds = Math.floor(stopwatchElapsed(stopwatch, now.getTime()) / 1000);
  const display = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, '0')).join(':');

  return <HomeWidgetFrame title="计时器" icon={Timer} disabled={disabled}>
    <div className="stopwatch-time-row">
      <div className="stopwatch-time" role="timer" aria-label="累计用时">{display}</div>
      {running && <span className="stopwatch-live-dot" aria-hidden="true" />}
    </div>
    <div className="row">
      <button type="button" className="primary" disabled={disabled} onClick={() => {
        const time = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(Date.now())));
        void save('stopwatch', running ? { startedAt: null, elapsedMs: stopwatchElapsed(stopwatch, time) } : { startedAt: time, elapsedMs: stopwatchElapsed({ startedAt: null, elapsedMs }, time) });
      }}>{running ? '暂停' : elapsedMs > 0 ? '继续' : '开始'}</button>
      <button type="button" disabled={disabled || (!running && elapsedMs === 0)}
        onClick={() => void save('stopwatch', { startedAt: null, elapsedMs: 0 })}>重置</button>
    </div>
  </HomeWidgetFrame>;
}
