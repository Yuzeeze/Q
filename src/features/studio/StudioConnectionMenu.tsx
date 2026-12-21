import { ReasoningControl, useReasoning } from '../ai/ReasoningControl.tsx';
import { useEffect, useMemo, useState, type Dispatch, type SetStateAction, type RefObject } from 'react';
import { providers, type AiModel, type Account, type Provider } from '../../../shared/ai.ts';
import { platform } from '../../platform/adapter.ts';
import { api, isPagesDemo, message, testAiConnection } from '../../services/api.ts';
import {
  addCustomModels,
  loadCustomModels,
  loadSelectedModel,
  loadSelectedProvider,
  mergeModels,
  removeCustomModel,
  resolvePreferredModel,
  saveSelectedModel,
  saveSelectedProvider,
} from '../ai/modelPreferences.ts';
const providerNames: Record<Provider, string> = {
  chatgpt: 'ChatGPT',
  deepseek: 'DeepSeek',
  gemini: 'Gemini',
};

const postAi = <T,>(path: string, body: object, signal?: AbortSignal) =>
  api<T>('/api/ai/' + path, 'POST', body, signal);


export function useStudioConnection() {
  // AI provider connection
  const [provider, setProviderState] = useState<Provider>(() => loadSelectedProvider());
  const [account, setAccount] = useState<Account>();
  const [models, setModels] = useState<AiModel[]>([]);
  const [model, setModelState] = useState('');
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [aiStatusMsg, setAiStatusMsg] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [customModels, setCustomModels] = useState<string[]>(() => loadCustomModels(provider));
  const [customModelDraft, setCustomModelDraft] = useState('');
  const [aiTestMsg, setAiTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [accountTick, setAccountTick] = useState(0);

  function setProvider(next: Provider) {
    if (next === provider) return;
    saveSelectedProvider(next);
    setProviderState(next);
    setAccount(undefined);
    setModels([]);
    setModelState('');
  }

  function setModel(next: string) {
    setModelState(next);
    if (next) saveSelectedModel(provider, next);
  }

  const gpt = provider === 'chatgpt';
  const connected = account?.status === 'connected';
  const aiReady = Boolean(connected && (!gpt || account?.sharing) && model);
  const allModels = useMemo(() => mergeModels(models, customModels), [models, customModels]);

  const reasoning = useReasoning(provider, model, allModels);

  // Check AI provider status & models
  useEffect(() => {
    if (isPagesDemo) return;
    const stop = new AbortController();
    let timer: number | undefined;
    async function check() {
      setAiLoading(true);
      try {
        const state = await postAi<Account>('status', { provider }, stop.signal);
        if (stop.signal.aborted) return;
        setAccount(state);
        if (state.status === 'connecting') {
          timer = window.setTimeout(check, 1600);
          return;
        }
        if (state.status === 'connected' && (!gpt || state.sharing)) {
          const list = await postAi<AiModel[]>('models', { provider }, stop.signal);
          if (stop.signal.aborted) return;
          const merged = mergeModels(list, loadCustomModels(provider));
          const preferred = loadSelectedModel(provider);
          setModels(list);
          setModelState((old) => resolvePreferredModel(merged, preferred, old));
          setAiStatusMsg('');
        } else {
          setModels([]);
          setModelState('');
        }
      } catch (err) {
        if (!stop.signal.aborted) setAiStatusMsg(message(err));
      } finally {
        if (!stop.signal.aborted) setAiLoading(false);
      }
    }
    void check();
    return () => {
      stop.abort();
      window.clearTimeout(timer);
    };
  }, [provider, gpt, accountTick]);

  // Detect browser context switches for custom model storage consistency
  useEffect(() => {
    setCustomModels(loadCustomModels(provider));
    setCustomModelDraft('');
    setAiTestMsg(null);
  }, [provider]);

  async function handleTestConnection(useDraftKey = false) {
    if (useDraftKey && !apiKeyDraft.trim()) return;
    setAiLoading(true);
    setAiStatusMsg('');
    setAiTestMsg(null);
    try {
      const result = await testAiConnection(provider, useDraftKey ? apiKeyDraft.trim() : undefined);
      if (useDraftKey) {
        setAiTestMsg({ ok: true, text: `连接成功 · ${result.latencyMs} ms · 发现 ${result.models.length} 个模型` });
      } else {
        const merged = mergeModels(result.models, customModels);
        const preferred = loadSelectedModel(provider);
        setModels(result.models);
        setModelState((old) => resolvePreferredModel(merged, preferred, old));
        setAiTestMsg({ ok: true, text: `连接正常 · ${result.latencyMs} ms · 发现 ${result.models.length} 个模型` });
      }
    } catch (err) {
      setAiTestMsg({ ok: false, text: message(err) });
    } finally {
      setAiLoading(false);
    }
  }

  function handleAddCustomModels() {
    const { customModels: next, added, invalid } = addCustomModels(provider, customModelDraft);
    setCustomModels(next);
    setCustomModelDraft(invalid.length ? invalid.join(', ') : '');
    setAiStatusMsg(invalid.length ? '已忽略格式无效的模型 ID。' : '');
    setAiTestMsg(null);
    if (added.length) {
      const merged = mergeModels(models, next);
      if (!model || !merged.some((m) => m.slug === model)) {
        setModel(added[0]);
      }
    }
  }

  function handleRemoveCustomModel(id: string) {
    const next = removeCustomModel(provider, id);
    setCustomModels(next);
    const merged = mergeModels(models, next);
    const preferred = loadSelectedModel(provider);
    if (!model || model === id || !merged.some((m) => m.slug === model)) {
      const fallback = resolvePreferredModel(merged, preferred === id ? '' : preferred);
      setModelState(fallback);
      saveSelectedModel(provider, fallback);
    } else if (preferred === id) {
      saveSelectedModel(provider, model);
    }
    setAiTestMsg(null);
  }

  async function handleConnectAction(action: 'login' | 'key' | 'disconnect') {
    if (action === 'disconnect' && !window.confirm(`断开 ${providerNames[provider]} 连接？`)) return;
    setAiLoading(true);
    setAiStatusMsg('');
    const tab = action === 'login' && !platform.isDesktop ? window.open('about:blank', '_blank') : null;
    if (tab) {
      tab.opener = null;
      tab.document.body.textContent = 'Q 正在打开 ChatGPT 官方授权页…';
    }
    try {
      if (action === 'login') {
        const { url } = await postAi<{ url: string }>('login', { reconsent: connected });
        if (platform.isDesktop) void platform.openExternal(url);
        else if (tab) tab.location.replace(url);
      } else if (action === 'key') {
        await postAi('key', { provider, key: apiKeyDraft });
        setApiKeyDraft('');
      } else {
        await postAi('disconnect', { provider });
        setAccount(undefined);
      }
      setAccountTick((v) => v + 1);
    } catch (err) {
      tab?.close();
      setAiStatusMsg(message(err));
    } finally {
      setAiLoading(false);
    }
  }

  return {
    setAiStatusMsg, provider, setProvider, model, setModel,
    apiKeyDraft, setApiKeyDraft, aiStatusMsg, aiLoading,
    customModels, customModelDraft, setCustomModelDraft, aiTestMsg,
    gpt, connected, aiReady, allModels, reasoning,
    handleTestConnection, handleAddCustomModels, handleRemoveCustomModel, handleConnectAction,
  };
}

type Toggle = Dispatch<SetStateAction<boolean>>;

export function StudioConnectionMenu({ connection, aiPopoverRef, aiMenuOpen, setAiMenuOpen, setTplMenuOpen }: {
  connection: ReturnType<typeof useStudioConnection>;
  aiPopoverRef: RefObject<HTMLDivElement | null>;
  aiMenuOpen: boolean;
  setAiMenuOpen: Toggle;
  setTplMenuOpen: Toggle;
}) {
  const {
    provider, setProvider, model, setModel,
    apiKeyDraft, setApiKeyDraft, aiStatusMsg, aiLoading,
    customModels, customModelDraft, setCustomModelDraft, aiTestMsg,
    gpt, connected, aiReady, allModels, reasoning,
    handleTestConnection, handleAddCustomModels, handleRemoveCustomModel, handleConnectAction,
  } = connection;
  return (
    <div className="studio-pop-anchor">
      <button
        type="button"
        className={aiReady ? 'studio-model-pill is-ready' : 'studio-model-pill'}
        aria-expanded={aiMenuOpen}
        onClick={() => { setAiMenuOpen((v) => !v); setTplMenuOpen(false); }}
      >
        <span className="studio-status-dot" />
        <span>{aiReady ? `${providerNames[provider]} · ${model}${reasoning.effort ? " · 推理" + reasoning.label : ""}` : `连接 ${providerNames[provider]}`}</span>
      </button>
      {aiMenuOpen && (
        <div ref={aiPopoverRef} className="studio-popover studio-ai-popover" role="region" aria-label="AI 模型与账号连接">
          <div className="studio-pop-head">
            <strong>模型与授权</strong>
            <button type="button" className="quiet-button" onClick={() => setAiMenuOpen(false)}>关闭</button>
          </div>
          <div className="q-providers">
            {providers.map((p) => (
              <button key={p} type="button" aria-pressed={provider === p} onClick={() => setProvider(p)}>
                {providerNames[p]}
              </button>
            ))}
          </div>
          {aiReady ? (
            <>
              <div className="studio-pop-field">
                <span>当前模型</span>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <select aria-label="精读画布模型" value={model} onChange={(e) => setModel(e.target.value)} style={{ flex: 1, minWidth: 0 }}>
                    {allModels.map((m) => <option key={m.slug} value={m.slug}>{m.displayName}</option>)}
                  </select>
                  <button type="button" className="quiet-button" disabled={aiLoading} onClick={() => void handleTestConnection()}>
                    测试连接
                  </button>
                </div>
              </div>
              {gpt && <ReasoningControl settings={reasoning} disabled={aiLoading} />}
              {aiTestMsg && (
                <small role="status" className={aiTestMsg.ok ? undefined : 'error'} style={aiTestMsg.ok ? { color: '#16a34a' } : undefined}>
                  {aiTestMsg.text}
                </small>
              )}
              {!gpt && (
                <div className="studio-pop-field">
                  <span>自定义模型 ID</span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      aria-label="自定义模型 ID"
                      placeholder="deepseek-chat, deepseek-reasoner 或自定义模型ID"
                      value={customModelDraft}
                      onChange={(e) => setCustomModelDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          if (customModelDraft.trim()) handleAddCustomModels();
                        }
                      }}
                      style={{ flex: 1, minWidth: 0 }}
                    />
                    <button type="button" disabled={!customModelDraft.trim()} onClick={handleAddCustomModels}>
                      添加
                    </button>
                  </div>
                  {customModels.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                      {customModels.map((id) => (
                        <span
                          key={id}
                          title={id}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 4px 2px 8px', borderRadius: 99, background: 'var(--accent-soft)', fontSize: 11.5, maxWidth: '100%' }}
                        >
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 190 }}>{id}</span>
                          <button
                            type="button"
                            aria-label={`删除自定义模型 ${id}`}
                            onClick={() => handleRemoveCustomModel(id)}
                            style={{ padding: 0, minHeight: 18, width: 18, height: 18, borderRadius: '50%', border: 0, background: 'transparent', color: 'var(--muted)', cursor: 'pointer' }}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <button type="button" className="quiet-button" disabled={aiLoading} onClick={() => void handleConnectAction('disconnect')}>
                断开 {providerNames[provider]}
              </button>
            </>
          ) : gpt ? (
            <div className="studio-pop-connect">
              <p>通过官方页面授权 ChatGPT 套餐后，划词与框选即可流式推导。</p>
              <button type="button" className="primary" disabled={aiLoading} onClick={() => void handleConnectAction('login')}>
                {connected ? '重新授权套餐权限' : 'Sign in with ChatGPT'}
              </button>
            </div>
          ) : (
            <div className="studio-pop-connect">
              <p>输入 {providerNames[provider]} API 密钥（Windows DPAPI 加密保存于本机）。</p>
              <input
                type="password"
                placeholder="API Key"
                value={apiKeyDraft}
                onChange={(e) => setApiKeyDraft(e.target.value)}
              />
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" disabled={aiLoading || !apiKeyDraft.trim()} onClick={() => void handleTestConnection(true)}>
                  测试连接
                </button>
                <button type="button" className="primary" disabled={aiLoading || !apiKeyDraft.trim()} onClick={() => void handleConnectAction('key')} style={{ flex: 1 }}>
                  加密保存并连接
                </button>
              </div>
              {aiTestMsg && (
                <small role="status" className={aiTestMsg.ok ? undefined : 'error'} style={aiTestMsg.ok ? { color: '#16a34a' } : undefined}>
                  {aiTestMsg.text}
                </small>
              )}
            </div>
          )}
          {aiStatusMsg && <small className="error">{aiStatusMsg}</small>}
        </div>
      )}
    </div>
  );
}
