import { useId, useRef, useState } from 'react';
import type { Course } from '../../shared/workspace.ts';
import type { CommandContribution } from '../features/plugins/kernel.ts';
import { matchesCourse } from '../services/navigation.ts';
import { Dialog } from './Dialog.tsx';

type PaletteEntry =
  | { kind: 'course'; id: string; course: Course }
  | { kind: 'command'; id: string; command: CommandContribution };

function matchesCommand(cmd: CommandContribution, term: string): boolean {
  if (!term) return true;
  const hay = [cmd.title, cmd.description ?? '', cmd.group, ...(cmd.keywords ?? [])].join(' ').toLocaleLowerCase();
  return term.toLocaleLowerCase().split(/\s+/u).filter(Boolean).every((part) => hay.includes(part));
}

export function QuickJump({ courses, commands = [], currentId, close, select }: {
  courses: Course[];
  commands?: readonly CommandContribution[];
  currentId?: string;
  close: () => void;
  select: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const list = useRef<HTMLUListElement>(null);

  const trimmed = query.trim();
  const commandOnly = trimmed.startsWith('>') || trimmed.startsWith('》');
  const commandQuery = commandOnly ? trimmed.slice(1).trim() : trimmed;

  const matchedCourses: PaletteEntry[] = commandOnly ? [] : courses
    .filter((course) => matchesCourse(course, trimmed))
    .sort((first, second) => Number(second.id === currentId) - Number(first.id === currentId))
    .map((course) => ({ kind: 'course', id: 'course:' + course.id, course }));

  const matchedCommands: PaletteEntry[] = commands
    .filter((cmd) => matchesCommand(cmd, commandQuery))
    .slice(0, commandOnly ? 24 : trimmed ? 8 : 6)
    .map((command) => ({ kind: 'command', id: 'cmd:' + command.id, command }));

  // Courses always stay first when not in `>` command mode so fast course jumping stays deterministic.
  const results: PaletteEntry[] = [...matchedCourses, ...matchedCommands];
  const index = Math.min(active, Math.max(0, results.length - 1));

  function choose(entry: PaletteEntry) {
    close();
    if (entry.kind === 'course') select(entry.course.id);
    else void entry.command.run();
  }

  return <Dialog title="快速跳转" onClose={close} className="jump-dialog">
    <input className="jump-search" autoFocus role="combobox" aria-label="搜索课程" aria-expanded={true} aria-autocomplete="list"
      aria-controls={listId} aria-activedescendant={results.length ? listId + '-' + index : undefined}
      placeholder="课程名、分组，或输入 > 搜索命令与插件" value={query}
      onChange={(event) => { setQuery(event.target.value); setActive(0); if (list.current) list.current.scrollTop = 0; }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || !results.length) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          choose(results[index]);
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const next = (index + (event.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length;
          setActive(next);
          list.current?.children[next]?.scrollIntoView({ block: 'nearest' });
        }
      }} />
    <ul className="jump-results plain-list" id={listId} role="listbox" aria-label="课程结果" ref={list}>
      {results.map((entry, position) => entry.kind === 'course'
        ? <li key={entry.id} id={listId + '-' + position} role="option"
            aria-selected={position === index} onPointerMove={() => setActive(position)} onClick={() => choose(entry)}>
            <span><strong>{entry.course.name}</strong>{!!entry.course.navigationPath.length && <small>{entry.course.navigationPath.join(' / ')}</small>}</span>
            {entry.course.id === currentId && <span className="jump-current">当前课程</span>}
          </li>
        : <li key={entry.id} id={listId + '-' + position} role="option"
            aria-selected={position === index} onPointerMove={() => setActive(position)} onClick={() => choose(entry)}>
            <span><strong>{entry.command.title}</strong>{entry.command.description && <small>{entry.command.description}</small>}</span>
            <span className="jump-current jump-cmd-tag">{entry.command.group}</span>
          </li>)}
    </ul>
    {!results.length && <p role="status" className="muted">{commandOnly ? '没有匹配的命令。' : '没有匹配的课程或命令。'}</p>}
    <footer className="jump-footer">
      <span><kbd>↑</kbd> <kbd>↓</kbd> 选择</span>
      <span><kbd>Enter</kbd> 执行</span>
      <span><kbd>&gt;</kbd> 仅看命令</span>
    </footer>
  </Dialog>;
}
