import { focusRemaining, localDay, shiftDay, streak } from '../../../shared/home.ts';
import type { PluginContextSlice, PluginPermission } from '../../../shared/plugins.ts';
import type { Workspace } from '../../../shared/workspace.ts';
import { getWelcomeSky } from '../home/welcomeSky.ts';
import type { SkyTimeOptions } from '../home/welcomeSky.ts';

/**
 * Principle of least privilege: only injects read-only workspace slices explicitly
 * declared in `manifest.permissions`. Plugins without permissions get `{}`.
 */
export function buildPluginContext(
  workspace: Workspace,
  permissions: readonly PluginPermission[] | undefined,
  options?: { now?: Date; currentCourseId?: string; weatherSummary?: string; skyOptions?: SkyTimeOptions },
): PluginContextSlice {
  if (!permissions || permissions.length === 0) return {};
  const granted = new Set(permissions);
  const disabled = new Set(workspace.plugins.disabledBuiltins);
  const now = options?.now ?? new Date();
  const today = localDay(now);
  const slice: PluginContextSlice = {};
  const activeCourses = workspace.courses.filter((course) => !course.archived);

  if (granted.has('read:courses')) {
    slice.courses = activeCourses.map((course) => {
      let pendingTasks = 0;
      let doneTasks = 0;
      for (const task of course.tasks) {
        if (task.status === 'done') doneTasks++;
        else pendingTasks++;
      }
      return {
        id: course.id,
        name: course.name,
        path: [...course.navigationPath],
        pendingTasks,
        doneTasks,
        isCurrent: course.id === options?.currentCourseId,
      };
    });
  }

  if (granted.has('read:tasks') && !disabled.has('tasks')) {
    const tasks: NonNullable<PluginContextSlice['tasks']> = [];
    for (const course of activeCourses) {
      for (const task of course.tasks) {
        tasks.push({
          id: task.id,
          title: task.title,
          status: task.status,
          dueAt: task.dueAt,
          courseId: course.id,
          courseName: course.name,
        });
      }
    }
    slice.tasks = tasks.slice(0, 120);
  }

  if (granted.has('read:habits') && !disabled.has('habits')) {
    const { home } = workspace;
    const todaySet = new Set(home.checkIns[today] ?? []);
    const last7Days = Array.from({ length: 7 }, (_, index) => {
      const dayKey = localDay(shiftDay(now, index - 6));
      return home.checkIns[dayKey]?.length ?? 0;
    });
    slice.habits = {
      total: home.habits.length,
      todayDone: home.habits.filter((habit) => todaySet.has(habit.id)).length,
      streak: streak(home, now),
      items: home.habits.map((habit) => ({
        id: habit.id,
        title: habit.title,
        doneToday: todaySet.has(habit.id),
      })),
      last7Days,
    };
  }

  if (granted.has('read:focus') && !disabled.has('focus')) {
    const { timer, focusHistory } = workspace.home;
    const weekStart = localDay(shiftDay(now, -((now.getDay() + 6) % 7)));
    const weeklySessions = Object.entries(focusHistory).reduce(
      (sum, [day, count]) => (day >= weekStart && day <= today ? sum + count : sum),
      0,
    );
    const last7Days = Array.from({ length: 7 }, (_, index) => {
      const dayKey = localDay(shiftDay(now, index - 6));
      return focusHistory[dayKey] ?? 0;
    });
    slice.focus = {
      mode: timer.mode,
      running: timer.deadline !== null,
      remainingSeconds: focusRemaining(timer, now.getTime()),
      todaySessions: focusHistory[today] ?? 0,
      weeklySessions,
      last7Days,
    };
  }

  if (granted.has('read:sky') && !disabled.has('sky')) {
    const sky = getWelcomeSky(now, options?.skyOptions);
    slice.sky = {
      phase: sky.phase,
      label: sky.label,
      poem: sky.poem,
      dayProgress: Math.round(sky.dayProgress * 100) / 100,
      ...(options?.weatherSummary ? { weather: options.weatherSummary } : {}),
    };
  }

  if (granted.has('read:review')) {
    slice.review = (workspace.home.reviewItems ?? []).slice(-80).map(({ id, kind, title, date, courseId }) => ({
      id, kind, title, date, ...(courseId ? { courseId } : {}),
    }));
  }

  return slice;
}
