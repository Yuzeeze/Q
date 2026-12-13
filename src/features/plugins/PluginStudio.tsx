import { useEffect, useRef, useState } from 'react';
import { Copy, Download, Play, Plus, Sparkles, Trash2 } from 'lucide-react';
import {
  defaultSlot, pluginIcons, pluginPackageSchema, pluginPermissionKeys,
  pluginPermissions, pluginSlotLabels, pluginSlots,
} from '../../../shared/plugins.ts';
import type {
  PluginCommandSpec, PluginField, PluginIcon, PluginPackage,
  PluginPermission, PluginResult, PluginSlotKind, PluginValues,
} from '../../../shared/plugins.ts';
import type { Workspace } from '../../../shared/workspace.ts';
import { message } from '../../services/api.ts';
import { downloadJson } from '../../services/downloadJson.ts';
import { buildPluginContext } from './contextBuilder.ts';
import { pluginIconLabels, resolvePluginIcon } from './pluginIcons.tsx';
import { PluginViewRenderer } from './PluginWidget.tsx';
import { cancelPluginJobs, isPluginCancelled, runPluginTimed } from './runPlugin.ts';

type TemplateSpec = { label: string; manifest: PluginPackage };

const studioTemplates: readonly TemplateSpec[] = [
  {
    label: '空白 v2 卡片',
    manifest: {
      format: 'mlw-plugin', apiVersion: 2, id: 'my-widget', name: '我的小组件', version: '1.0.0',
      icon: 'sparkles', description: '在隔离沙箱中运行的自定义学习组件。',
      slots: ['home', 'course'], permissions: [],
      fields: [{ key: 'goal', label: '今日小目标', kind: 'text', default: '读完 20 页讲义' }],
      code: [
        "const count = Number(input.state.count ?? 0);",
        "const next = input.action === 'inc' ? count + 1 : input.action === 'reset' ? 0 : count;",
        "const pct = Math.min(100, next * 20);",
        "return {",
        "  state: { count: next },",
        "  toast: input.action === 'inc' ? `进度 +1（${pct}%）` : undefined,",
        "  view: [",
        "    { kind: 'heading', text: String(input.settings.goal || '今日小目标') },",
        "    { kind: 'progress', value: pct, label: '完成度', detail: `${next}/5 步` },",
        "    { kind: 'row', items: [",
        "      { kind: 'button', id: 'inc', label: '推进一步', variant: 'primary' },",
        "      { kind: 'button', id: 'reset', label: '重置', variant: 'quiet' },",
        "    ] },",
        "  ],",
        "};",
      ].join('\n'),
    },
  },
  {
    label: '横幅胶囊 + 命令',
    manifest: {
      format: 'mlw-plugin', apiVersion: 2, id: 'water-reminder', name: '喝水节律', version: '1.0.0',
      icon: 'heart', description: '记录今天喝了几杯水，在欢迎横幅和 Ctrl+K 中一键打卡。',
      slots: ['home', 'banner'], permissions: [],
      commands: [{ id: 'drink', title: '记录喝一杯水', description: '今日饮水计数 +1' }],
      fields: [{ key: 'target', label: '每日目标杯数', kind: 'number', default: 8 }],
      code: [
        "const day = input.today.slice(0, 10);",
        "const sameDay = input.state.day === day;",
        "const current = sameDay ? Number(input.state.cups ?? 0) : 0;",
        "const target = Math.max(1, Number(input.settings.target || 8));",
        "const add = input.action === 'drink' || input.action === 'banner-click';",
        "const cups = add ? Math.min(30, current + 1) : input.action === 'reset' ? 0 : current;",
        "const pct = Math.min(100, Math.round((cups / target) * 100));",
        "return {",
        "  state: { day, cups },",
        "  toast: add ? `已喝 ${cups}/${target} 杯水` : undefined,",
        "  bannerChip: { text: `饮水 ${cups}/${target}`, title: '点击记录喝一杯水' },",
        "  view: [",
        "    { kind: 'row', items: [",
        "      { kind: 'ring', value: pct, center: `${cups}/${target}`, label: '今日饮水' },",
        "      { kind: 'button', id: 'drink', label: '喝一杯 +1', variant: 'primary' },",
        "      { kind: 'button', id: 'reset', label: '清零', variant: 'quiet' },",
        "    ] },",
        "  ],",
        "};",
      ].join('\n'),
    },
  },
  {
    label: '读取学习数据',
    manifest: {
      format: 'mlw-plugin', apiVersion: 2, id: 'due-brief', name: '到期任务速览', version: '1.0.0',
      icon: 'target', description: '声明 read:tasks 只读权限，统计即将到期的课程任务。',
      slots: ['home', 'banner'], permissions: ['read:tasks', 'action:navigate'],
      fields: [],
      code: [
        "const today = input.today.slice(0, 10);",
        "const open = (input.context.tasks ?? []).filter((t) => t.status !== 'done');",
        "const urgent = open.filter((t) => t.dueAt && t.dueAt <= today);",
        "const intent = input.action === 'go' && input.payload ? { kind: 'navigate', target: 'course', courseId: input.payload } : undefined;",
        "return {",
        "  intent,",
        "  bannerChip: urgent.length ? { text: `急迫 ${urgent.length}`, title: '有今日或已逾期任务' } : { text: '无紧急任务' },",
        "  view: [",
        "    { kind: 'row', items: [",
        "      { kind: 'metric', value: String(urgent.length), label: '今日/逾期' },",
        "      { kind: 'metric', value: String(open.length), label: '全部未完成' },",
        "    ] },",
        "    { kind: 'list', empty: '目前没有紧急任务，稳步推进！', items: urgent.slice(0, 8).map((t) => ({",
        "      title: t.title, meta: `${t.courseName} · ${t.dueAt}`, badge: t.dueAt < today ? '逾期' : '今日', actionId: 'go', payload: t.courseId,",
        "    })) },",
        "  ],",
        "};",
      ].join('\n'),
    },
  },
];

const AI_CREATOR_PROMPT = `请为 My Learning Workspace 生成一个合法的 mlw-plugin v2 JSON 文件（只输出纯 JSON，不要代码块外多余说明）。
Schema:
{
  "format": "mlw-plugin",
  "apiVersion": 2,
  "id": "字母数字短横线唯一ID",
  "name": "中文名称",
  "version": "1.0.0",
  "icon": "puzzle|sparkles|target|flame|book|clock|check|chart|compass|heart|zap|feather",
  "description": "一句话说明",
  "slots": ["home", "course", "banner"],
  "permissions": ["read:courses", "read:tasks", "read:habits", "read:focus", "read:sky", "action:navigate"], // 按需最小声明
  "commands": [{ "id": "cmd-id", "title": "Ctrl+K 命令标题", "description": "简短说明" }],
  "fields": [{ "key": "k", "label": "配置项", "kind": "text|textarea|number|checkbox|date|color", "default": "默认值" }],
  "code": "async 函数体字符串。参数 input = { settings, state, action, payload, value, context, today }。沙箱禁网、2秒超时。返回 { view, state?, bannerChip?: { text, title? } | null, toast?, intent?: { kind:'navigate', target:'home'|'course', courseId? } }"
}
可用 view 节点（最多 40 个）：
- { kind:'text', text, muted? } | { kind:'heading', text } | { kind:'badge', text, tone?:'accent'|'muted'|'danger' }
- { kind:'metric', value, label } | { kind:'progress', value:0..100, label?, detail? } | { kind:'ring', value:0..100, center?, label? }
- { kind:'sparkline', values:number[], label?, caption? } | { kind:'divider' }
- { kind:'button', id, label, variant?:'default'|'primary'|'quiet', payload? }
- { kind:'input', id, placeholder?, submitLabel? } // 提交时 action=id, value=输入文本
- { kind:'list', empty?, items:[{ title, meta?, badge?, checked?, actionId?, payload? }] }
- { kind:'link', label, url:'https://...' }
- { kind:'row', items:[...上述叶子节点] }
注意：state 只允许 string(<=4000)/number/boolean，列表请用 JSON.stringify 存入 state 字段。
我的插件需求是：`;

function normalizeDraft(raw: PluginPackage): PluginPackage {
  return {
    ...raw,
    apiVersion: 2,
    icon: raw.icon ?? 'puzzle',
    slots: raw.slots?.length ? [...raw.slots] : ['home', 'course'],
    permissions: raw.permissions ? [...raw.permissions] : [],
    commands: raw.commands ? raw.commands.map((c) => ({ ...c })) : [],
    fields: raw.fields.map((f) => ({ ...f })),
  };
}

export function PluginStudio({ workspace, initialManifest, installedIds, disabled, canInstallNew, onInstall }: {
  workspace: Workspace;
  initialManifest?: PluginPackage;
  installedIds: Set<string>;
  disabled: boolean;
  canInstallNew: boolean;
  onInstall: (manifest: PluginPackage) => Promise<boolean>;
}) {
  const [draft, setDraftState] = useState<PluginPackage>(() => normalizeDraft(initialManifest ?? studioTemplates[0].manifest));
  const [previewState, setPreviewState] = useState<PluginValues>({});
  const [previewResult, setPreviewResult] = useState<PluginResult>();
  const [previewMeta, setPreviewMeta] = useState<{ ms?: number; toast?: string; intent?: string; error?: string }>({});
  const [running, setRunning] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [status, setStatus] = useState('');
  const [promptCopied, setPromptCopied] = useState(false);
  const mountedRef = useRef(true);
  const draftRevRef = useRef(0);
  const runSeqRef = useRef(0);

  function setDraft(next: PluginPackage) {
    draftRevRef.current++;
    runSeqRef.current++;
    cancelPluginJobs('studio-preview');
    setRunning(false);
    setDraftState(next);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      draftRevRef.current++;
      runSeqRef.current++;
      cancelPluginJobs('studio-preview');
    };
  }, []);

  useEffect(() => {
    if (!initialManifest) return;
    setDraft(normalizeDraft(initialManifest));
    setPreviewState({});
    setPreviewResult(undefined);
    setPreviewMeta({});
    setStatus(`已载入「${initialManifest.name}」源码，可直接修改并热更新。`);
  }, [initialManifest]);

  function buildCandidate(): { ok: true; data: PluginPackage } | { ok: false; error: string } {
    const cleaned: Record<string, unknown> = {
      format: 'mlw-plugin',
      apiVersion: 2,
      id: draft.id.trim(),
      name: draft.name.trim(),
      version: draft.version.trim(),
      description: draft.description.trim(),
      icon: draft.icon ?? 'puzzle',
      slots: draft.slots?.length ? draft.slots : ['home', 'course'],
      permissions: draft.permissions ?? [],
      ...(draft.commands?.length ? {
        commands: draft.commands.map((c) => ({
          id: c.id.trim(),
          title: c.title.trim(),
          ...(c.description?.trim() ? { description: c.description.trim() } : {}),
        })),
      } : {}),
      fields: draft.fields,
      code: draft.code,
    };
    const parsed = pluginPackageSchema.safeParse(cleaned);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { ok: false, error: `${issue.path.join('.') || '清单'}：${issue.message}` };
    }
    return { ok: true, data: parsed.data };
  }

  async function runPreview(action: string | null, payload?: string, value?: string) {
    const validated = buildCandidate();
    if (!validated.ok) {
      setPreviewMeta({ error: validated.error });
      return;
    }
    const rev = draftRevRef.current;
    const seq = ++runSeqRef.current;
    setRunning(true);
    setPreviewMeta({});
    try {
      const slot = { settings: defaultSlot(validated.data).settings, state: previewState };
      const ctx = buildPluginContext(workspace, validated.data.permissions, { currentCourseId: workspace.activeCourseId ?? undefined });
      const { result, durationMs } = await runPluginTimed(validated.data.code, slot, action, {
        payload,
        value,
        context: ctx,
        priority: 'interactive',
        coalesceKey: 'studio-preview',
      });
      if (!mountedRef.current || draftRevRef.current !== rev || runSeqRef.current !== seq) return;
      if (result.state) setPreviewState(result.state);
      setPreviewResult(result);
      setPreviewMeta({
        ms: durationMs,
        toast: result.toast,
        intent: result.intent ? (
          result.intent.kind === 'navigate'
            ? (result.intent.target === 'home' ? '请求跳转首页' : `请求跳转课程：${result.intent.courseId}`)
            : `请求受控写入：${result.intent.kind}`
        ) : undefined,
      });
    } catch (failure) {
      if (!mountedRef.current || draftRevRef.current !== rev || runSeqRef.current !== seq || isPluginCancelled(failure)) return;
      setPreviewMeta({ error: message(failure) });
    } finally {
      if (mountedRef.current && draftRevRef.current === rev && runSeqRef.current === seq) {
        setRunning(false);
      }
    }
  }

  function toggleSlot(slot: PluginSlotKind) {
    const current = draft.slots ?? ['home', 'course'];
    const exists = current.includes(slot);
    if (exists && current.length === 1) return;
    setDraft({ ...draft, slots: exists ? current.filter((s) => s !== slot) : [...current, slot] });
  }

  function togglePermission(perm: PluginPermission) {
    const current = draft.permissions ?? [];
    setDraft({
      ...draft,
      permissions: current.includes(perm) ? current.filter((p) => p !== perm) : [...current, perm],
    });
  }

  function addField() {
    if (draft.fields.length >= 20) return;
    const key = 'field_' + (draft.fields.length + 1);
    setDraft({ ...draft, fields: [...draft.fields, { key, label: '新配置项', kind: 'text', default: '' }] });
  }

  function updateFieldKind(index: number, kind: PluginField['kind']) {
    const base = { key: draft.fields[index].key, label: draft.fields[index].label };
    const replacement: PluginField = kind === 'number' ? { ...base, kind, default: 0 }
      : kind === 'checkbox' ? { ...base, kind, default: false }
      : kind === 'date' ? { ...base, kind, default: '' }
      : kind === 'color' ? { ...base, kind, default: '#3d644d' }
      : kind === 'textarea' ? { ...base, kind, default: '' }
      : kind === 'select' ? { ...base, kind, default: 'a', options: [{ value: 'a', label: '选项 A' }, { value: 'b', label: '选项 B' }] }
      : { ...base, kind: 'text', default: '' };
    setDraft({ ...draft, fields: draft.fields.map((f, i) => i === index ? replacement : f) });
  }

  function addCommand() {
    const list = draft.commands ?? [];
    if (list.length >= 8) return;
    setDraft({ ...draft, commands: [...list, { id: 'cmd-' + (list.length + 1), title: '新命令', description: '' }] });
  }

  function importPastedJson() {
    setStatus('');
    const raw = pasteText.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '');
    try {
      const parsed = pluginPackageSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        setPreviewMeta({ error: `JSON 校验未通过（${issue.path.join('.') || '清单'}）：${issue.message}` });
        return;
      }
      setDraft(normalizeDraft(parsed.data));
      setPreviewState({});
      setPreviewResult(undefined);
      setPreviewMeta({});
      setPasteText('');
      setStatus(`已载入「${parsed.data.name}」，点「运行沙箱预览」即可试跑！`);
    } catch {
      setPreviewMeta({ error: '粘贴的内容不是有效的 JSON。' });
    }
  }

  const exists = installedIds.has(draft.id.trim());
  const PreviewIcon = resolvePluginIcon(draft.icon);

  return <div className="form plugin-studio">
    <section className="panel form">
      <div className="row plugin-studio-bar">
        <div className="row">
          <Sparkles className="tool-icon" aria-hidden="true" />
          <strong>模板起步</strong>
          {studioTemplates.map((tpl) => <button key={tpl.manifest.id} type="button" className="quiet-button"
            onClick={() => {
              setDraft(normalizeDraft(tpl.manifest));
              setPreviewState({});
              setPreviewResult(undefined);
              setPreviewMeta({});
              setStatus(`已载入模板「${tpl.label}」。`);
            }}>{tpl.label}</button>)}
        </div>
        <button type="button" onClick={async () => {
          try {
            await navigator.clipboard.writeText(AI_CREATOR_PROMPT);
            setPromptCopied(true);
            setStatus('已复制 AI 插件生成提示词：粘贴给 DeepSeek / GPT / Gemini 即可生成可直接导入的 v2 插件 JSON。');
            window.setTimeout(() => setPromptCopied(false), 2000);
          } catch {
            setPreviewMeta({ error: '浏览器拒绝写入剪贴板，请手动复制。' });
          }
        }}><Copy className="tool-icon" aria-hidden="true" />{promptCopied ? '已复制提示词' : '复制 AI 生成提示词'}</button>
      </div>

      <details className="settings-details">
        <summary>粘贴 JSON 快速载入（适合直接粘贴 AI 生成的插件）</summary>
        <div className="form">
          <textarea className="plugin-code-editor" rows={4} placeholder='粘贴 {"format":"mlw-plugin","apiVersion":2,...}'
            value={pasteText} onChange={(event) => setPasteText(event.target.value)} />
          <div className="row">
            <button type="button" disabled={!pasteText.trim()} onClick={importPastedJson}>解析并载入到工坊</button>
          </div>
        </div>
      </details>

      <div className="plugin-studio-meta">
        <label>插件 ID<input value={draft.id} maxLength={60} placeholder="my-plugin"
          onChange={(event) => setDraft({ ...draft, id: event.target.value })} /></label>
        <label>显示名称<input value={draft.name} maxLength={40} placeholder="我的插件"
          onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
        <label>版本<input value={draft.version} maxLength={16} placeholder="1.0.0"
          onChange={(event) => setDraft({ ...draft, version: event.target.value })} /></label>
        <label>图标<select value={draft.icon ?? 'puzzle'}
          onChange={(event) => setDraft({ ...draft, icon: event.target.value as PluginIcon })}>
          {pluginIcons.map((icon) => <option key={icon} value={icon}>{pluginIconLabels[icon]}</option>)}
        </select></label>
      </div>

      <label>简介<input value={draft.description} maxLength={240}
        onChange={(event) => setDraft({ ...draft, description: event.target.value })} /></label>

      <div className="plugin-studio-checks">
        <div>
          <small className="muted">挂载槽位</small>
          <div className="row">
            {pluginSlots.map((slot) => <label className="check" key={slot}>
              <input type="checkbox" checked={(draft.slots ?? ['home', 'course']).includes(slot)}
                onChange={() => toggleSlot(slot)} />{pluginSlotLabels[slot]}
            </label>)}
          </div>
        </div>
        <div>
          <small className="muted">显式权限（默认零权限离线）</small>
          <div className="row">
            {pluginPermissionKeys.map((perm) => <label className="check" key={perm} title={pluginPermissions[perm]}>
              <input type="checkbox" checked={(draft.permissions ?? []).includes(perm)}
                onChange={() => togglePermission(perm)} />{pluginPermissions[perm]}
            </label>)}
          </div>
        </div>
      </div>

      <details className="settings-details">
        <summary>配置项与 Ctrl+K 命令（{draft.fields.length} 个字段 · {draft.commands?.length ?? 0} 条命令）</summary>
        <div className="form">
          {draft.fields.map((field, index) => <div className="plugin-studio-row" key={index}>
            <input aria-label="字段键名" value={field.key} placeholder="key"
              onChange={(event) => setDraft({ ...draft, fields: draft.fields.map((f, i) => i === index ? { ...f, key: event.target.value } : f) })} />
            <input aria-label="字段标签" value={field.label} placeholder="标签"
              onChange={(event) => setDraft({ ...draft, fields: draft.fields.map((f, i) => i === index ? { ...f, label: event.target.value } : f) })} />
            <select aria-label="字段类型" value={field.kind}
              onChange={(event) => updateFieldKind(index, event.target.value as PluginField['kind'])}>
              <option value="text">文本</option>
              <option value="number">数字</option>
              <option value="checkbox">开关</option>
              <option value="date">日期</option>
              <option value="color">颜色</option>
              <option value="textarea">多行文本</option>
              <option value="select">下拉选项</option>
            </select>
            <button type="button" className="quiet-button danger-button" aria-label="删除字段"
              onClick={() => setDraft({ ...draft, fields: draft.fields.filter((_, i) => i !== index) })}>
              <Trash2 className="tool-icon" aria-hidden="true" />
            </button>
          </div>)}
          <div className="row">
            <button type="button" className="quiet-button" onClick={addField}><Plus className="tool-icon" aria-hidden="true" />添加配置字段</button>
          </div>
          {(draft.commands ?? []).map((cmd: PluginCommandSpec, index: number) => <div className="plugin-studio-row" key={index}>
            <input aria-label="命令 ID" value={cmd.id} placeholder="cmd-id"
              onChange={(event) => setDraft({ ...draft, commands: (draft.commands ?? []).map((c, i) => i === index ? { ...c, id: event.target.value } : c) })} />
            <input aria-label="命令标题" value={cmd.title} placeholder="在 Ctrl+K 显示的名称"
              onChange={(event) => setDraft({ ...draft, commands: (draft.commands ?? []).map((c, i) => i === index ? { ...c, title: event.target.value } : c) })} />
            <input aria-label="命令说明" value={cmd.description ?? ''} placeholder="说明（选填）"
              onChange={(event) => setDraft({ ...draft, commands: (draft.commands ?? []).map((c, i) => i === index ? { ...c, description: event.target.value } : c) })} />
            <button type="button" className="quiet-button danger-button" aria-label="删除命令"
              onClick={() => setDraft({ ...draft, commands: (draft.commands ?? []).filter((_, i) => i !== index) })}>
              <Trash2 className="tool-icon" aria-hidden="true" />
            </button>
          </div>)}
          <div className="row">
            <button type="button" className="quiet-button" onClick={addCommand}><Plus className="tool-icon" aria-hidden="true" />添加 Ctrl+K 命令</button>
          </div>
        </div>
      </details>

      <label>插件代码（运行于无网 SHA-256 CSP 隔离 Worker · 2 秒超时）
        <textarea className="plugin-code-editor" rows={11} spellCheck={false}
          value={draft.code} onChange={(event) => setDraft({ ...draft, code: event.target.value })} />
      </label>

      <div className="row">
        <button type="button" disabled={running} onClick={() => { void runPreview(null); }}>
          <Play className="tool-icon" aria-hidden="true" />{running ? '运行中…' : '运行沙箱预览'}
        </button>
        <button type="button" className="primary" disabled={disabled || (!exists && !canInstallNew)}
          onClick={async () => {
            const validated = buildCandidate();
            if (!validated.ok) return setPreviewMeta({ error: validated.error });
            setPreviewMeta({});
            if (await onInstall(validated.data)) {
              setStatus(exists ? `已热更新「${validated.data.name}」，无需刷新页面。` : `已热安装「${validated.data.name}」，可立即添加到首页或横幅！`);
            }
          }}>{exists ? '热更新插件' : '热安装到工作台'}</button>
        <button type="button" className="quiet-button" onClick={() => {
          const validated = buildCandidate();
          if (!validated.ok) return setPreviewMeta({ error: validated.error });
          downloadJson(validated.data.id + '.mlw-plugin.json', validated.data);
        }}><Download className="tool-icon" aria-hidden="true" />导出 JSON</button>
      </div>

      {status && <p className="muted" role="status">{status}</p>}
      {previewMeta.error && <p className="error" role="alert">{previewMeta.error}</p>}
    </section>

    {previewResult && <section className="panel plugin-studio-preview">
      <div className="row plugin-studio-preview-head">
        <span className="row"><PreviewIcon className="tool-icon" aria-hidden="true" /><strong>{draft.name || '预览'}</strong></span>
        <div className="row">
          {previewResult.bannerChip && <span className="plugin-badge" data-tone="accent" title={previewResult.bannerChip.title}>
            横幅胶囊：{previewResult.bannerChip.text}
          </span>}
          {previewMeta.ms !== undefined && <small className="muted">{previewMeta.ms} ms · 沙箱安全</small>}
        </div>
      </div>
      {previewMeta.toast && <p className="plugin-toast" role="status">{previewMeta.toast}</p>}
      {previewMeta.intent && <p className="muted"><small>导航意图（预览态拦截）：{previewMeta.intent}</small></p>}
      <PluginViewRenderer view={previewResult.view} disabled={running}
        onInvoke={(id, payload, value) => { void runPreview(id, payload, value); }} />
    </section>}
  </div>;
}
