import { useEffect, useRef, useState, type ReactNode } from 'react';
import { copyLink } from './ui';

/** A ⋯ and what's behind it. Arrow keys move through it; Esc, a choice or a press elsewhere closes it. */
export default function Menu({ label, className, up, children }: {
  label: string;
  className?: string;
  /** Opens upwards, for one at the bottom of the screen. */
  up?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const close = () => {
    // Before anything the choice opens: a window hands focus back to where it was.
    if (box.current?.contains(document.activeElement)) button.current?.focus();
    setOpen(false);
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (!open) return;
    const items = () => [...(box.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    items()[0]?.focus();
    const onDown = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => {
      // The page's own shortcuts (Space, F, the arrows) wait until it's closed.
      e.stopImmediatePropagation();
      if (e.key === 'Escape') { closeRef.current(); return; }
      if (e.key === 'Tab') { setOpen(false); return; }
      const all = items();
      const at = all.indexOf(document.activeElement as HTMLElement);
      const to = e.key === 'ArrowDown' ? (at + 1) % all.length
        : e.key === 'ArrowUp' ? (at <= 0 ? all.length : at) - 1
          : e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : null;
      if (to === null) return;
      e.preventDefault();
      all[to]?.focus();
    };
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  return (
    <span className={`album-menu${className ? ` ${className}` : ''}${open ? ' open' : ''}`} ref={box}>
      <button ref={button} className="text-btn album-menu-btn" aria-label={label} aria-haspopup="menu" aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}>⋯</button>
      {open && <span className={`album-menu-list${up ? ' up' : ''}`} role="menu">{children(close)}</span>}
    </span>
  );
}

/** Copies a link, says so, and closes the menu a moment later. */
export function CopyItem({ url, hint, close }: { url: string; hint: string; close: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <button role="menuitem" onClick={async () => {
      if (!(await copyLink(url))) return;
      setCopied(true);
      setTimeout(close, 900);
    }}>
      {copied ? 'Copied' : 'Copy link'}
      <span className="meta">{hint}</span>
    </button>
  );
}
