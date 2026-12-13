import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import { appearancePresets, colorSchema, defaultAppearance, defaultDialogTransparency, maxDialogTransparency } from '../../../shared/appearance.ts';
import type { Appearance, AppearancePresetId } from '../../../shared/appearance.ts';
import { message } from '../../services/api.ts';
import { fonts } from './appearanceStyle.ts';

const presets = appearancePresets;

const surfaces = [
  { id: 'classic', label: '经典纸面', hint: '不透明卡片，安静耐看' },
  { id: 'liquid', label: '液态玻璃', hint: '光学折射与灵动胶囊，随光影流动' },
] as const;

const transparencyPreference = '(prefers-reduced-transparency: reduce)';

function subscribeToTransparency(onChange: () => void) {
  const media = window.matchMedia(transparencyPreference);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

const systemReducesTransparency = () => window.matchMedia(transparencyPreference).matches;

function ColorField({ label, color, update }: {
  label: string; color: string; update: (value: string) => void;
}) {
  const id = useId();
  const valid = colorSchema.safeParse(color).data;
  return <div className="appearance-color">
    <div className="appearance-color-head">
      <label htmlFor={id}>{label}</label>
      {valid && <span className="appearance-color-hex" aria-hidden="true">{valid}</span>}
    </div>
    <input id={id} type="color" value={valid ?? '#000000'} onChange={(event) => update(event.target.value)} />
  </div>;
}

export function AppearancePanel({ value, disabled, preview, save }: {
  value: Appearance; disabled: boolean;
  preview: (value: Appearance | undefined) => void;
  save: (value: Appearance) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(value);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  useEffect(() => () => preview(undefined), [preview]);

  function change(next: Appearance) {
    setDraft(next);
    setStatus('');
    setError('');
    const background = colorSchema.safeParse(next.background);
    const accent = colorSchema.safeParse(next.accent);
    if (background.success && accent.success) preview({ ...next, background: background.data, accent: accent.data });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const background = colorSchema.safeParse(draft.background);
    const accent = colorSchema.safeParse(draft.accent);
    if (!background.success || !accent.success) {
      setError('请输入像 #F4EDE1 这样的颜色代码，或直接点色块选颜色。');
      return;
    }
    try {
      const normalized = { ...draft, background: background.data, accent: accent.data };
      if (await save(normalized)) {
        setDraft(normalized);
        preview(undefined);
        setStatus('外观已保存');
      } else {
        setError('外观保存失败。请关闭设置查看工作台的保存状态。');
      }
    } catch (failure) {
      setError(message(failure));
    }
  }

  const reducedTransparency = useSyncExternalStore(subscribeToTransparency, systemReducesTransparency);
  const transparency = draft.dialogTransparency ?? (reducedTransparency ? 0 : defaultDialogTransparency);
  const keys = new Set([...Object.keys(value), ...Object.keys(draft)]) as Set<keyof Appearance>;
  const dirty = Array.from(keys).some((key) => draft[key] !== value[key]);
  return <form className="form appearance-form" onSubmit={(event) => void submit(event)}>
    <p className="muted">修改会立刻显示在页面上。想保留下次继续用，点「保存外观」。</p>
    <fieldset disabled={disabled}>
      <legend>界面材质</legend>
      <div className="appearance-surfaces">
        {surfaces.map(({ id, label, hint }) => {
          const selected = draft.liquidGlass === (id === 'liquid');
          return <button type="button" aria-pressed={selected} key={id} onClick={() => change({ ...draft, liquidGlass: id === 'liquid' })}>
            <span aria-hidden="true" className="appearance-surface-swatch" data-surface={id}>
              <span className="appearance-surface-card"><span /><span /></span>
            </span>
            <span className="appearance-surface-label">{label}</span>
            <small className="muted">{hint}</small>
          </button>;
        })}
      </div>
    </fieldset>
    <fieldset disabled={disabled}>
      <legend>选择一套配色</legend>
      <div className="appearance-presets">
        {presets.map(({ label, background, accent }) => {
          const selected = background === draft.background && accent === draft.accent;
          return <button type="button" aria-pressed={selected} key={label} onClick={() => change({ ...draft, background, accent })}>
            <span aria-hidden="true" className="appearance-swatch" style={{ backgroundColor: background }}>
              <span style={{ backgroundColor: accent }} />
            </span>
            {label}
          </button>;
        })}
      </div>
    </fieldset>
    <fieldset disabled={disabled}>
      <legend>调整颜色和文字</legend>
      <div className="appearance-fields">
        <ColorField label="背景色" color={draft.background} update={(background) => change({ ...draft, background })} />
        <ColorField label="按钮和选中项颜色" color={draft.accent} update={(accent) => change({ ...draft, accent })} />
        <label>字体<select value={draft.fontFamily}
          onChange={(event) => change({ ...draft, fontFamily: event.target.value as Appearance['fontFamily'] })}>
          {Object.entries(fonts).map(([key, font]) => <option key={key} value={key}>{font.label}</option>)}
        </select></label>
        <label>文字大小<select value={draft.fontSize}
          onChange={(event) => change({ ...draft, fontSize: Number(event.target.value) })}>
          {[14, 15, 16, 17, 18, 19, 20].map((size) => <option key={size} value={size}>{size}{size === 15 ? '（默认）' : ''}</option>)}
        </select></label>
      </div>
      <details className="settings-details">
        <summary>输入颜色代码（选填）</summary>
        <div className="appearance-fields">
          <label>背景色代码<input type="text" maxLength={7} value={draft.background} spellCheck={false}
            onChange={(event) => change({ ...draft, background: event.target.value })} /></label>
          <label>按钮颜色代码<input type="text" maxLength={7} value={draft.accent} spellCheck={false}
            onChange={(event) => change({ ...draft, accent: event.target.value })} /></label>
        </div>
      </details>
    </fieldset>
    <fieldset disabled={disabled}>
      <legend>日出日落自动主题</legend>
      <label className="check">
        <input type="checkbox" checked={!!draft.autoSolarTheme}
          onChange={(event) => change({
            ...draft,
            autoSolarTheme: event.target.checked,
            dayPreset: draft.dayPreset ?? 'mist',
            nightPreset: draft.nightPreset ?? 'night',
          })} />
        随当地真实日出/日落自动切换浅色与深色主题
      </label>
      {draft.autoSolarTheme && <div className="appearance-fields" style={{ marginTop: 10 }}>
        <label>日间主题<select value={draft.dayPreset ?? 'mist'}
          onChange={(event) => change({ ...draft, dayPreset: event.target.value as AppearancePresetId })}>
          {presets.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        <label>夜间主题<select value={draft.nightPreset ?? 'night'}
          onChange={(event) => change({ ...draft, nightPreset: event.target.value as AppearancePresetId })}>
          {presets.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </select></label>
      </div>}
    </fieldset>
    <fieldset disabled={disabled}>
      <legend>弹窗玻璃</legend>
      <div className="appearance-fields">
        <div className="appearance-glass-transparency">
          <label>
            <span className="row">透明度<span aria-hidden="true" className="muted">{transparency}%</span></span>
            <input type="range" min={0} max={maxDialogTransparency} value={transparency}
              aria-valuetext={transparency === 0 ? '0%，不透明' : transparency + '%'}
              onChange={(event) => change({ ...draft, dialogTransparency: Number(event.target.value) })} />
          </label>
          <button type="button" className="quiet-button" disabled={draft.dialogTransparency === null}
            onClick={() => change({ ...draft, dialogTransparency: null })}>跟随系统</button>
        </div>
        <div className="appearance-glass-color">
          <ColorField label="弹窗底色" color={draft.dialogTint ?? draft.background}
            update={(dialogTint) => change({ ...draft, dialogTint })} />
          <button type="button" disabled={draft.dialogTint === null} onClick={() => change({ ...draft, dialogTint: null })}>跟随主题</button>
        </div>
      </div>
    </fieldset>
    <div className="row appearance-actions">
      <button type="submit" className="primary" disabled={disabled || !dirty}>保存外观</button>
      <button type="button" disabled={disabled} onClick={() => change(defaultAppearance)}>恢复默认外观</button>
      {status && <span role="status" className="muted">{status}</span>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
  </form>;
}
