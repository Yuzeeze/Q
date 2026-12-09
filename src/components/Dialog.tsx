import { useLayoutEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

export function Dialog({ title, onClose, children, className, portalRoot, saving }: {
  title: string; onClose: () => void; children: ReactNode; className?: string; portalRoot?: boolean; saving?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return createPortal(<dialog ref={ref} className={className ? 'glass-dialog ' + className : 'glass-dialog'} aria-labelledby={titleId}
    data-portal-root={portalRoot || undefined} data-saving={saving || undefined}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="dialog-header">
      <h2 id={titleId}>{title}</h2>
      <button type="button" onClick={onClose}>关闭</button>
    </header>
    {children}
  </dialog>, document.body);
}
