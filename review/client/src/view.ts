/** What the gallery is showing: which photos, how the address says it, and what it's called. */

export type Filter =
  | { kind: 'all' }
  | { kind: 'mine' }
  | { kind: 'any' }
  /** The project's shared Final selects: one list everyone signed in builds together. */
  | { kind: 'final' }
  /** Frames with retouch notes. */
  | { kind: 'notes' }
  | { kind: 'dup' }
  | { kind: 'reviewer'; id: string };

/** ?show=final | mine | all | notes | duplicates | stats, or ?person=<id>. Absent means all photos. */
export function viewFromUrl(): { filter: Filter; stats: boolean } {
  const q = new URLSearchParams(location.search);
  const person = q.get('person');
  if (person) return { filter: { kind: 'reviewer', id: person }, stats: false };
  switch (q.get('show')) {
    case 'mine': return { filter: { kind: 'mine' }, stats: false };
    case 'final': return { filter: { kind: 'final' }, stats: false };
    // ♥♥+ and Everyone are gone; links made with them open on all selects.
    case 'all': case '2plus': case 'everyone': return { filter: { kind: 'any' }, stats: false };
    case 'notes': return { filter: { kind: 'notes' }, stats: false };
    case 'duplicates': return { filter: { kind: 'dup' }, stats: false };
    case 'stats': return { filter: { kind: 'all' }, stats: true };
    default: return { filter: { kind: 'all' }, stats: false };
  }
}

export function viewToQuery(filter: Filter, stats: boolean): string {
  if (stats) return '?show=stats';
  switch (filter.kind) {
    case 'mine': return '?show=mine';
    case 'any': return '?show=all';
    case 'final': return '?show=final';
    case 'notes': return '?show=notes';
    case 'dup': return '?show=duplicates';
    case 'reviewer': return `?person=${filter.id}`;
    default: return '';
  }
}

/**
 * What a view is called, as it reads inside a sentence ("all selects", "Alice's
 * selects"), or with `start`, as a title ("All selects"). A name is left as typed.
 */
export function filterName(filter: Filter, nameOf: (id: string) => string | undefined, start = false): string {
  const cased = (s: string) => (start ? s.charAt(0).toUpperCase() + s.slice(1) : s);
  switch (filter.kind) {
    case 'mine': return cased('my selects');
    case 'any': return cased('all selects');
    case 'final': return 'Final selects';
    case 'notes': return cased('photos with notes');
    case 'dup': return cased('possible duplicates');
    case 'reviewer': { const name = nameOf(filter.id); return name ? `${name}'s selects` : cased('their selects'); }
    default: return cased('all photos');
  }
}
