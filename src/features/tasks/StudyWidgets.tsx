import { useLayoutEffect, useRef, useState } from 'react';
import { Archive, ArchiveRestore, Check, Plus, Undo2 } from 'lucide-react';
import { courseResources } from '../../../shared/workspace.ts';
import type { Course, StudyState, Task } from '../../../shared/workspace.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { message } from '../../services/api.ts';
import { ResourceAction } from '../../services/actionRouter.tsx';
import type { ActionContext } from '../../services/actionRouter.tsx';

const statuses = { todo: '待办', doing: '进行中', done: '完成' } as const;
const blankTask = (): Task => ({ id: crypto.randomUUID(), title: '', notes: '', dueAt: '', status: 'todo', resourceId: null });

export function TasksWidget({ course, context }: { course: Course; context: ActionContext }) {
  const [draft, setDraft] = useState<Task>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [completion, setCompletion] = useState<{ id: string; previousStatus: 'todo' | 'doing' }>();
  const archiveButton = useRef<HTMLButtonElement>(null);
  const archiveContent = useRef<HTMLDivElement>(null);
  const resources = courseResources(course);
  const activeTasks = course.tasks.filter(({ status }) => status !== 'done');
  const archivedTasks = course.tasks.filter(({ status }) => status === 'done');
  const completedTask = archivedTasks.find(({ id }) => id === completion?.id);
  const blocked = context.disabled || busy;

  useLayoutEffect(() => {
    if (completion && document.activeElement === document.body) archiveButton.current?.focus();
  }, [completion]);

  async function store(tasks: Task[]) {
    setError('');
    setBusy(true);
    try {
      if (await context.saveCourse({ ...course, tasks })) {
        setDraft(undefined);
        setCompletion(undefined);
        return true;
      }
      setError('任务未能保存。当前内容已保留，请处理保存冲突后重试。');
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
    return false;
  }

  async function update(task: Task) {
    const previous = course.tasks.find(({ id }) => id === task.id);
    const previousStatus = previous?.status ?? 'todo';
    const tasks = previous ? course.tasks.map((entry) => entry.id === task.id ? task : entry) : [...course.tasks, task];
    if (await store(tasks) && task.status === 'done' && previousStatus !== 'done') {
      setCompletion({ id: task.id, previousStatus });
    }
  }

  function taskList(tasks: Task[]) {
    return <ul className="plain-list course-tasks">{tasks.map((task) => {
      const resource = resources.find((item) => item.id === task.resourceId);
      return <li className="task" key={task.id}>
        <div className="row task-row">
          <div className="task-summary">
            <strong>{task.title}</strong>
            {task.dueAt && <small className="muted">截止日期 {task.dueAt}</small>}
          </div>
          {task.status === 'done' ? (
            <button type="button" className="task-action task-restore" disabled={blocked}
              aria-label={'恢复任务：' + task.title} onClick={() => {
                archiveContent.current?.focus({ preventScroll: true });
                void update({ ...task, status: 'todo' });
              }}><ArchiveRestore className="tool-icon" aria-hidden="true" />恢复待办</button>
          ) : (
            <select className="task-status" aria-label={task.title + '状态'} disabled={blocked} value={task.status} onChange={(event) => {
              const status = event.target.value as Task['status'];
              if (status === 'done') archiveButton.current?.focus({ preventScroll: true });
              void update({ ...task, status });
            }}>
              {Object.entries(statuses).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select>
          )}
          <button type="button" className="quiet-button" disabled={blocked} onClick={() => { setError(''); setDraft(task); }}>编辑任务</button>
        </div>
        {task.notes && <p className="preserve-lines">{task.notes}</p>}
        {resource && <ResourceAction item={resource} context={context} />}
      </li>;
    })}</ul>;
  }

  return <>
    <div className="task-toolbar">
      <div className="row task-toolbar-actions">
        <button type="button" className="task-action" disabled={blocked || course.tasks.length >= 300} onClick={() => { setError(''); setDraft(blankTask()); }}>
          <Plus className="tool-icon" aria-hidden="true" />新建任务
        </button>
        <button ref={archiveButton} type="button" className="quiet-button task-action task-archive-trigger" aria-haspopup="dialog"
          onClick={() => setShowArchive(true)}>
          <Archive className="tool-icon" aria-hidden="true" />归档 <span className="task-archive-count">{archivedTasks.length}</span>
        </button>
      </div>
      <div className="row task-feedback">
        <span role="status">{completedTask && <><Check className="tool-icon" aria-hidden="true" />已归档「{completedTask.title}」</>}</span>
        {completedTask && completion && <button type="button" className="quiet-button task-action" disabled={blocked} onClick={() => {
          archiveButton.current?.focus({ preventScroll: true });
          void update({ ...completedTask, status: completion.previousStatus });
        }}><Undo2 className="tool-icon" aria-hidden="true" />撤销归档</button>}
      </div>
    </div>
    {activeTasks.length ? taskList(activeTasks) : <p className="muted">{archivedTasks.length ? '暂无未完成任务。' : '暂无任务。'}</p>}
    {!showArchive && !draft && error && <p role="alert" className="error">{error}</p>}
    {showArchive && <Dialog title="已归档任务" className="task-archive-dialog" onClose={() => setShowArchive(false)}>
      <div ref={archiveContent} tabIndex={-1}>
        {archivedTasks.length ? taskList(archivedTasks) : <p className="muted">完成的任务会出现在这里。</p>}
      </div>
      {!draft && error && <p role="alert" className="error">{error}</p>}
    </Dialog>}
    {draft && <Dialog title={course.tasks.some((item) => item.id === draft.id) ? '编辑任务' : '新建任务'}
      onClose={() => { if (!busy) setDraft(undefined); }}>
      <form className="form" onSubmit={(event) => {
        event.preventDefault();
        if (draft.title.trim()) void update({ ...draft, title: draft.title.trim() });
      }}>
        <label>任务标题<input required maxLength={120} value={draft.title}
          onChange={(event) => setDraft({ ...draft, title: event.target.value })} /></label>
        <label>任务备注<textarea maxLength={4000} value={draft.notes}
          onChange={(event) => setDraft({ ...draft, notes: event.target.value })} /></label>
        <label>截止日期<input type="date" value={draft.dueAt}
          onChange={(event) => setDraft({ ...draft, dueAt: event.target.value })} /></label>
        <label>任务状态<select value={draft.status} onChange={(event) => setDraft({ ...draft, status: event.target.value as Task['status'] })}>
          {Object.entries(statuses).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select></label>
        <label>关联资源<select value={draft.resourceId ?? ''} onChange={(event) => setDraft({ ...draft, resourceId: event.target.value || null })}>
          <option value="">无</option>
          {resources.map((resource) => <option value={resource.id} key={resource.id}>{resource.title}</option>)}
        </select></label>
        {error && <p role="alert" className="error">{error}</p>}
        <div className="row">
          <button type="submit" disabled={busy || !draft.title.trim()}>保存任务</button>
          {course.tasks.some((item) => item.id === draft.id) && <button type="button" disabled={busy} onClick={() => {
            if (window.confirm('删除任务「' + draft.title + '」？')) void store(course.tasks.filter((item) => item.id !== draft.id));
          }}>删除任务</button>}
        </div>
      </form>
    </Dialog>}
  </>;
}

export function StudyWidget({ course, context }: { course: Course; context: ActionContext }) {
  const [draft, setDraft] = useState<StudyState>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { currentTopic, nextAction, review } = course.study;
  return <>
    <div className="study-summary preserve-lines">
      {currentTopic && <p><strong>当前章节</strong> {currentTopic}</p>}
      {nextAction && <p><strong>下一步</strong> {nextAction}</p>}
      {review && <p><strong>待巩固</strong> {review}</p>}
      {!currentTopic && !nextAction && !review && <p className="muted">暂无学习进度。</p>}
    </div>
    <button type="button" disabled={context.disabled} onClick={() => { setError(''); setDraft(course.study); }}>填写进度</button>
    {draft && <Dialog title="手动学习进度" onClose={() => { if (!busy) setDraft(undefined); }}>
      <form className="form" onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        setError('');
        try {
          if (await context.saveCourse({ ...course, study: draft })) setDraft(undefined);
          else setError('学习进度未能保存。当前内容已保留，请处理保存冲突后重试。');
        } catch (failure) {
          setError(message(failure));
        } finally {
          setBusy(false);
        }
      }}>
        <label>当前章节<input maxLength={500} value={draft.currentTopic} onChange={(event) => setDraft({ ...draft, currentTopic: event.target.value })} /></label>
        <label>下一步<textarea maxLength={1000} value={draft.nextAction} onChange={(event) => setDraft({ ...draft, nextAction: event.target.value })} /></label>
        <label>待巩固<textarea maxLength={4000} value={draft.review} onChange={(event) => setDraft({ ...draft, review: event.target.value })} /></label>
        {error && <p role="alert" className="error">{error}</p>}
        <button type="submit" disabled={busy}>保存进度</button>
      </form>
    </Dialog>}
  </>;
}
