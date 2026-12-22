import { useEffect, useRef, useState, type ReactNode } from 'react';

/** A window over the page: Esc, × or a click outside closes it, and focus goes back where it was. */
export default function Sheet({ title, sub, onClose, children }: {
  title: string;
  sub?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Read while first drawing: by the time it's on the page, a field in it may have the focus.
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(() => {
    if (!box.current?.contains(document.activeElement)) box.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      // The page behind (full screen's arrows, Space and F) mustn't hear any of it.
      e.stopImmediatePropagation();
      if (e.key === 'Escape') { closeRef.current(); return; }
      if (e.key !== 'Tab' || !box.current) return;
      // Tab stays inside while it's open.
      const items = [...box.current.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input, textarea')];
      const first = items[0];
      const last = items[items.length - 1];
      const at = document.activeElement;
      if (e.shiftKey && (at === first || at === box.current)) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && at === last) { e.preventDefault(); first?.focus(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); before?.focus?.(); };
  }, [before]);
  return (
    <div className="sheet-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={box}>
        <header className="sheet-head">
          <div>
            <h2>{title}</h2>
            {sub && <p className="meta">{sub}</p>}
          </div>
          <button className="sheet-close" aria-label="Close" title="Close (Esc)" onClick={onClose}>×</button>
        </header>
        {children}
      </div>
    </div>
  );
}
