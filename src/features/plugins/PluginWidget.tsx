import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, Circle } from 'lucide-react';
import { pluginIntentAllowed } from '../../../shared/plugins.ts';
import type {
  PluginBannerChip, PluginContextSlice, PluginIntent, PluginLeafNode,
  PluginPackage, PluginResult, PluginSlot, PluginValues,
} from '../../../shared/plugins.ts';
import { message } from '../../services/api.ts';
import { cancelPluginJobs, isPluginCancelled, runPlugin } from './runPlugin.ts';

const MarkdownPreview = lazy(() => import('../notes/MarkdownPreview.tsx'));

function valuesFor(manifest: PluginPackage, current: PluginValues): PluginValues {
  return Object.fromEntries(manifest.fields.map((field) => {
    const value = current[field.key];
    if (field.kind === 'select') {
      return [field.key, typeof value === 'string' && field.options.some((opt) => opt.value === value) ? value : field.default];
    }
    return [field.key, typeof value === typeof field.default ? value : field.default];
  }));
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function PluginFields({ manifest, settings, change }: {
  manifest: PluginPackage; settings: PluginValues; change: (values: PluginValues) => void;
}) {
  const values = valuesFor(manifest, settings);
  return <>{manifest.fields.map((field) => {
    if (field.kind === 'checkbox') {
      return <label className="check" key={field.key}><input type="checkbox" checked={Boolean(values[field.key])}
        onChange={(event) => change({ ...values, [field.key]: event.target.checked })} />{field.label}</label>;
    }
    if (field.kind === 'textarea') {
      return <label key={field.key}>{field.label}<textarea maxLength={2000} value={String(values[field.key])}
        onChange={(event) => change({ ...values, [field.key]: event.target.value })} /></label>;
    }
    if (field.kind === 'select') {
      return <label key={field.key}>{field.label}<select value={String(values[field.key])}
        onChange={(event) => change({ ...values, [field.key]: event.target.value })}>
        {field.options.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
      </select></label>;
    }
    if (field.kind === 'color') {
      return <label className="appearance-color" key={field.key}>{field.label}<input type="color"
        value={/^#[0-9a-fA-F]{6}$/u.test(String(values[field.key])) ? String(values[field.key]) : field.default}
        onChange={(event) => change({ ...values, [field.key]: event.target.value })} /></label>;
    }
    return <label key={field.key}>{field.label}<input type={field.kind} maxLength={field.kind === 'text' ? (field.maxLength ?? 500) : 500}
      min={field.kind === 'number' ? -1e9 : undefined} max={field.kind === 'number' ? 1e9 : undefined}
      step={field.kind === 'number' ? 'any' : undefined}
      value={String(values[field.key])} onChange={(event) => {
        const value = field.kind === 'number'
          ? (Number.isFinite(event.target.valueAsNumber) ? event.target.valueAsNumber : 0)
          : event.target.value;
        change({ ...values, [field.key]: value });
      }} /></label>;
  })}</>;
}

const MINI_RING_RADIUS = 28;
const MINI_RING_CIRCUMFERENCE = 2 * Math.PI * MINI_RING_RADIUS;

function PluginTableNode({ node }: { node: Extract<PluginLeafNode, { kind: 'table' }> }) {
  const [query, setQuery] = useState('');
  const [sortKey, setSortKey] = useState<string>();
  const [asc, setAsc] = useState(true);
  const filtered = query.trim()
    ? node.rows.filter((row) => node.columns.some(({ key }) => String(row[key] ?? '').toLowerCase().includes(query.trim().toLowerCase())))
    : node.rows;
  const rows = sortKey ? [...filtered].sort((a, b) => {
    const va = a[sortKey] ?? '';
    const vb = b[sortKey] ?? '';
    const cmp = typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb), 'zh-CN');
    return asc ? cmp : -cmp;
  }) : filtered;
  return <div className="plugin-table-wrap">
    {node.searchable && <input type="search" className="plugin-table-search" placeholder="筛选表格…" value={query}
      onChange={(event) => setQuery(event.target.value)} />}
    <table className="plugin-table">
      <thead><tr>{node.columns.map((col) => <th key={col.key}>
        {node.sortable ? <button type="button" className="quiet-button" onClick={() => {
          if (sortKey === col.key) setAsc(!asc);
          else { setSortKey(col.key); setAsc(true); }
        }}>{col.label}{sortKey === col.key ? (asc ? ' ↑' : ' ↓') : ''}</button> : col.label}
      </th>)}</tr></thead>
      <tbody>{rows.map((row, idx) => <tr key={idx}>
        {node.columns.map((col) => <td key={col.key}>{row[col.key] ?? ''}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

function PluginTabsNode({ node }: { node: Extract<PluginLeafNode, { kind: 'tabs' }> }) {
  const [activeId, setActiveId] = useState(node.defaultTab ?? node.tabs[0]?.id ?? '');
  const current = node.tabs.find((tab) => tab.id === activeId) ?? node.tabs[0];
  return <div className="plugin-tabs">
    <div className="row plugin-tabs-bar" role="tablist">
      {node.tabs.map((tab) => <button key={tab.id} type="button" role="tab" className="quiet-button"
        aria-selected={tab.id === current?.id} onClick={() => setActiveId(tab.id)}>{tab.label}</button>)}
    </div>
    {current && <p className="preserve-lines plugin-text">{current.content}</p>}
  </div>;
}

function PluginTimerNode({ node }: { node: Extract<PluginLeafNode, { kind: 'timer' }> }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const diffSec = node.mode === 'countup'
    ? Math.max(0, Math.floor((now - node.deadline) / 1000))
    : Math.max(0, Math.ceil((node.deadline - now) / 1000));
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  const formatted = h > 0
    ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return <div className="plugin-metric plugin-timer">
    <strong>{formatted}</strong>
    {node.label && <small className="muted">{node.label}</small>}
  </div>;
}

function PluginCalendarNode({ node }: { node: Extract<PluginLeafNode, { kind: 'calendar' }> }) {
  const [yearStr, monthStr] = node.month.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const days = new Date(year, month, 0).getDate();
  const offset = (new Date(year, month - 1, 1).getDay() + 6) % 7;
  return <div className="plugin-calendar">
    {node.label && <div className="plugin-progress-head"><span>{node.label}</span><small className="muted">{node.month}</small></div>}
    <div className="plugin-calendar-grid">
      {Array.from({ length: offset }, (_, i) => <span key={`e${i}`} aria-hidden="true" />)}
      {Array.from({ length: days }, (_, i) => {
        const day = i + 1;
        const iso = `${node.month}-${String(day).padStart(2, '0')}`;
        const level = node.marks[iso] ?? 0;
        return <span key={iso} className="plugin-calendar-cell" data-level={level} title={`${iso}: ${level}`}>{day}</span>;
      })}
    </div>
  </div>;
}

function PluginChartNode({ node }: { node: Extract<PluginLeafNode, { kind: 'chart' }> }) {
  const max = Math.max(1, ...node.values);
  const count = Math.min(node.values.length, node.labels.length);
  const values = node.values.slice(0, count);
  const points = values.map((v, i) => {
    const x = count <= 1 ? 50 : (i / (count - 1)) * 96 + 2;
    const y = 34 - (v / max) * 30;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return <div className="plugin-chart">
    {(node.label || node.caption) && <div className="plugin-progress-head">
      <span>{node.label}</span>
      {node.caption && <small className="muted">{node.caption}</small>}
    </div>}
    {node.chartType === 'heatmap' ? <div className="plugin-heatmap-row">
      {values.map((v, i) => <span key={i} className="plugin-calendar-cell"
        data-level={v <= 0 ? 0 : Math.min(4, Math.ceil((v / max) * 4))} title={`${node.labels[i]}: ${v}`} />)}
    </div> : <svg className="plugin-chart-svg" viewBox="0 0 100 36" preserveAspectRatio="none" aria-hidden="true">
      {node.chartType === 'line'
        ? <polyline fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" points={points} />
        : values.map((v, i) => {
            const w = 100 / count;
            const h = Math.max(2, (v / max) * 32);
            return <rect key={i} x={i * w + 1} y={35 - h} width={Math.max(1, w - 2)} height={h} rx="1.5" />;
          })}
    </svg>}
  </div>;
}

function PluginInputNode({ node, disabled, onSubmit }: {
  node: Extract<PluginLeafNode, { kind: 'input' }>;
  disabled: boolean;
  onSubmit: (id: string, value: string) => void;
}) {
  const [draft, setDraft] = useState(node.value ?? '');
  useEffect(() => { if (node.value !== undefined) setDraft(node.value); }, [node.value]);
  return <form className="plugin-input-row" onSubmit={(event) => {
    event.preventDefault();
    if (disabled) return;
    const text = draft;
    setDraft('');
    onSubmit(node.id, text);
  }}>
    <input aria-label={node.label || node.placeholder || '输入内容'} maxLength={400}
      placeholder={node.placeholder} value={draft} disabled={disabled}
      onChange={(event) => setDraft(event.target.value)} />
    <button type="submit" disabled={disabled || !draft.trim()}>{node.submitLabel ?? '添加'}</button>
  </form>;
}

function renderLeafNode(
  node: PluginLeafNode,
  key: string,
  disabled: boolean,
  invoke: (id: string, payload?: string, value?: string) => void,
) {
  switch (node.kind) {
    case 'text':
      return <p className={node.muted ? 'preserve-lines muted plugin-text' : 'preserve-lines plugin-text'} key={key}>{node.text}</p>;
    case 'heading':
      return <h4 className="plugin-heading" key={key}>{node.text}</h4>;
    case 'metric':
      return <div className="plugin-metric" key={key}>
        <strong>{node.value}</strong><small className="muted">{node.label}</small>
      </div>;
    case 'badge':
      return <span className="plugin-badge" data-tone={node.tone ?? 'accent'} key={key}>{node.text}</span>;
    case 'button': {
      const cls = node.variant === 'primary' ? 'primary' : node.variant === 'quiet' ? 'quiet-button' : undefined;
      return <button type="button" className={cls} disabled={disabled} key={key}
        onClick={() => invoke(node.id, node.payload)}>{node.label}</button>;
    }
    case 'progress': {
      const pct = Math.max(0, Math.min(100, node.value));
      return <div className="plugin-progress" key={key}>
        {(node.label || node.detail) && <div className="plugin-progress-head">
          <span>{node.label}</span>
          {node.detail && <small className="muted">{node.detail}</small>}
        </div>}
        <div className="plugin-progress-track" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
          <span className="plugin-progress-fill" style={{ width: `${pct}%` }} />
        </div>
      </div>;
    }
    case 'ring': {
      const pct = Math.max(0, Math.min(100, node.value));
      return <div className="plugin-ring" key={key}>
        <div className="plugin-ring-dial">
          <svg viewBox="0 0 68 68" aria-hidden="true">
            <circle className="plugin-ring-track" cx="34" cy="34" r={MINI_RING_RADIUS} />
            <circle className="plugin-ring-fill" cx="34" cy="34" r={MINI_RING_RADIUS}
              strokeDasharray={MINI_RING_CIRCUMFERENCE}
              strokeDashoffset={MINI_RING_CIRCUMFERENCE * (1 - pct / 100)} />
          </svg>
          <strong>{node.center ?? `${Math.round(pct)}%`}</strong>
        </div>
        {node.label && <small className="muted">{node.label}</small>}
      </div>;
    }
    case 'sparkline': {
      const max = Math.max(1, ...node.values);
      const count = node.values.length;
      const barWidth = 100 / count;
      return <div className="plugin-sparkline" key={key}>
        {(node.label || node.caption) && <div className="plugin-progress-head">
          <span>{node.label}</span>
          {node.caption && <small className="muted">{node.caption}</small>}
        </div>}
        <svg className="plugin-sparkline-svg" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true">
          {node.values.map((val, idx) => {
            const h = Math.max(2.5, (val / max) * 24);
            const gap = Math.min(2.2, barWidth * 0.24);
            return <rect key={idx}
              x={idx * barWidth + gap / 2}
              y={26 - h}
              width={Math.max(1, barWidth - gap)}
              height={h}
              rx="1.5"
              data-peak={val === max && val > 0 ? 'true' : undefined} />;
          })}
        </svg>
      </div>;
    }
    case 'list':
      if (node.items.length === 0) {
        return node.empty ? <p className="muted plugin-text" key={key}>{node.empty}</p> : null;
      }
      return <ul className="plain-list plugin-list" key={key}>
        {node.items.map((item, idx) => {
          const checkIcon = item.checked === undefined ? null
            : item.checked ? <Check className="plugin-list-check" data-checked="true" aria-hidden="true" />
            : <Circle className="plugin-list-check" aria-hidden="true" />;
          const content = <>
            <span className="plugin-list-main">
              {checkIcon}
              <span className={item.checked ? 'plugin-list-done' : undefined}>{item.title}</span>
            </span>
            {item.meta && <small className="muted">{item.meta}</small>}
            {item.badge && <span className="plugin-badge" data-tone="muted">{item.badge}</span>}
          </>;
          return <li key={idx}>
            {item.actionId
              ? <button type="button" className="quiet-button plugin-list-button" disabled={disabled}
                  onClick={() => invoke(item.actionId!, item.payload)}>{content}</button>
              : <div className="plugin-list-row">{content}</div>}
          </li>;
        })}
      </ul>;
    case 'input':
      return <PluginInputNode key={key} node={node} disabled={disabled}
        onSubmit={(id, value) => invoke(id, undefined, value)} />;
    case 'link':
      if (!isSafeHttpUrl(node.url)) return null;
      return <a className="plugin-link" key={key} href={node.url} target="_blank" rel="noopener noreferrer">
        {node.label}<ArrowUpRight className="tool-icon" aria-hidden="true" />
      </a>;
    case 'divider':
      return <hr className="plugin-divider" key={key} />;
    case 'table':
      return <PluginTableNode key={key} node={node} />;
    case 'chart':
      return <PluginChartNode key={key} node={node} />;
    case 'markdown':
      return <div className="plugin-markdown" key={key}>
        <Suspense fallback={<p className="muted">渲染中…</p>}><MarkdownPreview text={node.text} /></Suspense>
      </div>;
    case 'tabs':
      return <PluginTabsNode key={key} node={node} />;
    case 'calendar':
      return <PluginCalendarNode key={key} node={node} />;
    case 'timer':
      return <PluginTimerNode key={key} node={node} />;
  }
}

export function PluginViewRenderer({ view, disabled, busy, onInvoke }: {
  view: PluginResult['view'];
  disabled: boolean;
  busy?: boolean;
  onInvoke: (id: string, payload?: string, value?: string) => void;
}) {
  return <div className="plugin-widget" data-busy={busy ? 'true' : undefined}>
    {view.map((node, index) => node.kind === 'row'
      ? <div className="plugin-row" key={index}>
          {node.items.map((child, childIndex) => renderLeafNode(child, `${index}-${childIndex}`, disabled, onInvoke))}
        </div>
      : renderLeafNode(node, String(index), disabled, onInvoke))}
  </div>;
}

export function PluginWidget({ manifest, slot, disabled, context, saveState, onIntent, onBannerChip, onToast }: {
  manifest: PluginPackage;
  slot: PluginSlot;
  disabled: boolean;
  context?: PluginContextSlice;
  saveState: (state: PluginValues) => Promise<boolean>;
  onIntent?: (intent: PluginIntent) => void;
  onBannerChip?: (chip: PluginBannerChip | null) => void;
  onToast?: (text: string) => void;
}) {
  const [view, setView] = useState<PluginResult['view']>();
  const [toast, setToast] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const instanceId = useId();
  const coalesceKey = `widget:${manifest.id}:${instanceId}`;
  const mountedRef = useRef(true);
  const invokeSeqRef = useRef(0);
  const data = JSON.stringify({ settings: valuesFor(manifest, slot.settings), state: slot.state });
  const contextKey = JSON.stringify(context ?? {});
  const latest = useRef<{
    data: string; code: string; disabled: boolean; permissions?: PluginPackage['permissions'];
    saveState: typeof saveState; onIntent?: typeof onIntent; onBannerChip?: typeof onBannerChip; onToast?: typeof onToast;
  } | undefined>(undefined);
  useLayoutEffect(() => {
    latest.current = { data, code: manifest.code, disabled, permissions: manifest.permissions, saveState, onIntent, onBannerChip, onToast };
    return () => { latest.current = undefined; };
  }, [data, manifest.code, disabled, manifest.permissions, saveState, onIntent, onBannerChip, onToast]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      invokeSeqRef.current++;
      cancelPluginJobs(coalesceKey);
    };
  }, [coalesceKey]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(''), 2800);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    let disposed = false;
    setError('');
    void runPlugin(manifest.code, JSON.parse(data) as PluginSlot, null, {
      context: JSON.parse(contextKey) as PluginContextSlice,
      priority: 'background',
      coalesceKey,
    })
      .then((result) => {
        if (disposed || !mountedRef.current) return;
        setView(result.view);
        latest.current?.onBannerChip?.(result.bannerChip ?? null);
      })
      .catch((failure) => {
        if (disposed || !mountedRef.current || isPluginCancelled(failure)) return;
        setError(message(failure));
      });
    return () => {
      disposed = true;
      cancelPluginJobs(coalesceKey);
    };
  }, [manifest.code, data, contextKey, coalesceKey]);

  async function invoke(id: string, payload?: string, value?: string) {
    const seq = ++invokeSeqRef.current;
    setBusy(true);
    setError('');
    try {
      const parsedSlot = JSON.parse(data) as PluginSlot;
      const next = await runPlugin(manifest.code, parsedSlot, id, {
        payload,
        value,
        context: JSON.parse(contextKey) as PluginContextSlice,
        priority: 'interactive',
      });
      const active = latest.current;
      if (!mountedRef.current || seq !== invokeSeqRef.current || !active || active.disabled || active.data !== data || active.code !== manifest.code) return;
      let didSave = false;
      if (next.state && JSON.stringify(next.state) !== JSON.stringify(parsedSlot.state)) {
        didSave = true;
        const saved = await active.saveState(next.state);
        if (!mountedRef.current || seq !== invokeSeqRef.current) return;
        if (!saved) {
          setError('插件状态保存失败。');
          return;
        }
      }
      const after = latest.current;
      if (!mountedRef.current || seq !== invokeSeqRef.current || !after || (!didSave && after.disabled) || after.code !== manifest.code) return;
      setView(next.view);
      after.onBannerChip?.(next.bannerChip ?? null);
      if (next.toast) {
        if (after.onToast) after.onToast(next.toast);
        else setToast(next.toast);
      }
      if (next.intent && pluginIntentAllowed(next.intent, after.permissions)) {
        after.onIntent?.(next.intent);
      }
    } catch (failure) {
      if (mountedRef.current && seq === invokeSeqRef.current && !isPluginCancelled(failure)) {
        setError(message(failure));
      }
    } finally {
      if (mountedRef.current && seq === invokeSeqRef.current) setBusy(false);
    }
  }

  return <>
    {error && <p className="error plugin-status-line" role="alert">{error}</p>}
    {toast && <p className="plugin-toast" role="status">{toast}</p>}
    {!view && !error && <p role="status" className="muted plugin-status-line">正在加载插件…</p>}
    {view && <PluginViewRenderer view={view} disabled={busy || disabled} busy={busy}
      onInvoke={(id, payload, value) => { void invoke(id, payload, value); }} />}
  </>;
}
