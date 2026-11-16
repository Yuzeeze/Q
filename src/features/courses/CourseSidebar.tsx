import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight, House, Plus, Search } from 'lucide-react';
import type { Course } from '../../../shared/workspace.ts';
import { followInCurrentPage, matchesCourse, routeHref } from '../../services/navigation.ts';

type CourseEntry = { course: Course; kind: 'course' };
type Branch = { key: string; title: string; entries: Entry[]; kind: 'branch' };
type Entry = CourseEntry | Branch;

function buildEntries(courses: Course[]) {
  const entries: Entry[] = [];
  const branches = new Map<string, Branch>();
  for (const course of courses) {
    let siblings = entries;
    for (const [index, title] of course.navigationPath.entries()) {
      const key = course.navigationPath.slice(0, index + 1).join('/');
      let branch = branches.get(key);
      if (!branch) {
        branch = { key, title, entries: [], kind: 'branch' };
        branches.set(key, branch);
        siblings.push(branch);
      }
      siblings = branch.entries;
    }
    siblings.push({ course, kind: 'course' });
  }
  return entries;
}

function ancestorKeys(path: string) {
  return path ? path.split('/').map((_, index, names) => names.slice(0, index + 1).join('/')) : [];
}

type NavigationState = {
  expanded: Set<string>;
  currentId?: string;
  drafts: string[];
  toggle: (key: string) => void;
  select: (id: string) => void;
};

function NavigationEntries({ entries, navigation }: { entries: Entry[]; navigation: NavigationState }) {
  return entries.map((entry) => entry.kind === 'course' ? <li key={entry.course.id}>
    <a className="course-nav-item course-nav-course" href={routeHref({ page: 'course', id: entry.course.id })}
      aria-current={navigation.currentId === entry.course.id ? 'page' : undefined}
      aria-description={navigation.drafts.includes(entry.course.id) ? '有布局草稿' : undefined}
      onClick={(event) => { if (followInCurrentPage(event)) navigation.select(entry.course.id); }}>
      <span>{entry.course.name}</span>
      {navigation.drafts.includes(entry.course.id) && <i className="course-nav-draft" aria-hidden="true" />}
    </a>
  </li> : <NavigationBranch key={entry.key} branch={entry} navigation={navigation} />);
}

function NavigationBranch({ branch, navigation }: { branch: Branch; navigation: NavigationState }) {
  const listId = useId();
  const open = navigation.expanded.has(branch.key);
  return <li>
    <button type="button" className="course-nav-item course-nav-group" aria-expanded={open} aria-controls={listId}
      onClick={() => navigation.toggle(branch.key)}>
      <ChevronRight className="tool-icon course-nav-chevron" aria-hidden="true" /><span>{branch.title}</span>
    </button>
    <div id={listId} className="course-nav-panel" data-open={open} inert={!open} aria-hidden={!open}>
      <ul className="course-nav-list course-nav-children">
        <NavigationEntries entries={branch.entries} navigation={navigation} />
      </ul>
    </div>
  </li>;
}

export function CourseSidebar({ visible, courses, current, home, disabled, drawer, draftIds, openHome, close, add, select, restore }: {
  visible: boolean; courses: Course[]; current?: Course; home: boolean; disabled: boolean; drawer: boolean;
  draftIds: string[]; openHome: () => void; close: () => void;
  add: () => void; select: (id: string) => void; restore: (course: Course) => void;
}) {
  const element = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const currentId = current?.id;
  const currentPath = current?.navigationPath.join('/') ?? '';
  const [openBranches, setOpenBranches] = useState(() => new Set(ancestorKeys(currentPath)));
  const [search, setSearch] = useState('');
  const [closedSearchBranches, setClosedSearchBranches] = useState<Set<string>>(new Set());

  useLayoutEffect(() => { if (drawer) closeButton.current?.focus(); }, [drawer]);
  useEffect(() => {
    const keys = ancestorKeys(currentPath);
    if (keys.length) {
      setOpenBranches((previous) => keys.every((key) => previous.has(key)) ? previous : new Set([...previous, ...keys]));
    }
    if (!home) {
      const frame = requestAnimationFrame(() => {
        element.current?.querySelector('[aria-current=page]')?.scrollIntoView({ block: 'nearest' });
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [currentId, currentPath, home]);

  const query = search.trim();
  const matching = courses.filter((course) => !course.archived && matchesCourse(course, query));
  const archived = courses.filter((course) => course.archived);
  const entries = buildEntries(matching);
  const expanded = query ? new Set(matching.flatMap(({ navigationPath }) =>
    ancestorKeys(navigationPath.join('/')).filter((key) => !closedSearchBranches.has(key)))) : openBranches;
  const toggle = (key: string) => {
    const update = query ? setClosedSearchBranches : setOpenBranches;
    update((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return <aside className="sidebar" id="course-sidebar" hidden={!visible} ref={element}
    inert={!visible} aria-hidden={!visible} role={drawer ? 'dialog' : undefined} aria-modal={drawer || undefined} aria-label={drawer ? '课程导航' : undefined}>
    <div className="sidebar-content">
      <a href={routeHref({ page: 'home' })} className="course-nav-item course-nav-course sidebar-home"
        aria-current={home ? 'page' : undefined} onClick={(event) => { if (followInCurrentPage(event)) openHome(); }}>
        <House className="tool-icon" aria-hidden="true" /><span>首页</span>
      </a>
      <div className="row sidebar-heading">
        <h2>课程</h2>
        <button type="button" className="quiet-button sidebar-add" disabled={disabled || courses.length >= 200}
          onClick={add}><Plus className="tool-icon" aria-hidden="true" />新建课程</button>
        {drawer && <button type="button" ref={closeButton} className="quiet-button drawer-close" onClick={close}>关闭</button>}
      </div>
      <div className="sidebar-search">
        <Search className="tool-icon" aria-hidden="true" />
        <input type="search" aria-label="搜索课程" placeholder="筛选课程" value={search} onChange={(event) => {
          setSearch(event.target.value);
          setClosedSearchBranches(new Set());
        }} />
      </div>
      <nav aria-label="课程列表" className="course-nav">
        <ul className="course-nav-list">
          <NavigationEntries entries={entries} navigation={{ expanded, currentId: home ? undefined : currentId, drafts: draftIds, toggle, select }} />
        </ul>
      </nav>
      {!matching.length && <p className="muted sidebar-empty">{query ? '未找到匹配课程。' : '暂无课程。'}</p>}
      {!!archived.length && <details className="course-nav-archive">
        <summary className="course-nav-item course-nav-group">
          <ChevronRight className="tool-icon course-nav-chevron" aria-hidden="true" /><span>已归档（{archived.length}）</span>
        </summary>
        <ul className="plain-list course-nav-children">
          {archived.map((entry) => <li className="row" key={entry.id}>
            <span>{entry.name}</span>
            <button type="button" disabled={disabled} onClick={() => restore(entry)}>恢复课程</button>
          </li>)}
        </ul>
      </details>}
    </div>
  </aside>;
}
