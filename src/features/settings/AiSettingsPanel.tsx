import { useState } from 'react';
import type { AiPreferences, AiProviderPublic, ContextScope } from '../../../shared/ai.ts';
import { aiBaseUrlSchema, contextScopes, defaultAiSkills, defaultWebAiTargets } from '../../../shared/ai.ts';
import { message } from '../../services/api.ts';
import { deleteAiProvider, saveAiProvider, testAiProvider } from '../../services/aiApi.ts';

const providerTemplates = [
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'gemini-compat', name: 'Gemini (兼容端点)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
] as const;

export function AiSettingsPanel({
  aiPrefs, providers, disabled, savePrefs, updateProviders,
}: {
  aiPrefs: AiPreferences;
  providers: AiProviderPublic[];
  disabled: boolean;
  savePrefs: (next: AiPreferences) => Promise<boolean>;
  updateProviders: (next: AiProviderPublic[]) => void;
}) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [webName, setWebName] = useState('');
  const [webUrl, setWebUrl] = useState('');
  const [skillLabel, setSkillLabel] = useState('');
  const [skillInstruction, setSkillInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');

  async function submitProvider(event: React.FormEvent) {
    event.preventDefault();
    const urlCheck = aiBaseUrlSchema.safeParse(baseUrl);
    if (!urlCheck.success) return setError(urlCheck.error.issues[0].message);
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const next = await saveAiProvider({
        id: id.trim() || crypto.randomUUID().slice(0, 12),
        name: name.trim(),
        baseUrl: urlCheck.data,
        model: model.trim(),
        apiKey: apiKey.trim() || undefined,
      });
      updateProviders(next);
      setId('');
      setName('');
      setBaseUrl('');
      setModel('');
      setApiKey('');
      setFeedback('AI 服务商已保存（密钥仅存于本机 ai-providers.json，绝不随配置导出）。');
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }

  return <div className="form">
    <section className="panel form">
      <h3>站内 API / 本地 Ollama 服务商</h3>
      <p className="muted">密钥保存在本机独立文件 <code>ai-providers.json</code> 中，绝不下发前端或写入导出配置。本地 Ollama 无需填写 Key。</p>
      <div className="row">
        <small className="muted">快捷填入模板：</small>
        {providerTemplates.map((tpl) => (
          <button key={tpl.id} type="button" className="quiet-button" onClick={() => {
            setId(tpl.id); setName(tpl.name); setBaseUrl(tpl.baseUrl); setModel(tpl.model); setApiKey('');
          }}>{tpl.name}</button>
        ))}
      </div>
      {providers.length > 0 && (
        <ul className="plain-list">
          {providers.map((item) => (
            <li key={item.id} className="row">
              <strong>{item.name}</strong>
              <code>{item.model}</code>
              <small className="muted">{item.hasKey ? '密钥 ' + item.keyHint : '无密钥'}</small>
              <button type="button" disabled={busy} onClick={async () => {
                setBusy(true); setError(''); setFeedback('');
                try {
                  const res = await testAiProvider(item.id);
                  if (res.ok) setFeedback(res.detail);
                  else setError(res.detail);
                } catch (failure) {
                  setError(message(failure));
                } finally { setBusy(false); }
              }}>测试连接</button>
              <button type="button" className="danger-button" disabled={busy} onClick={async () => {
                if (!window.confirm('删除服务商「' + item.name + '」？')) return;
                setBusy(true);
                try {
                  updateProviders(await deleteAiProvider(item.id));
                  setFeedback('已移除 AI 服务商');
                } catch (failure) { setError(message(failure)); }
                finally { setBusy(false); }
              }}>移除</button>
            </li>
          ))}
        </ul>
      )}
      <form className="form" onSubmit={(event) => void submitProvider(event)}>
        <div className="row">
          <label>服务商名称<input required maxLength={120} placeholder="例如 DeepSeek" value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label>标识 ID<input maxLength={80} placeholder="deepseek" value={id} onChange={(e) => setId(e.target.value)} /></label>
        </div>
        <label>OpenAI 兼容 Base URL<input required maxLength={600} placeholder="https://api.deepseek.com/v1" value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)} /></label>
        <div className="row">
          <label>模型名称<input required maxLength={160} placeholder="deepseek-chat" value={model} onChange={(e) => setModel(e.target.value)} /></label>
          <label>API Key（更新时留空保持原密钥）<input type="password" autoComplete="off" maxLength={400} value={apiKey}
            onChange={(e) => setApiKey(e.target.value)} /></label>
        </div>
        <button type="submit" className="primary" disabled={busy}>保存服务商</button>
      </form>
    </section>

    <section className="panel form">
      <h3>网页 AI 快捷协同列表（零 API 费用）</h3>
      <label>默认上下文范围
        <select disabled={disabled || busy} value={aiPrefs.defaultScope} onChange={(event) => {
          void savePrefs({ ...aiPrefs, defaultScope: event.target.value as ContextScope });
        }}>
          {(Object.entries(contextScopes) as [ContextScope, string][]).map(([key, label]) => (
            <option key={key} value={key}>{label}</option>
          ))}
        </select>
      </label>
      <ul className="plain-list">
        {aiPrefs.webTargets.map((target) => (
          <li key={target.id} className="row">
            <strong>{target.name}</strong>
            <small className="muted">{target.url}</small>
            <button type="button" className="quiet-button" disabled={disabled || aiPrefs.defaultWebTargetId === target.id}
              onClick={() => void savePrefs({ ...aiPrefs, defaultWebTargetId: target.id })}>
              {aiPrefs.defaultWebTargetId === target.id ? '默认' : '设为默认'}
            </button>
            <button type="button" className="danger-button" disabled={disabled}
              onClick={() => void savePrefs({
                ...aiPrefs,
                webTargets: aiPrefs.webTargets.filter((item) => item.id !== target.id),
                defaultWebTargetId: aiPrefs.defaultWebTargetId === target.id ? null : aiPrefs.defaultWebTargetId,
              })}>移除</button>
          </li>
        ))}
      </ul>
      <div className="row">
        <label>网站名称<input maxLength={120} placeholder="自定义网页 AI" value={webName} onChange={(e) => setWebName(e.target.value)} /></label>
        <label>HTTPS 网址<input type="url" maxLength={1600} placeholder="https://..." value={webUrl} onChange={(e) => setWebUrl(e.target.value)} /></label>
      </div>
      <div className="row">
        <button type="button" disabled={disabled || !webName.trim() || !webUrl.trim()} onClick={async () => {
          setError('');
          try {
            const ok = await savePrefs({
              ...aiPrefs,
              webTargets: [...aiPrefs.webTargets, { id: crypto.randomUUID().slice(0, 12), name: webName.trim(), url: webUrl.trim() }],
            });
            if (ok) { setWebName(''); setWebUrl(''); setFeedback('已添加网页 AI 目标'); }
          } catch (failure) { setError(message(failure)); }
        }}>添加网页 AI</button>
        <button type="button" className="quiet-button" disabled={disabled} onClick={() => {
          void savePrefs({ ...aiPrefs, webTargets: defaultWebAiTargets, defaultWebTargetId: defaultWebAiTargets[0].id });
        }}>恢复默认列表</button>
      </div>
    </section>

    <section className="panel form">
      <h3>学习技能胶囊（Skills）</h3>
      <ul className="plain-list">
        {aiPrefs.skills.map((skill) => (
          <li key={skill.id} className="row">
            <strong>{skill.label}</strong>
            <small className="muted">{skill.instruction.slice(0, 48)}…</small>
            <button type="button" className="danger-button" disabled={disabled} onClick={() => {
              void savePrefs({ ...aiPrefs, skills: aiPrefs.skills.filter((item) => item.id !== skill.id) });
            }}>移除</button>
          </li>
        ))}
      </ul>
      <label>技能名称<input maxLength={120} placeholder="例如：整理公式对比表" value={skillLabel} onChange={(e) => setSkillLabel(e.target.value)} /></label>
      <label>执行要求<textarea rows={2} maxLength={1200} placeholder="描述希望 AI 如何处理选中的学习材料" value={skillInstruction}
        onChange={(e) => setSkillInstruction(e.target.value)} /></label>
      <div className="row">
        <button type="button" disabled={disabled || !skillLabel.trim() || !skillInstruction.trim()} onClick={async () => {
          const ok = await savePrefs({
            ...aiPrefs,
            skills: [...aiPrefs.skills, { id: crypto.randomUUID().slice(0, 12), label: skillLabel.trim(), instruction: skillInstruction.trim() }],
          });
          if (ok) { setSkillLabel(''); setSkillInstruction(''); setFeedback('已添加学习技能'); }
        }}>添加技能</button>
        <button type="button" className="quiet-button" disabled={disabled} onClick={() => {
          void savePrefs({ ...aiPrefs, skills: defaultAiSkills });
        }}>恢复默认技能</button>
      </div>
    </section>

    {error && <p role="alert" className="error">{error}</p>}
    {feedback && <p role="status">{feedback}</p>}
  </div>;
}
