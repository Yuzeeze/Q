import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookmarkPlus, Copy, ExternalLink, FilePlus2, Send, Square, Trash2 } from 'lucide-react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import {
  assembleStudyPrompt, contextScopes, formatAnchorCitation, formatAnchorLabel,
} from '../../../shared/ai.ts';
import type {
  AiMessage, AiPreferences, AiProviderPublic, AiSkill, ContextScope, SourceAnchor,
} from '../../../shared/ai.ts';
import type { Course } from '../../../shared/workspace.ts';
import { message } from '../../services/api.ts';
import { clearCourseChat, loadCourseChat, streamCourseChat } from '../../services/aiApi.ts';
import type { DocumentContextSnapshot, InlineAskAction } from '../workbench/types.ts';

function pickContextText(scope: ContextScope, ctx?: DocumentContextSnapshot): string {
  if (!ctx) return '';
  if (scope === 'selection') return ctx.selectionText.trim() || ctx.sectionText.trim().slice(0, 2000);
  if (scope === 'section') return ctx.sectionText.trim() || ctx.selectionText.trim();
  const blocks: string[] = [];
  if (ctx.outlineText.trim()) blocks.push('【文档大纲】\n' + ctx.outlineText.trim());
  if (ctx.selectionText.trim()) blocks.push('【选中原文】\n' + ctx.selectionText.trim());
  else if (ctx.sectionText.trim()) blocks.push('【当前章节摘录】\n' + ctx.sectionText.trim().slice(0, 3000));
  return blocks.join('\n\n');
}

export function AiDrawer({
  course, aiPrefs, providers, activeContext, pendingAsk, onClearPendingAsk,
  canAppendNote, onAppendNote, onAddReview, onOpenAnchor, onSaveCourseRole, onOpenSettings,
}: {
  course: Course;
  aiPrefs: AiPreferences;
  providers: AiProviderPublic[];
  activeContext?: DocumentContextSnapshot;
  pendingAsk?: InlineAskAction;
  onClearPendingAsk: () => void;
  canAppendNote: boolean;
  onAppendNote: (markdownText: string) => void;
  onAddReview: (prompt: string, anchor: SourceAnchor | null, notes?: string) => void;
  onOpenAnchor: (anchor: SourceAnchor) => void;
  onSaveCourseRole: (role: string) => Promise<boolean>;
  onOpenSettings: () => void;
}) {
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [providerId, setProviderId] = useState(
    aiPrefs.defaultProviderId && providers.some((item) => item.id === aiPrefs.defaultProviderId)
      ? aiPrefs.defaultProviderId
      : (providers[0]?.id ?? ''),
  );
  const [webTargetId, setWebTargetId] = useState(
    aiPrefs.defaultWebTargetId ?? aiPrefs.webTargets[0]?.id ?? '',
  );
  const [scope, setScope] = useState<ContextScope>(aiPrefs.defaultScope);
  const [includeContext, setIncludeContext] = useState(true);
  const [showPreview, setShowPreview] = useState(false);
  const [activeSkillId, setActiveSkillId] = useState<string>('');
  const [input, setInput] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [editingRole, setEditingRole] = useState(false);
  const [roleDraft, setRoleDraft] = useState(course.aiRole);
  const abortRef = useRef<AbortController>(undefined);
  const feedRef = useRef<HTMLDivElement>(null);

  useEffect(() => { setRoleDraft(course.aiRole); }, [course.id, course.aiRole]);
  useEffect(() => {
    if (!providers.some((item) => item.id === providerId)) {
      setProviderId(providers[0]?.id ?? '');
    }
  }, [providers, providerId]);

  useEffect(() => {
    let disposed = false;
    setError('');
    void loadCourseChat(course.id).then(
      (chat) => { if (!disposed) setMessages(chat.messages); },
      (failure) => { if (!disposed) setError(message(failure)); },
    );
    return () => { disposed = true; };
  }, [course.id]);

  useEffect(() => {
    feedRef.current?.scrollTo({ top: feedRef.current.scrollHeight });
  }, [messages.length, streamingText]);

  const selectedSkill: AiSkill | undefined = aiPrefs.skills.find((item) => item.id === activeSkillId);
  const contextText = useMemo(
    () => (includeContext ? pickContextText(scope, activeContext) : ''),
    [includeContext, scope, activeContext],
  );
  const activeAnchor = includeContext ? (activeContext?.anchor ?? null) : null;

  const openInWebAi = useCallback(async (opts?: {
    skill?: AiSkill;
    overrideContext?: DocumentContextSnapshot;
    targetId?: string;
    question?: string;
  }) => {
    const ctx = opts?.overrideContext ?? activeContext;
    const targetScope = opts?.overrideContext ? 'selection' : scope;
    const text = opts?.overrideContext ? pickContextText('selection', opts.overrideContext) : contextText;
    const prompt = assembleStudyPrompt({
      courseName: course.name,
      courseRole: course.aiRole,
      currentTopic: course.study.currentTopic,
      skill: opts?.skill ?? selectedSkill,
      scope: text ? targetScope : null,
      anchor: ctx?.anchor ?? null,
      contextText: text,
      userQuestion: opts?.question ?? input,
    });
    const target = aiPrefs.webTargets.find((item) => item.id === (opts?.targetId ?? webTargetId)) ?? aiPrefs.webTargets[0];
    try {
      await navigator.clipboard.writeText(prompt);
      setFeedback('已复制完整学习上下文' + (target ? '，正在打开 ' + target.name : ''));
    } catch {
      setFeedback('剪贴板受限，请展开“发送前预览”手动复制内容。');
      setShowPreview(true);
    }
    if (target) window.open(target.url, '_blank', 'noopener,noreferrer');
  }, [activeContext, scope, contextText, course.name, course.aiRole, course.study.currentTopic, selectedSkill, input, aiPrefs.webTargets, webTargetId]);

  const sendApiMessage = useCallback(async (opts?: {
    question?: string;
    skill?: AiSkill;
    overrideContext?: DocumentContextSnapshot;
  }) => {
    const question = (opts?.question ?? input).trim();
    const skill = opts?.skill ?? selectedSkill;
    const userMessage = question || (skill ? '请按「' + skill.label + '」帮助我理解上面选中的内容。' : '');
    if (!userMessage || streaming) return;
    if (!providerId) {
      setError('尚未配置 API / Ollama 服务商。你可以点击下方「打包去网页 AI」，或在设置中配置模型。');
      return;
    }
    const ctx = opts?.overrideContext ?? activeContext;
    const effectiveScope: ContextScope | null = opts?.overrideContext ? 'selection' : (includeContext && ctx ? scope : null);
    const effectiveContextText = opts?.overrideContext
      ? pickContextText('selection', opts.overrideContext)
      : contextText;
    const anchor = opts?.overrideContext ? opts.overrideContext.anchor : activeAnchor;

    setStreaming(true);
    setStreamingText('');
    setError('');
    setFeedback('');
    if (!opts?.question) setInput('');
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      await streamCourseChat({
        providerId,
        courseId: course.id,
        courseName: course.name,
        courseRole: course.aiRole,
        userMessage,
        skillLabel: skill?.label ?? '',
        skillInstruction: skill?.instruction ?? '',
        scope: effectiveScope,
        contextText: effectiveContextText,
        anchor,
      }, {
        onDelta: (chunk) => setStreamingText((previous) => previous + chunk),
        onDone: ({ userMessage: savedUser, assistantMessage }) => {
          setMessages((previous) => [...previous, savedUser, assistantMessage]);
          setStreamingText('');
        },
      }, controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setError(message(failure));
    } finally {
      abortRef.current = undefined;
      setStreaming(false);
    }
  }, [input, selectedSkill, streaming, providerId, activeContext, includeContext, scope, contextText, activeAnchor, course.id, course.name, course.aiRole]);

  useEffect(() => {
    if (!pendingAsk) return;
    onClearPendingAsk();
    if (pendingAsk.skill) setActiveSkillId(pendingAsk.skill.id);
    setScope('selection');
    setIncludeContext(true);
    if (pendingAsk.mode === 'web' || !providerId) {
      void openInWebAi({
        skill: pendingAsk.skill,
        overrideContext: pendingAsk.context,
        targetId: pendingAsk.webTargetId,
      });
    } else {
      void sendApiMessage({
        skill: pendingAsk.skill,
        overrideContext: pendingAsk.context,
      });
    }
  }, [pendingAsk, onClearPendingAsk, providerId, openInWebAi, sendApiMessage]);

  const previewText = useMemo(() => assembleStudyPrompt({
    courseName: course.name,
    courseRole: course.aiRole,
    currentTopic: course.study.currentTopic,
    skill: selectedSkill,
    scope: contextText ? scope : null,
    anchor: activeAnchor,
    contextText,
    userQuestion: input,
  }), [course.name, course.aiRole, course.study.currentTopic, selectedSkill, contextText, scope, activeAnchor, input]);

  return <section className="ai-drawer" aria-label="课程 AI 助教">
    <div className="ai-drawer-top">
      <div className="row ai-drawer-header">
        <strong>{course.name} · AI 助教</strong>
        <div className="row">
          <button type="button" className="quiet-button" onClick={() => setEditingRole(!editingRole)}>
            {editingRole ? '收起角色' : '课程角色'}
          </button>
          <button type="button" className="quiet-button" onClick={onOpenSettings}>模型设置</button>
          {messages.length > 0 && (
            <button type="button" className="quiet-button danger-button" title="清空本课对话"
              onClick={() => {
                if (window.confirm('清空本门课程的 AI 历史对话？')) {
                  void clearCourseChat(course.id).then((chat) => setMessages(chat.messages));
                }
              }}>
              <Trash2 className="tool-icon" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {editingRole && <div className="ai-role-box form">
        <label>本课专属助教角色（Role）
          <textarea rows={2} maxLength={2000} value={roleDraft}
            placeholder="例如：你是线性代数助教，回答时优先结合几何直观与严格矩阵推导，尽量先启发我再给结论。"
            onChange={(event) => setRoleDraft(event.target.value)} />
        </label>
        <div className="row">
          <button type="button" className="primary" onClick={async () => {
            if (await onSaveCourseRole(roleDraft.trim())) {
              setEditingRole(false);
              setFeedback('课程助教角色已保存');
            }
          }}>保存角色</button>
        </div>
      </div>}

      <div className="ai-context-bar">
        <label className="check">
          <input type="checkbox" checked={includeContext} onChange={(event) => setIncludeContext(event.target.checked)} />
          <span>附带阅读上下文</span>
        </label>
        {includeContext && <>
          <div className="segmented ai-scope-switch" role="group" aria-label="上下文范围">
            {(Object.entries(contextScopes) as [ContextScope, string][]).map(([key, label]) => (
              <button key={key} type="button" aria-pressed={scope === key} onClick={() => setScope(key)}>{label}</button>
            ))}
          </div>
          <div className="row ai-context-meta">
            {activeAnchor ? (
              <button type="button" className="anchor-chip" onClick={() => onOpenAnchor(activeAnchor)}>
                ↩ {formatAnchorLabel(activeAnchor)}
              </button>
            ) : <small className="muted">打开左侧 PDF 或笔记后自动挂载来源</small>}
            <button type="button" className="quiet-button" aria-expanded={showPreview} onClick={() => setShowPreview(!showPreview)}>
              {showPreview ? '隐藏预览' : '发送前预览 (' + contextText.length + ' 字)'}
            </button>
          </div>
          {showPreview && <pre className="ai-context-preview">{previewText}</pre>}
        </>}
      </div>
    </div>

    <div className="ai-messages" ref={feedRef}>
      {messages.length === 0 && !streaming && (
        <div className="ai-empty muted">
          <p>在左侧教材 PDF 或笔记中划选一段卡壳的内容，或直接选择下方「技能胶囊」提问。</p>
          <p>每条回答都会保留可点击回跳原文的来源锚点，并可一键追加进右侧笔记或记入待巩固清单。</p>
        </div>
      )}
      {messages.map((entry) => (
        <article key={entry.id} className={'ai-message ai-message-' + entry.role}>
          <header className="ai-message-meta">
            <strong>{entry.role === 'user' ? '我' : '助教' + (entry.model ? ' · ' + entry.model : '')}</strong>
            {entry.skillLabel && <span className="ai-tag">{entry.skillLabel}</span>}
            {entry.anchor && (
              <button type="button" className="anchor-chip" onClick={() => onOpenAnchor(entry.anchor!)}>
                ↩ {formatAnchorLabel(entry.anchor)}
              </button>
            )}
          </header>
          <div className="ai-message-body markdown-preview">
            <Markdown skipHtml remarkPlugins={[remarkGfm, remarkMath]}
              rehypePlugins={[[rehypeKatex, { trust: false, strict: 'warn' }]]}>
              {entry.content}
            </Markdown>
          </div>
          {entry.role === 'assistant' && (
            <footer className="row ai-message-actions">
              {canAppendNote && (
                <button type="button" className="quiet-button" onClick={() => {
                  const citation = entry.anchor ? formatAnchorCitation(entry.anchor) + '\n\n' : '';
                  onAppendNote(citation + entry.content);
                }}>
                  <FilePlus2 className="tool-icon" aria-hidden="true" />追加到笔记
                </button>
              )}
              <button type="button" className="quiet-button" onClick={() => {
                const title = entry.anchor?.quote?.slice(0, 120) || entry.content.split('\n')[0].replace(/^#+\s*/u, '').slice(0, 120);
                onAddReview(title || '待重推知识点', entry.anchor, entry.content.slice(0, 600));
                setFeedback('已加入本课「待巩固清单」');
              }}>
                <BookmarkPlus className="tool-icon" aria-hidden="true" />记入待巩固
              </button>
              <button type="button" className="quiet-button" onClick={async () => {
                await navigator.clipboard.writeText(entry.content).catch(() => {});
                setFeedback('已复制回答内容');
              }}>
                <Copy className="tool-icon" aria-hidden="true" />复制
              </button>
            </footer>
          )}
        </article>
      ))}
      {streaming && (
        <article className="ai-message ai-message-assistant">
          <header className="ai-message-meta"><strong>助教 · 正在生成…</strong></header>
          <div className="ai-message-body markdown-preview">
            <Markdown skipHtml remarkPlugins={[remarkGfm, remarkMath]}
              rehypePlugins={[[rehypeKatex, { trust: false, strict: 'warn' }]]}>
              {streamingText || '…'}
            </Markdown>
          </div>
        </article>
      )}
    </div>

    {error && <p role="alert" className="error ai-banner">{error}</p>}
    {feedback && <p role="status" className="muted ai-banner">{feedback}</p>}

    <div className="ai-composer">
      <div className="ai-skills-bar" role="group" aria-label="单次学习技能">
        {aiPrefs.skills.map((skill) => (
          <button key={skill.id} type="button" className="skill-pill"
            aria-pressed={activeSkillId === skill.id}
            onClick={() => setActiveSkillId(activeSkillId === skill.id ? '' : skill.id)}>
            {skill.label}
          </button>
        ))}
      </div>
      <textarea rows={2} maxLength={12_000} value={input}
        placeholder="输入你的疑问（Enter 换行，Ctrl+Enter 发送；也可直接点上方技能胶囊）"
        onChange={(event) => setInput(event.target.value)}
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault();
            void sendApiMessage();
          }
        }} />
      <div className="row ai-composer-footer">
        <div className="row">
          {providers.length > 0 ? (
            <select className="compact-select" aria-label="选择模型服务商" value={providerId}
              onChange={(event) => setProviderId(event.target.value)}>
              {providers.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.model}</option>)}
            </select>
          ) : (
            <button type="button" className="quiet-button" onClick={onOpenSettings}>+ 配置 API / Ollama</button>
          )}
          {streaming ? (
            <button type="button" className="danger-button" onClick={() => abortRef.current?.abort()}>
              <Square className="tool-icon" aria-hidden="true" />停止
            </button>
          ) : (
            <button type="button" className="primary" disabled={!providers.length || (!input.trim() && !selectedSkill)}
              onClick={() => void sendApiMessage()}>
              <Send className="tool-icon" aria-hidden="true" />发送
            </button>
          )}
        </div>
        {aiPrefs.webTargets.length > 0 && (
          <div className="row">
            <select className="compact-select" aria-label="目标网页 AI" value={webTargetId}
              onChange={(event) => setWebTargetId(event.target.value)}>
              {aiPrefs.webTargets.map((target) => <option key={target.id} value={target.id}>{target.name}</option>)}
            </select>
            <button type="button" className="quiet-button" onClick={() => void openInWebAi()}>
              <ExternalLink className="tool-icon" aria-hidden="true" />打包去网页 AI
            </button>
          </div>
        )}
      </div>
    </div>
  </section>;
}
