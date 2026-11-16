import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { colorSchema, defaultAppearance } from '../../../shared/appearance.ts';
import type { Appearance } from '../../../shared/appearance.ts';
import { message } from '../../services/api.ts';
import { fonts } from './appearanceStyle.ts';

const presets = [
  { label: '纸白', background: defaultAppearance.background, accent: defaultAppearance.accent },
  { label: '暖沙', background: '#f4ede1', accent: '#765437' },
  { label: '雾绿', background: '#e9efe6', accent: '#3d644d' },
  { label: '夜读', background: '#201e23', accent: '#b59cf6' },
];

function ColorField({ label, color, update }: {
  label: string; color: string; update: (value: string) => void;
}) {
  return <div className="appearance-color">
    <label>{label}<input type="color" value={colorSchema.safeParse(color).data ?? '#000000'} onChange={(event) => update(event.target.value)} /></label>
    <label>HEX<input type="text" aria-label={label + ' HEX'} maxLength={7} pattern="#[0-9a-fA-F]{6}"
      value={color} spellCheck={false} required onChange={(event) => update(event.target.value)} /></label>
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
      setError('颜色格式应为 #RRGGBB。');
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

  const dirty = Object.keys(value).some((key) => draft[key as keyof Appearance] !== value[key as keyof Appearance]);
  return <form className="form appearance-form" onSubmit={(event) => void submit(event)}>
    <fieldset disabled={disabled}>
      <legend>配色预设</legend>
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
      <legend>自定义外观</legend>
      <div className="appearance-fields">
        <ColorField label="背景色" color={draft.background} update={(background) => change({ ...draft, background })} />
        <ColorField label="强调色" color={draft.accent} update={(accent) => change({ ...draft, accent })} />
        <label>字体<select value={draft.fontFamily}
          onChange={(event) => change({ ...draft, fontFamily: event.target.value as Appearance['fontFamily'] })}>
          {Object.entries(fonts).map(([key, font]) => <option key={key} value={key}>{font.label}</option>)}
        </select></label>
        <label>字号<select value={draft.fontSize}
          onChange={(event) => change({ ...draft, fontSize: Number(event.target.value) })}>
          {[14, 15, 16, 17, 18, 19, 20].map((size) => <option key={size} value={size}>{size} px</option>)}
        </select></label>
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
