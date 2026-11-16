import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { LocalPickerRequest, LocalPickerResult } from '../../shared/files.ts';
import { api, message } from '../services/api.ts';

export function LocalPickerButton({ request, label, select }: {
  request: LocalPickerRequest; label: string; select: (selection: LocalPickerResult) => void;
}) {
  const active = useRef<AbortController>(undefined);
  const apply = useRef(select);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => { apply.current = select; }, [select]);
  useEffect(() => () => active.current?.abort(), []);

  async function choose() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setError('');
    setBusy(true);
    try {
      const { selection } = await api<{ selection: LocalPickerResult | null }>('/api/local-picker', 'POST', request, controller.signal);
      if (!controller.signal.aborted && selection) apply.current(selection);
    } catch (failure) {
      if (!controller.signal.aborted) setError(message(failure));
    } finally {
      active.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <>
    <button type="button" disabled={busy} onClick={() => void choose()}>{label}</button>
    {error && <p className="error path-picker-error" role="alert">{error}</p>}
  </>;
}
