import { useEffect, useState } from 'react';
import { externalAction } from '../../shared/actions.ts';
import type { Resource } from '../../shared/actions.ts';
import type { SourceAnchor } from '../../shared/ai.ts';
import type { Course } from '../../shared/workspace.ts';
import type { RootGrant } from '../../shared/files.ts';
import type { PluginLibrary } from '../../shared/plugins.ts';

export type LocalResource = Extract<Resource, { kind: 'markdown' | 'pdf' | 'video' }>;
export type WebResource = Extract<Resource, { kind: 'web' }>;
export type OpenFileOptions = { side?: 'left' | 'right'; page?: number; line?: number };

export type ActionContext = {
  course: Course;
  courses: Course[];
  roots: RootGrant[];
  plugins: PluginLibrary;
  disabled: boolean;
  saveCourse: (course: Course) => Promise<boolean>;
  selectCourse: (id: string) => void;
  openFile: (file: LocalResource, options?: OpenFileOptions) => void;
  openWebSplit?: (item: WebResource, side?: 'left' | 'right') => void;
  openAnchor?: (anchor: SourceAnchor) => void;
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
  if (item.kind === 'markdown' || item.kind === 'pdf' || item.kind === 'video') {
    return <div className="resource-action">
      <div className="row">
        <button type="button" onClick={() => context.openFile(item)}>{text}</button>
        <button type="button" className="resource-copy resource-split-btn"
          aria-label={'在右侧分屏打开 ' + item.title}
          title="在右侧分屏对照打开"
          onClick={() => context.openFile(item, { side: 'right' })}>分屏</button>
      </div>
    </div>;
  }
  const action = externalAction(item);
  if (!action) return <span>{text} · 地址不可打开</span>;
  const canSplitWeb = item.kind === 'web' && /^https:\/\//iu.test(item.url) && !!context.openWebSplit;
  return <div className="resource-action">
    <div className="row">
      {item.kind === 'web' && item.openMode === 'split' && context.openWebSplit
        ? <button type="button" onClick={() => context.openWebSplit!(item, 'left')}>{text}</button>
        : <a href={action.href} target={action.newTab ? '_blank' : undefined}
          rel={action.newTab ? 'noopener noreferrer' : undefined}>{text}</a>}
      {canSplitWeb && item.openMode !== 'split' && (
        <button type="button" className="resource-copy resource-split-btn"
          aria-label={'在分屏预览 ' + item.title}
          title="在课程分屏中预览（支持 YouTube / B站 / 可嵌入讲义）"
          onClick={() => context.openWebSplit!(item, 'left')}>分屏</button>
      )}
      {item.kind === 'web' && item.openMode === 'split' && (
        <a className="resource-copy" href={action.href} target="_blank" rel="noopener noreferrer"
          aria-label={'在新标签打开 ' + item.title}>新标签</a>
      )}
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
