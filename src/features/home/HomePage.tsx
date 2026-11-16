import { useEffect, useState } from 'react';
import type { PointerEvent } from 'react';
import { finishFocus, localDay } from '../../../shared/home.ts';
import type { Home } from '../../../shared/home.ts';
import type { InstalledPlugin, PluginLibrary } from '../../../shared/plugins.ts';
import type { Course } from '../../../shared/workspace.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { message } from '../../services/api.ts';
import { FocusCard } from './FocusCard.tsx';
import { HabitCard } from './HabitCard.tsx';
import { HomePluginCard } from '../plugins/HomePluginCard.tsx';
import './home.css';

const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function greeting(now: Date) {
  const hour = now.getHours();
  if (hour < 5 || hour >= 22) return '夜深了';
  if (hour < 12) return '早上好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function HomeForm({ home, close, submit }: {
  home: Home; close: () => void; submit: (next: Home) => Promise<boolean>;
}) {
  const [name, setName] = useState(home.name);
  const [habits, setHabits] = useState(home.habits);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <Dialog title="首页设置" onClose={() => { if (!busy) close(); }}>
    <form className="form" onSubmit={async (event) => {
      event.preventDefault();
      const titles = habits.map(({ title }) => title.trim());
      if (titles.some((title) => !title)) return setError('请填写每项习惯的名称。');
      const ids = new Set(habits.map(({ id }) => id));
      const checkIns = Object.fromEntries(Object.entries(home.checkIns)
        .map(([date, values]) => [date, values.filter((id) => ids.has(id))] as const)
        .filter(([, values]) => values.length > 0));
      setBusy(true);
      setError('');
      try {
        if (await submit({ ...home, name: name.trim(), habits: habits.map((habit, index) => ({ ...habit, title: titles[index] })), checkIns })) {
          close();
        } else setError('首页设置保存失败。');
      } catch (failure) {
        setError(message(failure));
      } finally {
        setBusy(false);
      }
    }}>
      <label>称呼（选填）<input value={name} maxLength={40} onChange={(event) => setName(event.target.value)} /></label>
      <fieldset className="resource-form">
        <legend>打卡习惯</legend>
        {habits.map((habit, index) => <div className="habit-form-row" key={habit.id}>
          <label>习惯 {index + 1}<input maxLength={25} required value={habit.title} onChange={(event) =>
            setHabits(habits.map((entry) => entry.id === habit.id ? { ...entry, title: event.target.value } : entry))} /></label>
          <button type="button" onClick={() => {
            if (Object.values(home.checkIns).some((entry) => entry.includes(habit.id))
              && !window.confirm('保存后会同时移除这项习惯的历史记录。继续移除？')) return;
            setHabits(habits.filter((entry) => entry.id !== habit.id));
          }}>移除</button>
        </div>)}
        <button type="button" disabled={habits.length >= 8} onClick={() => setHabits([...habits, { id: crypto.randomUUID(), title: '' }])}>添加习惯</button>
      </fieldset>
      {error && <p role="alert" className="error">{error}</p>}
      <button type="submit" className="primary" disabled={busy}>保存首页设置</button>
    </form>
  </Dialog>;
}

export function HomePage({ home, courses, current, disabled, select, save, plugins, savePlugin, managePlugins }: {
  home: Home; courses: Course[]; current?: Course; disabled: boolean;
  select: (id: string) => void; save: (data: Home) => Promise<boolean>;
  plugins: PluginLibrary; savePlugin: (plugin: InstalledPlugin) => Promise<boolean>; managePlugins: () => void;
}) {
  const [now, setNow] = useState(() => new Date());
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    const update = () => setNow(new Date());
    const interval = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  useEffect(() => {
    if (disabled) return;
    const complete = finishFocus(home, now.getTime());
    if (complete !== home) void save(complete);
  }, [home, disabled, now, save]);

  const upcoming = courses.flatMap((course) => course.tasks.filter((task) => task.status !== 'done').map((task) => ({ course, task })))
    .sort((a, b) => (a.task.dueAt || '9999-12-31').localeCompare(b.task.dueAt || '9999-12-31'));

  function spotlight(event: PointerEvent<HTMLElement>) {
    if (event.pointerType !== 'mouse' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    event.currentTarget.style.setProperty('--spot-x', event.clientX - bounds.left + 'px');
    event.currentTarget.style.setProperty('--spot-y', event.clientY - bounds.top + 'px');
  }

  return <div className="home-dashboard">
    <div className="home-tools">
      <button type="button" className="quiet-button" disabled={disabled} onClick={() => setEditing(true)}>首页设置</button>
      <button type="button" className="button-like" onClick={managePlugins}><span aria-hidden="true">+</span> 管理组件</button>
    </div>
    {!plugins.disabledBuiltins.includes('welcome') ? <section className="home-welcome" aria-labelledby="home-title"
      onPointerMove={spotlight} onPointerLeave={(event) => {
        event.currentTarget.style.removeProperty('--spot-x');
        event.currentTarget.style.removeProperty('--spot-y');
      }}>
      <div className="home-welcome-body">
        <div className="welcome-intro">
          <h1 id="home-title">{greeting(now)}{home.name ? '，' + home.name : ''}</h1>
          <p>{courses.length} 门课程</p>
          {current && <button type="button" className="welcome-continue" disabled={disabled} onClick={() => select(current.id)}>
            继续学习 <span className="welcome-course">{current.name}</span><span aria-hidden="true">→</span>
          </button>}
        </div>
        <time className="welcome-clock" dateTime={localDay(now) + 'T' + timeFormat.format(now)}>
          <strong>{timeFormat.format(now)}</strong><span>{dateFormat.format(now)}</span>
        </time>
      </div>
    </section> : current && <div className="row home-welcome-alternative">
      <button type="button" className="primary" onClick={() => select(current.id)}>继续学习 · {current.name}</button>
    </div>}
    {!plugins.disabledBuiltins.includes('tasks') && <section className="home-card home-tasks" aria-labelledby="home-tasks-title">
      <div className="home-card-header"><div><h2 id="home-tasks-title">学习待办</h2>{upcoming.length > 0 && <p className="muted">{upcoming.length} 项未完成</p>}</div></div>
      {upcoming.length ? <ul className="plain-list home-task-list">{upcoming.slice(0, 5).map(({ course, task }) =>
        <li key={task.id}><button type="button" className="quiet-button" disabled={disabled} onClick={() => select(course.id)}>
          <span>{task.title}</span><small>{course.name}{task.dueAt ? ' · ' + task.dueAt : ''}</small>
        </button></li>)}</ul> : <p className="muted home-task-empty">暂无待办。</p>}
    </section>}
    {!plugins.disabledBuiltins.includes('habits') && <HabitCard home={home} now={now} disabled={disabled} save={save} edit={() => setEditing(true)} />}
    {!plugins.disabledBuiltins.includes('focus') && <FocusCard home={home} now={now} disabled={disabled} save={save} />}
    {plugins.packages.filter((plugin) => plugin.enabled && plugin.showOnHome).map((plugin) =>
      <HomePluginCard key={plugin.manifest.id} plugin={plugin} disabled={disabled} save={savePlugin} />)}
    {editing && <HomeForm home={home} submit={save} close={() => setEditing(false)} />}
  </div>;
}
