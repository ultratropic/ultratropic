/** A photo found in what was dropped or picked, and the folders it was in, outermost first. */
export interface Found {
  name: string;
  load: () => Promise<ArrayBuffer>;
  dirs: string[];
  /** Which of the dropped folders it came from: two of them can have the same name. */
  root: number;
}

const same = (name: string) => name.normalize('NFC').toLowerCase();

/**
 * The album each photo goes in: its own folder's name. Two different folders
 * with one name ("Day 1/Selects", "Day 2/Selects") are two albums, so the
 * folder above is added until they differ ("Day 1 · Selects"), or a number if
 * nothing above does. Merged, photos sharing a filename would be lost.
 */
export function albumNames(files: Array<Pick<Found, 'dirs' | 'root'>>, loose: string): string[] {
  const keyOf = (f: Pick<Found, 'dirs' | 'root'>) => (f.dirs.length ? [f.root, ...f.dirs].join('\n') : '');
  const folders = new Map<string, { dirs: string[]; depth: number; name: string }>();
  for (const f of files) {
    const k = keyOf(f);
    // A ZIP usually holds a folder of its own name: "Day 1 · Day 1" says nothing more.
    const dirs = f.dirs.filter((d, i) => d !== f.dirs[i - 1]);
    if (!folders.has(k)) folders.set(k, { dirs, depth: 1, name: dirs[dirs.length - 1] ?? loose });
  }
  const clashes = () => {
    const byName = new Map<string, Array<{ dirs: string[]; depth: number; name: string }>>();
    for (const f of folders.values()) (byName.get(same(f.name)) ?? byName.set(same(f.name), []).get(same(f.name))!).push(f);
    return [...byName.values()].filter((g) => g.length > 1);
  };
  for (;;) {
    const deeper = clashes().flat().filter((f) => f.depth < f.dirs.length);
    if (!deeper.length) break;
    for (const f of deeper) f.name = f.dirs.slice(-++f.depth).join(' · ');
  }
  const taken = new Set([...folders.values()].map((f) => same(f.name)));
  for (const group of clashes()) {
    for (const f of group.slice(1)) {
      let n = 2;
      while (taken.has(same(`${f.name} (${n})`))) n++;
      f.name = `${f.name} (${n})`;
      taken.add(same(f.name));
    }
  }
  return files.map((f) => folders.get(keyOf(f))!.name);
}
