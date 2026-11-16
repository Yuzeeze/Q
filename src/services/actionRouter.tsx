import { useEffect, useState } from 'react';
import { externalAction } from '../../shared/actions.ts';
import type { Resource } from '../../shared/actions.ts';
import type { Course } from '../../shared/workspace.ts';
import type { RootGrant } from '../../shared/files.ts';
import type { PluginLibrary } from '../../shared/plugins.ts';

export type LocalResource = Extract<Resource, { kind: 'markdown' | 'pdf' }>;
export type ActionContext = {
  course: Course;
  courses: Course[];
  roots: RootGrant[];
  plugins: PluginLibrary;
  disabled: boolean;
  saveCourse: (course: Course) => Promise<boolean>;
  selectCourse: (id: string) => void;
  openFile: (file: LocalResource) => void;
};

export function ResourceAction({ item, context }: { item: Resource; context: ActionContext }) {
  const [copyState, setCopyState] = useState<'copied' | 'manual'>();
  useEffect(() => {
    if (copyState !== 'copied') return;
    const timer = window.setTimeout(() => setCopyState(undefined), 1600);
    return () => window.clearTimeout(timer);
  }, [copyState]);
  const text = <>{item.icon && <span aria-hidden="true">{item.icon} </span>}{item.title}</>;
  if (item.kind === 'internal') {
    const target = context.courses.find((course) => course.id === item.courseId && !course.archived);
    return target ? <button type="button" onClick={() => context.selectCourse(target.id)}>{text}</button>
      : <span>{text} · 目标课程已归档或不存在</span>;
  }
  if (item.kind === 'markdown' || item.kind === 'pdf') {
    return <button type="button" onClick={() => context.openFile(item)}>{text}</button>;
  }
  const action = externalAction(item);
  if (!action) return <span>{text} · 地址不可打开</span>;
  return <div className="resource-action">
    <div className="row">
      <a href={action.href} target={action.newTab ? '_blank' : undefined}
        rel={action.newTab ? 'noopener noreferrer' : undefined}>{text}</a>
      <button type="button" className="resource-copy" aria-label={'复制 ' + item.title + ' 的地址'} onClick={async () => {
        try {
          await navigator.clipboard.writeText(action.copy);
          setCopyState('copied');
        } catch {
          setCopyState('manual');
        }
      }}>{copyState === 'copied' ? '已复制' : '复制'}</button>
      <span role="status" className="resource-copy-feedback">
        {copyState === 'copied' ? '已复制地址' : copyState === 'manual' ? '请手动复制地址' : ''}
      </span>
    </div>
    {!action.newTab && <small className="muted">需要已安装的应用，浏览器可能提示确认。无法启动时可复制地址。</small>}
    {copyState === 'manual' && <label><small className="muted">手动复制地址</small>
      <input readOnly value={action.copy} onFocus={(event) => event.target.select()} />
    </label>}
  </div>;
}
