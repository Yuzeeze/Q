import { useEffect, useState } from 'react';
import { Settings2, Timer } from 'lucide-react';
import { focusDeadlineLimit, focusRemaining, localDay, resolveFocusDurations, shiftDay } from '../../../shared/home.ts';
import type { FocusMode, FocusSettings, FocusTimer, Home } from '../../../shared/home.ts';
import type { Course } from '../../../shared/workspace.ts';
import { FocusAnalyticsModal } from './FocusAnalyticsModal.tsx';
import { Dialog } from '../../components/Dialog.tsx';
import { requestNotificationPermission } from '../../services/notifications.ts';
import { useSlidingPill } from '../../components/useSlidingPill.ts';
import { onCardSpotlightMove } from '../../services/useCardSpotlight.ts';

const modes = { focus: '专注', short: '短休息', long: '长休息' } as const;
const RING_RADIUS = 54;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const DIAL_TICKS = Array.from({ length: 12 }, (_, index) => {
  const angle = (index / 12) * Math.PI * 2;
  const r = 47.5;
  return { cx: 60 + Math.cos(angle) * r, cy: 60 + Math.sin(angle) * r, major: index % 3 === 0 };
});
const minuteFields = [
  { key: 'focusMinutes', label: '专注分钟', limit: 180, initial: 25 },
  { key: 'shortBreakMinutes', label: '短休分钟', limit: 60, initial: 5 },
  { key: 'longBreakMinutes', label: '长休分钟', limit: 60, initial: 15 },
  { key: 'roundsBeforeLongBreak', label: '长休前轮数', limit: 12, initial: 4 },
] as const;

export function FocusCard({ home, courses, now, disabled, save }: {
  home: Home; courses: Course[]; now: Date; disabled: boolean; save: (next: Home) => Promise<boolean>;
}) {
  const { timer } = home;
  const [label, setLabel] = useState(timer.label);
  const [settings, setSettings] = useState<FocusSettings>();
  const [settingsError, setSettingsError] = useState('');
  const [analytics, setAnalytics] = useState(false);
  const [binding, setBinding] = useState({ courseId: timer.courseId ?? '', taskId: timer.taskId ?? '' });
  useEffect(() => { setLabel(timer.label); }, [timer.label]);
  useEffect(() => { setBinding({ courseId: timer.courseId ?? '', taskId: timer.taskId ?? '' }); }, [timer.courseId, timer.taskId]);
  const pill = useSlidingPill<HTMLDivElement>("[aria-pressed='true']", timer.mode);
  const running = timer.deadline !== null;
  const seconds = focusRemaining(timer, now.getTime());
  const durations = resolveFocusDurations(home.focusSettings);
  const duration = timer.durationSeconds ?? Math.max(durations[timer.mode], timer.seconds);
  const progress = duration > 0 ? Math.max(0, Math.min(1, seconds / duration)) : 0;
  const display = [Math.floor(seconds / 60), seconds % 60].map((part) => String(part).padStart(2, '0')).join(':');
  const today = home.focusHistory[localDay(now)] ?? 0;
  const weekStart = localDay(shiftDay(now, -((now.getDay() + 6) % 7)));
  const weekly = Object.entries(home.focusHistory).reduce(
    (total, [date, count]) => date >= weekStart && date <= localDay(now) ? total + count : total, 0);
  const change = (next: FocusTimer) => { void save({ ...home, timer: {
    ...next, label: label.trim(), courseId: binding.courseId || null, taskId: binding.taskId || null,
  } }); };
  const bindingCourse = courses.find(({ id }) => id === binding.courseId);

  function changeMode(mode: FocusMode) {
    change({ ...timer, mode, deadline: null, seconds: durations[mode], durationSeconds: durations[mode], sessionId: undefined });
  }

  return <section className="home-card focus-card" data-mode={timer.mode} aria-labelledby="focus-title" onPointerMove={onCardSpotlightMove}>
    <header className="home-card-header">
      <div className="home-card-heading">
        <span className="home-card-icon"><Timer aria-hidden="true" /></span>
        <h2 id="focus-title">番茄钟</h2>
      </div>
      <div className="row">
        <div className="segmented" aria-label="计时模式" ref={pill.containerRef} data-pill={pill.ready ? 'ready' : undefined}>
          {pill.ready && <span className="sliding-pill" aria-hidden="true" data-animated={pill.animated || undefined} style={pill.pillStyle} />}
          {Object.entries(modes).map(([mode, label]) => <button type="button" disabled={disabled || running}
            key={mode} aria-pressed={timer.mode === mode} onClick={() => {
              if (mode !== timer.mode) changeMode(mode as FocusMode);
            }}>{label}</button>)}
        </div>
        <button type="button" className="quiet-button home-icon-button" aria-label="配置番茄钟" title="配置番茄钟" disabled={disabled}
          onClick={() => { setSettingsError(''); setSettings(home.focusSettings ?? {}); }}>
          <Settings2 className="tool-icon" aria-hidden="true" />
        </button>
      </div>
    </header>
    <div className="focus-controls">
      <div className="focus-ring" data-running={running || undefined}>
        <svg className="focus-ring-svg" viewBox="0 0 120 120" aria-hidden="true">
          <circle className="focus-ring-track" cx="60" cy="60" r={RING_RADIUS} />
          {DIAL_TICKS.map((tick, index) => <circle key={index} className={tick.major ? 'focus-ring-tick major' : 'focus-ring-tick'}
            cx={tick.cx} cy={tick.cy} r={tick.major ? 1.45 : 0.9} />)}
          <circle className="focus-ring-progress" cx="60" cy="60" r={RING_RADIUS}
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={RING_CIRCUMFERENCE * (1 - progress)} />
        </svg>
        <div><span key={timer.mode} className="section-enter" role="timer" aria-label="剩余时间">{display}</span><span className="muted">{modes[timer.mode]}</span></div>
      </div>
      <div className="focus-buttons">
        <label>这段时间要做什么？<input maxLength={120} value={label} placeholder="例如 复习线性变换"
          onChange={(event) => setLabel(event.target.value)} /></label>
        <div className="row">
          <select aria-label="关联课程" value={bindingCourse?.id ?? ''} disabled={disabled || running}
            onChange={(event) => setBinding({ courseId: event.target.value, taskId: '' })}>
            <option value="">关联课程</option>
            {courses.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
          {bindingCourse && <select aria-label="关联任务" value={binding.taskId} disabled={disabled || running}
            onChange={(event) => setBinding({ ...binding, taskId: event.target.value })}>
            <option value="">关联任务</option>
            {bindingCourse.tasks.filter(({ status }) => status !== 'done').map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
          </select>}
        </div>
        <div className="row">
          <button type="button" disabled={disabled || (running && seconds === 0)} className="primary" onClick={() => {
            const current = Date.now();
            const remaining = focusRemaining(timer, current);
            if (running && remaining === 0) return;
            const nextSeconds = remaining || duration;
            change(running ? { ...timer, deadline: null, seconds: remaining } :
              { ...timer, deadline: Math.min(focusDeadlineLimit, Math.max(1, Math.trunc(current + nextSeconds * 1000))),
                durationSeconds: duration, seconds: nextSeconds, sessionId: remaining < duration && remaining > 0 && timer.sessionId
                  ? timer.sessionId : `fs_${crypto.randomUUID()}` });
          }}>{running ? '暂停' : seconds > 0 && seconds < duration ? '继续' : '开始'}</button>
          <button type="button" disabled={disabled} onClick={() => changeMode(timer.mode)}>重置</button>
          <button type="button" className="quiet-button home-card-meta" aria-label="查看专注统计" onClick={() => setAnalytics(true)}>今日 {today} · 本周 {weekly}</button>
        </div>
      </div>
    </div>
    {analytics && <FocusAnalyticsModal home={home} courses={courses} close={() => setAnalytics(false)} />}
    {settings && <Dialog title="配置番茄钟" onClose={() => setSettings(undefined)}>
      <form className="form" onSubmit={async (event) => {
        event.preventDefault();
        const nextDuration = resolveFocusDurations(settings)[timer.mode];
        const idle = timer.deadline === null && (timer.seconds === 0 || timer.seconds === duration);
        const next = idle ? { ...timer, seconds: nextDuration, durationSeconds: nextDuration }
          : { ...timer, durationSeconds: duration };
        if (await save({ ...home, focusSettings: settings, timer: next })) setSettings(undefined);
        else setSettingsError('番茄钟设置未能保存。');
      }}>
        <div className="appearance-fields">
          {minuteFields.map(({ key, label, limit, initial }) => <label key={key}>{label}
            <input type="number" required min={1} max={limit} defaultValue={settings[key] ?? initial}
              onChange={(event) => setSettings({ ...settings, [key]: event.target.valueAsNumber })} />
          </label>)}
        </div>
        <label className="check"><input type="checkbox" checked={settings.autoStartBreak ?? false}
          onChange={(event) => setSettings({ ...settings, autoStartBreak: event.target.checked })} />自动开始休息</label>
        <label className="check"><input type="checkbox" checked={settings.autoStartFocus ?? false}
          onChange={(event) => setSettings({ ...settings, autoStartFocus: event.target.checked })} />自动开始下一轮专注</label>
        {settingsError && <p role="alert" className="error">{settingsError}</p>}
        <div className="row focus-settings-actions">
          <button type="button" className="quiet-button" onClick={async () => {
            const permission = await requestNotificationPermission();
            setSettingsError(permission === 'granted' ? '' : '浏览器未开启通知权限。');
          }}>开启桌面通知</button>
          <button type="submit" className="primary" disabled={disabled}>保存番茄钟设置</button>
        </div>
      </form>
    </Dialog>}
  </section>;
}
