import { useEffect, useState } from 'react';
import { ArrowUpRight, BookOpen, Code, ExternalLink, FileText, NotebookPen } from 'lucide-react';
import { externalAction } from '../../shared/actions.ts';
import type { Resource } from '../../shared/actions.ts';
import type { Course, Workspace } from '../../shared/workspace.ts';
import type { RootGrant } from '../../shared/files.ts';
import type { PluginIntent, PluginLibrary } from '../../shared/plugins.ts';
import { resourceIcon } from '../features/resources/resourceIcons.ts';
import { platform } from '../platform/adapter.ts';

export type LocalResource = Extract<Resource, { kind: 'markdown' | 'pdf' }>;
export type WebResource = Extract<Resource, { kind: 'web' }>;
export type ActionContext = {
  workspace?: Workspace;
  course: Course;
  courses: Course[];
  roots: RootGrant[];
  updateRoots: (roots: RootGrant[]) => void;
  plugins: PluginLibrary;
  disabled: boolean;
  saveCourse: (course: Course) => Promise<boolean>;
  selectCourse: (id: string) => void;
  onPluginIntent?: (intent: PluginIntent) => void;
  onToast?: (text: string) => void;
  openFile: (file: LocalResource) => void;
  openWeb?: (item: WebResource) => void;
};

export function ResourceAction({ item, context }: { item: Resource; context: Pick<ActionContext, 'courses' | 'roots' | 'selectCourse' | 'openFile' | 'openWeb'> }) {
  const [copyState, setCopyState] = useState<'copied' | 'manual' | 'open-error'>();
  useEffect(() => {
    if (copyState !== 'copied') return;
    const timer = window.setTimeout(() => setCopyState(undefined), 1600);
    return () => window.clearTimeout(timer);
  }, [copyState]);
  const customIcon = resourceIcon(item.icon);
  const Icon = customIcon ?? (item.kind === 'web' ? ArrowUpRight : item.kind === 'vscode' ? Code
    : item.kind === 'internal' ? BookOpen : item.kind === 'obsidian' ? NotebookPen : FileText);
  const text = <>{item.icon && !customIcon ? <span className="resource-type-icon" aria-hidden="true">{item.icon} </span>
    : <Icon className="tool-icon resource-type-icon" aria-hidden="true" />}<span className="resource-title">{item.title}</span></>;
  if (item.kind === 'internal') {
    const target = context.courses.find((course) => course.id === item.courseId && !course.archived);
    return target ? <button type="button" className="resource-open" onClick={() => context.selectCourse(target.id)}>{text}</button>
      : <span>{text} · 目标课程已归档或不存在</span>;
  }
  if (item.kind === 'markdown' || item.kind === 'pdf') {
    return <button type="button" className="resource-open" onClick={() => context.openFile(item)}>{text}</button>;
  }
  const action = externalAction(item, context.roots.map(({ directory }) => directory));
  if (!action) return <span>{text} · 地址不可打开</span>;
  const desktopStudioWeb = item.kind === 'web' && platform.isDesktop && Boolean(context.openWeb);
  const copyButton = <button type="button" className="resource-copy" data-copied={copyState === 'copied' ? 'true' : undefined}
    aria-label={'复制 ' + item.title + ' 的地址'} onClick={async () => {
    try {
      await navigator.clipboard.writeText(action.copy);
      setCopyState('copied');
    } catch {
      setCopyState('manual');
    }
  }}>{copyState === 'copied' ? '已复制' : '复制'}</button>;
  return <div className="resource-action">
    <div className="resource-row">
      {desktopStudioWeb ? (
        <button
          type="button"
          className="resource-open"
          data-web-studio-trigger="true"
          title="在精读画布中打开（Ctrl+左键 或 中键在外部浏览器打开）"
          onClick={(event) => {
            if (event.ctrlKey || event.metaKey) {
              void platform.openExternal(action.href);
              return;
            }
            context.openWeb?.(item);
          }}
          onMouseDown={(event) => {
            if (event.button === 1) event.preventDefault();
          }}
          onAuxClick={(event) => {
            if (event.button === 1) {
              event.preventDefault();
              void platform.openExternal(action.href);
            }
          }}
        >
          {text}
        </button>
      ) : (
        <a
          className="resource-open"
          href={action.href}
          target={action.newTab ? '_blank' : undefined}
          rel={action.newTab ? 'noopener noreferrer' : undefined}
          onClick={(event) => {
            if (!platform.isDesktop || action.newTab) return;
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            void platform.openExternal(action.href).then((opened) => {
              setCopyState((prev) => (opened ? (prev === 'open-error' ? undefined : prev) : 'open-error'));
            });
          }}
        >{text}</a>
      )}
      {desktopStudioWeb ? (
        <div className="resource-row-actions">
          <button
            type="button"
            className="resource-external"
            aria-label={'在外部浏览器打开 ' + item.title}
            title="在外部浏览器打开（也可 Ctrl+左键 或 中键点击）"
            onClick={() => void platform.openExternal(action.href)}
          >
            <ExternalLink className="tool-icon" aria-hidden="true" />
          </button>
          {copyButton}
        </div>
      ) : copyButton}
      <span role="status" className="resource-copy-feedback">
        {copyState === 'copied' ? '已复制地址' : copyState === 'manual' ? '请手动复制地址' : copyState === 'open-error' ? '无法打开外部应用' : ''}
      </span>
    </div>
    {copyState === 'manual' && <label><small className="muted">手动复制地址</small>
      <input autoFocus readOnly value={action.copy} onFocus={(event) => event.target.select()} />
    </label>}
  </div>;
}
