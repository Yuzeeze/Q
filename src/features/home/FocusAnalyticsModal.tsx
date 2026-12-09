import type { Home } from '../../../shared/home.ts';
import type { Course } from '../../../shared/workspace.ts';
import { Dialog } from '../../components/Dialog.tsx';

export function FocusAnalyticsModal({ home, courses, close }: { home: Home; courses: Course[]; close: () => void }) {
  const daily = Object.entries(home.focusMinutesByDay ?? {}).sort(([a], [b]) => b.localeCompare(a)).slice(0, 14);
  const names = new Map(courses.map(({ id, name }) => [id, name]));
  return <Dialog title="专注统计" onClose={close}>
    {daily.length === 0 ? <p className="muted">暂无专注分钟记录。</p> : <div className="form">
      {daily.map(([date, courses]) => <section key={date}>
        <h3>{date} · {Object.values(courses).reduce((sum, minutes) => sum + minutes, 0)} 分钟</h3>
        <ul>{Object.entries(courses).map(([id, minutes]) =>
          <li key={id}>{names.get(id) ?? (id === 'unassigned' ? '未关联课程' : id)} · {minutes} 分钟</li>)}</ul>
      </section>)}
    </div>}
  </Dialog>;
}
