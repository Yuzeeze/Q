import { useRef, useState } from 'react';
import { CalendarCheck, Flame, Settings2 } from 'lucide-react';
import type { CSSProperties } from 'react';
import { habitStreak, localDay, recordDay, shiftDay, streak } from '../../../shared/home.ts';
import type { Home } from '../../../shared/home.ts';
import { useSlidingPill } from '../../components/useSlidingPill.ts';
import { onCardSpotlightMove } from '../../services/useCardSpotlight.ts';
import { HabitBackfillDialog } from './HabitBackfillDialog.tsx';

type Update = (next: Home) => Promise<boolean>;

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

function Heatmap({ home, now, days, highlightLevel, open }: {
  home: Home; now: Date; days: number; highlightLevel: number | null; open: (date: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [tooltip, setTooltip] = useState<{ label: string; left: number; top: number; align: 'start' | 'center' | 'end' } | null>(null);
  const showTip = (target: HTMLElement, label: string) => {
    if (!wrapRef.current) return;
    const host = wrapRef.current.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    const center = box.left - host.left + box.width / 2;
    const align = center < 108 ? 'start' : center > host.width - 108 ? 'end' : 'center';
    const left = align === 'start' ? Math.max(0, box.left - host.left)
      : align === 'end' ? Math.min(host.width, box.right - host.left)
      : center;
    setTooltip({ label, left, top: box.top - host.top, align });
  };
  const today = localDay(now);
  const firstDay = shiftDay(now, -(days - 1));
  const offset = (firstDay.getDay() + 6) % 7;
  const weeks = Math.ceil((days + offset) / 7);
  const cells = Array.from({ length: weeks * 7 }, (_, index) => {
    if (index < offset || index >= days + offset) return null;
    const date = shiftDay(firstDay, index - offset);
    const key = localDay(date);
    return { date, key, count: home.checkIns[key]?.length ?? 0 };
  });
  const months = Array.from({ length: weeks }, (_, index) => {
    const week = cells.slice(index * 7, index * 7 + 7);
    const month = week.find((cell) => cell?.date.getDate() === 1) ?? (index === 0 && days <= 30 ? week.find(Boolean) : null);
    return month ? month.date.getMonth() + 1 + '月' : '';
  });
  return <div ref={wrapRef} className="habit-heatmap-wrap" onPointerLeave={() => setTooltip(null)}>
    <div className="habit-scroll" role="region" tabIndex={0} aria-label={'近 ' + days + ' 天的打卡记录'} onScroll={() => setTooltip(null)}>
      <div className={'habit-calendar' + (days > 100 ? ' habit-calendar-year' : '')}
        style={{ '--weeks': weeks } as CSSProperties}>
        <div className="habit-months" aria-hidden="true">{months.map((month, index) => <span key={index}>{month}</span>)}</div>
        <div className="habit-weekdays" aria-hidden="true">{['一', '', '三', '', '五', '', '日'].map((name, index) =>
          <span key={index}>{name}</span>)}</div>
        <div className="habit-grid" data-filtering={highlightLevel !== null ? 'true' : undefined}>
          {cells.map((cell, index) => {
            const level = cell?.count && home.habits.length ? Math.ceil((cell.count / home.habits.length) * 4) : 0;
            const note = cell ? home.checkInNotes?.[cell.key]?.trim() : undefined;
            const ariaLabel = cell ? cell.key + ' · ' + cell.count + ' 项打卡' : undefined;
            const tipLabel = cell
              ? `${cell.key} ${WEEKDAY_NAMES[cell.date.getDay()]} · ${cell.count}/${home.habits.length} 项${note ? ' · ' + note.slice(0, 18) + (note.length > 18 ? '…' : '') : ' · 点击补签'}`
              : undefined;
            if (!cell) return <span key={index} aria-hidden="true" className="habit-day habit-day-empty" />;
            return <button type="button" key={index} data-level={level} data-current={cell.key === today}
              data-has-note={note ? 'true' : undefined}
              data-date={cell.key} aria-label={ariaLabel} tabIndex={cell.key === today ? 0 : -1}
              onClick={() => open(cell.key)}
              onFocus={tipLabel ? (event) => showTip(event.currentTarget, tipLabel) : undefined}
              onBlur={() => setTooltip(null)}
              onKeyDown={(event) => {
                const offsets: Record<string, number> = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 };
                const step = offsets[event.key];
                if (!step) return;
                event.preventDefault();
                wrapRef.current?.querySelector<HTMLButtonElement>(`[data-date="${localDay(shiftDay(cell.date, step))}"]`)?.focus();
              }}
              data-match={highlightLevel !== null && cell && level === highlightLevel ? 'true' : undefined}
              className="habit-day"
              onPointerEnter={tipLabel ? (event) => {
                if (event.pointerType !== 'mouse') return;
                showTip(event.currentTarget, tipLabel);
              } : undefined} />;
          })}
        </div>
      </div>
    </div>
    {tooltip && <span className="habit-tooltip" data-align={tooltip.align} aria-hidden="true"
      style={{ left: tooltip.left + 'px', top: tooltip.top + 'px' }}>{tooltip.label}</span>}
  </div>;
}

export function HabitCard({ home, now, disabled, save, edit }: {
  home: Home; now: Date; disabled: boolean; save: Update; edit: () => void;
}) {
  const [days, setDays] = useState(365);
  const [highlightLevel, setHighlightLevel] = useState<number | null>(null);
  const [backfill, setBackfill] = useState<string>();
  const pill = useSlidingPill<HTMLDivElement>("[aria-pressed='true']", days);
  const today = localDay(now);
  const selected = home.checkIns[today] ?? [];
  const allDone = home.habits.length > 0 && selected.length === home.habits.length;
  const total = Object.entries(home.checkIns).filter(([day, items]) => day >= localDay(shiftDay(now, 1 - days)) && day <= today && items.length > 0).length;
  return <section className="home-card habit-card" aria-labelledby="habit-title" onPointerMove={onCardSpotlightMove}>
    <header className="home-card-header">
      <div className="home-card-heading">
        <span className="home-card-icon"><CalendarCheck aria-hidden="true" /></span>
        <h2 id="habit-title">习惯打卡</h2>
      </div>
      <div className="row">
        <div className="segmented" aria-label="打卡记录范围" ref={pill.containerRef} data-pill={pill.ready ? 'ready' : undefined}>
          {pill.ready && <span className="sliding-pill" aria-hidden="true" data-animated={pill.animated || undefined} style={pill.pillStyle} />}
          <button type="button" aria-pressed={days === 7} onClick={() => setDays(7)}>近 7 天</button>
          <button type="button" aria-pressed={days === 30} onClick={() => setDays(30)}>近 30 天</button>
          <button type="button" aria-pressed={days === 365} onClick={() => setDays(365)}>近一年</button>
        </div>
        <button type="button" className="quiet-button home-icon-button" aria-label="编辑习惯" title="编辑习惯" disabled={disabled} onClick={edit}>
          <Settings2 className="tool-icon" aria-hidden="true" />
        </button>
      </div>
    </header>
    <div className="habit-actions">
      <span className="habit-streak" data-complete={allDone ? 'true' : undefined}><Flame className="tool-icon" aria-hidden="true" />连续 {streak(home, now)} 天</span>
      <span className="muted">今日</span>
      {home.habits.map(({ id, title, weeklyTarget }) => {
        const checked = selected.includes(id);
        const weekly = weeklyTarget ? habitStreak(home, id, now) : undefined;
        return <button type="button" disabled={disabled} aria-pressed={checked} key={id} onClick={() => {
          const next = checked ? selected.filter((entry) => entry !== id) : [...selected, id];
          void save({ ...home, checkIns: recordDay(home.checkIns, today, next) });
        }}><span className="habit-check-icon" aria-hidden="true">{checked ? '✓' : '○'}</span><span>{title}</span>
          {weekly && <small className="habit-weekly" title={`连续 ${weekly.weeks} 周达标`}>{weekly.progress}/{weekly.target}</small>}</button>;
      })}
      {allDone && <span className="habit-complete-badge" aria-hidden="true">今日全勤</span>}
      {home.habits.length === 0 && <span className="muted">在首页设置中添加习惯。</span>}
    </div>
    <Heatmap key={days} home={home} now={now} days={days} highlightLevel={highlightLevel}
      open={(date) => { if (!disabled && date <= today) setBackfill(date); }} />
    {backfill && <HabitBackfillDialog home={home} date={backfill} close={() => setBackfill(undefined)}
      save={(items, note) => {
        if (disabled || backfill > localDay(new Date())) return Promise.resolve(false);
        const { [backfill]: _previous, ...checkIns } = home.checkIns;
        const { [backfill]: _previousNote, ...notes } = home.checkInNotes ?? {};
        return save({ ...home,
          checkIns: items.length ? recordDay(checkIns, backfill, items.filter((id) => home.habits.some((habit) => habit.id === id))) : checkIns,
          checkInNotes: note ? recordDay(notes, backfill, note) : notes,
        });
      }} />}
    <div className="habit-footer"><span>记录了 {total} 天</span>
      <span className="habit-legend" aria-label="打卡强度从少到多" onPointerLeave={() => setHighlightLevel(null)}>少 {Array.from({ length: 5 }, (_, value) =>
        <i key={value} className="habit-day" data-level={value}
          data-active={highlightLevel === value ? 'true' : undefined}
          title={value === 0 ? '高亮未打卡日期' : `高亮强度 ${value} 的日期`}
          onPointerEnter={(event) => { if (event.pointerType === 'mouse') setHighlightLevel(value); }}
          aria-hidden="true" />)} 多</span>
    </div>
  </section>;
}
