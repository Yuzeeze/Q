import { localDay } from './home.ts';
import type { QuickCaptureIntent } from './quickCapture.ts';
import { replaceCourse } from './workspace.ts';
import type { Task, Workspace } from './workspace.ts';

type Undo = (latest: Workspace) => Workspace;
type CaptureResult = { workspace: Workspace; undo: Undo; label: string };

export function applyQuickCapture(workspace: Workspace, intent: QuickCaptureIntent, now: Date, id: string): CaptureResult {
  if (!intent.ready) throw new Error(intent.error || '请补全快速录入指令。');
  if (intent.kind === 'task' || intent.kind === 'note') {
    const courseId = intent.course?.id;
    const course = workspace.courses.find((entry) => entry.id === courseId && !entry.archived);
    if (!course) throw new Error('课程已归档或不存在。');
    if (intent.kind === 'task') {
      if (course.tasks.length >= 300) throw new Error('该课程的任务已达到上限。');
      const task: Task = { id, title: intent.title, dueAt: intent.dueAt, notes: '', status: 'todo', resourceId: null };
      return {
        workspace: replaceCourse(workspace, { ...course, tasks: [...course.tasks, task] }),
        label: '已添加任务',
        undo(latest) {
          const current = latest.courses.find((entry) => entry.id === course.id && !entry.archived);
          const written = current?.tasks.find((entry) => entry.id === id);
          if (!current || !written || written.title !== task.title || written.dueAt !== task.dueAt
            || written.notes !== task.notes || written.resourceId !== task.resourceId || written.status !== task.status) return latest;
          return replaceCourse(latest, { ...current, tasks: current.tasks.filter((entry) => entry.id !== id) });
        },
      };
    }
    const before = course.study.review;
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const review = (before ? before + '\n' : '') + `- ${time} ${intent.text.replace(/\r?\n/gu, '\n  ')}`;
    if (review.length > 4000) throw new Error('课程复盘已达到长度上限，请先整理已有记录。');
    return {
      workspace: replaceCourse(workspace, { ...course, study: { ...course.study, review } }),
      label: '已写入课程复盘',
      undo(latest) {
        const current = latest.courses.find((entry) => entry.id === course.id && !entry.archived);
        return current?.study.review === review ? replaceCourse(latest, { ...current, study: { ...current.study, review: before } }) : latest;
      },
    };
  }
  if (intent.kind === 'focus') {
    const before = workspace.home.timer;
    if (before.deadline !== null && before.deadline > now.getTime()) throw new Error('番茄钟正在运行，请先暂停或完成当前计时。');
    if (before.deadline !== null) throw new Error('正在结算当前番茄钟，请稍后重试。');
    const durationSeconds = intent.minutes * 60;
    const timer = {
      mode: 'focus' as const, sessionId: id, seconds: durationSeconds, durationSeconds, round: 1,
      label: intent.label, deadline: now.getTime() + durationSeconds * 1000,
    };
    return { workspace: { ...workspace, home: { ...workspace.home, timer } }, label: '已启动专注',
      undo(latest) {
        return latest.home.timer.sessionId === id && latest.home.timer.deadline === timer.deadline
          && latest.home.lastSettledSessionId !== id && timer.deadline > Date.now()
          ? { ...latest, home: { ...latest.home, timer: before } } : latest;
      },
    };
  }
  const items = workspace.home.reviewItems ?? [];
  if (items.length >= 300) throw new Error('复习与错题记录已达到上限。');
  const item = { id, kind: intent.kind, title: intent.kind === 'review' ? intent.topic : intent.text, date: localDay(now) };
  return {
    workspace: { ...workspace, home: { ...workspace.home, reviewItems: [...items, item] } },
    label: intent.kind === 'review' ? '已添加复习' : '已添加错题',
    undo(latest) {
      const entries = latest.home.reviewItems ?? [];
      if (!entries.some((entry) => entry.id === id && JSON.stringify(entry) === JSON.stringify(item))) return latest;
      return { ...latest, home: { ...latest.home, reviewItems: entries.filter((entry) => entry.id !== id) } };
    },
  };
}
