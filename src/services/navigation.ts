import type { MouseEvent } from 'react';
import type { Course } from '../../shared/workspace.ts';

export type WorkspaceRoute = { page: 'home' } | { page: 'course'; id?: string };

export function readWorkspaceRoute(hash: string): WorkspaceRoute {
  if (hash === '#course') return { page: 'course' };
  const id = /^#course\/([A-Za-z0-9_-]{1,80})$/u.exec(hash)?.[1];
  return id ? { page: 'course', id } : { page: 'home' };
}

export function routeHref(route: WorkspaceRoute) {
  if (route.page === 'home') return '#home';
  return route.id ? '#course/' + route.id : '#course';
}

export function followInCurrentPage(event: MouseEvent<HTMLAnchorElement>) {
  if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  event.preventDefault();
  return true;
}

export function matchesCourse(course: Course, query: string) {
  const text = [course.name, ...course.navigationPath, course.description].join(' ').toLocaleLowerCase();
  return query.trim().toLocaleLowerCase().split(/\s+/u).every((word) => text.includes(word));
}
