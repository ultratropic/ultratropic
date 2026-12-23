/** Small things every page needs: copying, reporting a failed action, and numbers. */

/** Copies text; true only if it really is on the clipboard. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older Safari, or a page not served over https: fall back to a selection copy.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* not allowed */ }
    ta.remove();
    return ok;
  }
}

/** Copies a link, or shows it to copy by hand if the browser won't. */
export async function copyLink(url: string): Promise<boolean> {
  if (await copyText(url)) return true;
  window.prompt('Copy this link:', url);
  return false;
}

/** Runs an owner's action; if it fails, says so instead of doing nothing. */
export async function attempt(what: string, run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (err) {
    const why = err instanceof TypeError ? 'check your connection and try again' : (err as Error).message;
    window.alert(`Couldn't ${what}: ${why}.`);
    return false;
  }
}

let holds = 0;
const warnBeforeLeaving = (e: BeforeUnloadEvent) => { e.preventDefault(); };
/**
 * While something would be lost by closing the tab (an upload, a long download),
 * the browser asks first. Returns the function that lets go again.
 */
export function holdPage(): () => void {
  if (holds++ === 0) window.addEventListener('beforeunload', warnBeforeLeaving);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--holds === 0) window.removeEventListener('beforeunload', warnBeforeLeaving);
  };
}

/** A gliding scroll, unless the computer is set to reduce motion. */
export const smooth = (): ScrollBehavior => (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

/** The page behind stays put while something covers it. Returns the function that lets it scroll again. */
export function lockScroll(): () => void {
  const parts = [document.documentElement, document.body];
  const before = parts.map((el) => el.style.overflow);
  parts.forEach((el) => { el.style.overflow = 'hidden'; });
  return () => parts.forEach((el, i) => { el.style.overflow = before[i]!; });
}

/** 11594 → "11,594". */
export const num = (n: number) => n.toLocaleString('en-US');
