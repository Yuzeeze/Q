import { useState } from 'react';
import type { Home } from '../../../shared/home.ts';
import { Dialog } from '../../components/Dialog.tsx';

export function HabitBackfillDialog({ home, date, close, save }: {
  home: Home; date: string; close: () => void; save: (items: string[], note: string) => Promise<boolean>;
}) {
  const [items, setItems] = useState(home.checkIns[date] ?? []);
  const [note, setNote] = useState(home.checkInNotes?.[date] ?? '');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  return <Dialog title={'补签 · ' + date} onClose={() => { if (!pending) close(); }}>
    <form className="form" onSubmit={async (event) => {
      event.preventDefault();
      if (pending) return;
      setPending(true);
      setError(false);
      if (await save(items, note.trim())) close();
      else { setError(true); setPending(false); }
    }}>
      {home.habits.map(({ id, title }) => <label key={id} className="check">
        <input type="checkbox" checked={items.includes(id)} disabled={pending}
          onChange={(event) => setItems(event.target.checked ? [...items, id] : items.filter((item) => item !== id))} />{title}
      </label>)}
      <label>当日备注<textarea maxLength={200} value={note} disabled={pending} onChange={(event) => setNote(event.target.value)} /></label>
      {error && <p role="alert" className="error">补签未能保存。</p>}
      <button type="submit" className="primary" disabled={pending}>保存补签</button>
    </form>
  </Dialog>;
}
