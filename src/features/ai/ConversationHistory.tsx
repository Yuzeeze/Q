import { useState } from 'react';
import { Pencil, Search, Trash2 } from 'lucide-react';
import type { AiThreadSummary } from '../../../shared/ai.ts';

// Keep filter and rename drafts when toggling the conversation view.
export function useHistoryControls(courseContext: boolean) {
  const [historyScope, setHistoryScope] = useState<'course' | 'all' | 'source'>(courseContext ? 'course' : 'all');
  const [historyQuery, setHistoryQuery] = useState('');
  const [renamingId, setRenamingId] = useState<string>();
  const [renameDraft, setRenameDraft] = useState('');
  return { historyScope, setHistoryScope, historyQuery, setHistoryQuery, renamingId, setRenamingId, renameDraft, setRenameDraft };
}

export function ConversationHistory({
  controls, providerName, accountId, courseContext, sourceLocation, summaries, archiving,
  commitRename, readThread, deleteThread,
}: {
  controls: ReturnType<typeof useHistoryControls>;
  providerName: string;
  accountId?: string;
  courseContext: boolean;
  sourceLocation: boolean;
  summaries: AiThreadSummary[];
  archiving: boolean;
  commitRename: (id: string) => void;
  readThread: (id: string) => void;
  deleteThread: (id: string) => void;
}) {
  const { historyScope, setHistoryScope, historyQuery, setHistoryQuery,
    renamingId, setRenamingId, renameDraft, setRenameDraft } = controls;
  return (
    <div className="q-thread q-history-panel">
      <h3>本机记录 · {providerName}</h3>
      <p>仅手动保存的对话会加密留在本机，按课程与账号隔离。</p>
      <div className="q-history-filters">
        {courseContext && (
          <button
            type="button"
            aria-pressed={historyScope === 'course'}
            onClick={() => setHistoryScope('course')}
          >
            当前课程
          </button>
        )}
        <button
          type="button"
          aria-pressed={historyScope === 'all'}
          onClick={() => setHistoryScope('all')}
        >
          全部
        </button>
        {sourceLocation && (
          <button
            type="button"
            aria-pressed={historyScope === 'source'}
            onClick={() => setHistoryScope('source')}
          >
            本资料
          </button>
        )}
      </div>
      <label className="q-history-search">
        <Search size={13} aria-hidden="true" />
        <input
          type="search"
          aria-label="搜索对话记录"
          placeholder="搜索标题、课程或来源…"
          value={historyQuery}
          onChange={(e) => setHistoryQuery(e.target.value)}
        />
      </label>
      {!summaries.length && !archiving && (
        <small>{historyQuery ? '没有匹配的本机对话。' : '还没有保存对话。'}</small>
      )}
      {summaries.map((item) => {
        const isOtherAccount = Boolean(accountId && item.accountId && item.accountId !== accountId);
        const anchorCount = item.anchors ? Object.values(item.anchors).reduce((sum, list) => sum + list.length, 0) : 0;
        return (
          <div key={item.id} className="q-history-item">
            {renamingId === item.id ? (
              <form
                className="q-history-rename"
                onSubmit={(e) => {
                  e.preventDefault();
                  void commitRename(item.id);
                }}
              >
                <input
                  aria-label="重命名对话"
                  maxLength={120}
                  autoFocus
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setRenamingId(undefined);
                  }}
                />
                <button type="submit" disabled={archiving}>保存</button>
                <button type="button" onClick={() => setRenamingId(undefined)}>取消</button>
              </form>
            ) : (
              <div className="q-options q-history-row">
                <button
                  className="q-history-open"
                  disabled={archiving}
                  onClick={() => void readThread(item.id)}
                >
                  <span className="q-history-title">{item.title}</span>
                  <span className="q-history-meta">
                    {new Date(item.updatedAt).toLocaleString()} · {item.turnCount} 轮
                    {item.courseName ? ` · ${item.courseName}` : ''}
                    {anchorCount > 0 ? ` · ${anchorCount} 处定位` : ''}
                    {isOtherAccount ? ' · 其他账号' : item.legacy ? ' · 旧版记录' : ''}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label="重命名记录"
                  title="重命名"
                  disabled={archiving}
                  onClick={() => {
                    setRenamingId(item.id);
                    setRenameDraft(item.title);
                  }}
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  aria-label="删除记录"
                  title="删除"
                  disabled={archiving}
                  onClick={() => void deleteThread(item.id)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
