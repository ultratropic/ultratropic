import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { api } from './api';
import Logo from './Logo';
import type { Progress } from './uploadPipeline';
import type { GalleryData, GalleryImg, Reviewer } from './useGalleryData';
import type { Filter } from './view';
import { attempt, lockScroll, num, smooth } from './ui';

export type Mode = 'browse' | 'upload' | 'stats';

/** The current button in a list of them. */
const here = (on: boolean, also = '') => ({
  className: `side-link${also && ` ${also}`}${on ? ' active' : ''}`, 'aria-current': on || undefined,
});

/** The column on the left (a full-screen menu on a phone): what to show, and where to go. */
export default function Sidebar({
  data, images, admin, viewOnly, casting, finalsOn, finalsLink, whoLine,
  menuOpen, setMenuOpen, mode, setMode, filter, setFilter, agency, setAgency, query, setQuery,
  counts, people, agencies, personKey, albumTotals, activeAlbum, sectionRefs,
  upload, uploading, uploadFailed, downloadButton, onShare, onBack, loadGallery,
}: {
  data: GalleryData;
  images: GalleryImg[];
  admin: boolean;
  viewOnly: boolean;
  casting: boolean;
  finalsOn: boolean;
  /** A client's view-only link to Final selects: nothing but those photos. */
  finalsLink: boolean;
  /** Who's reviewing, with the way to change it. */
  whoLine: ReactNode;
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
  mode: Mode;
  setMode: (m: Mode) => void;
  filter: Filter;
  setFilter: (f: Filter) => void;
  /** Casting: the agency picked, if any. */
  agency: string | null;
  setAgency: React.Dispatch<React.SetStateAction<string | null>>;
  query: string;
  setQuery: (q: string) => void;
  counts: Record<'all' | 'mine' | 'any' | 'final' | 'notes' | 'dup', number>;
  /** Everyone with selects. */
  people: Reviewer[];
  agencies: Array<{ label: string; albums: number[] }>;
  personKey: (img: GalleryImg) => string;
  albumTotals: Map<number, { n: number; mine: number }>;
  /** The album nearest the top of the page. */
  activeAlbum: number;
  sectionRefs: React.MutableRefObject<Array<HTMLElement | null>>;
  upload: Progress | null;
  uploading: boolean;
  uploadFailed: number;
  downloadButton: ReactNode;
  onShare: () => void;
  onBack?: () => void;
  loadGallery: () => Promise<void>;
}) {
  /** The other people's selects: folded for reviewers, and for the owner once the list is long (null = decide by the view). */
  const [peopleOpen, setPeopleOpen] = useState<boolean | null>(null);
  /** Sidebar album groups ("Day 1 · Look 01" → under "Day 1"), opened or closed by hand. */
  const [groupOpen, setGroupOpen] = useState<Record<string, boolean>>({});
  const sideRef = useRef<HTMLElement | null>(null);

  // Always open the menu at the top, where the filters are. It has to happen once
  // the menu is displayed: a hidden element ignores scrollTop, and the browser
  // otherwise brings back wherever it was last scrolled to.
  useLayoutEffect(() => {
    if (menuOpen && sideRef.current) sideRef.current.scrollTop = 0;
  }, [menuOpen]);

  // A layout effect: the lock comes off in the same commit that closes the menu,
  // before anything tries to scroll the page (a locked page won't scroll on iOS).
  useLayoutEffect(() => {
    if (!menuOpen) return;
    const unlock = lockScroll();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => { unlock(); window.removeEventListener('keydown', onKey); };
  }, [menuOpen, setMenuOpen]);

  /** Picking what to show starts from everyone again: an agency picked below is cleared. */
  const show = (f: Filter) => { setFilter(f); setAgency(null); setMode('browse'); };
  // A reviewer's own picks are "My selects": the list is everyone else, folded unless you're looking at one of them.
  const listedPeople = admin ? people : people.filter((r) => !r.isMe);
  const peopleShown = (peopleOpen ?? ((admin && listedPeople.length <= 6)
    || (filter.kind === 'reviewer' && listedPeople.some((r) => r.id === filter.id))));
  const albumTitle = data.albums.length === 1 && !admin && !data.project.slug ? data.albums[0]!.name : null;

  /**
   * Albums named "Group · Name" (e.g. "Day 1 · Look 01"), in two or more groups,
   * are listed under a folding heading per group, each by its short name.
   */
  const albumGroups = (() => {
    if (casting) return null;
    const split = data.albums.map((a) => {
      const at = a.name.indexOf(' · ');
      return at > 0 ? { group: a.name.slice(0, at).trim(), short: a.name.slice(at + 3).trim() } : null;
    });
    if (split.length === 0 || split.some((x) => !x || !x.short)) return null;
    const groups = new Map<string, number[]>();
    split.forEach((x, i) => (groups.get(x!.group) ?? groups.set(x!.group, []).get(x!.group)!).push(i));
    if (groups.size < 2 || groups.size === split.length) return null;
    return { groups: [...groups].map(([label, albums]) => ({ label, albums })), short: split.map((x) => x!.short) };
  })();
  /** An album's count, with your own picks marked as such: "♥ 2 · 228". */
  const totalLabel = (t: { n: number; mine: number }) => (t.mine > 0
    ? <span title={`${num(t.mine)} selected by you, of ${num(t.n)}`}><span className="mine-n">♥ {num(t.mine)}</span> · {num(t.n)}</span>
    : num(t.n));
  const albumLink = (i: number, label: string) => {
    const a = data.albums[i]!;
    // Totals, not the filtered view: the sidebar is a map of the whole
    // shoot and shouldn't read "0" everywhere because a filter is active.
    const total = albumTotals.get(i) ?? { n: 0, mine: 0 };
    return (
      <button
        key={a.id}
        {...here(activeAlbum === i && mode === 'browse')}
        title={label !== a.name ? a.name : undefined}
        onClick={() => {
          setMode('browse');
          // Two frames on: the section exists again, and on a phone the menu has
          // closed and the page can scroll. A long way is a jump, not an animation:
          // a big shoot is hundreds of thousands of pixels tall on a phone, and iOS
          // Safari drops a smooth scroll that long (you stay where you were).
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const el = sectionRefs.current[i];
            if (!el) return;
            const far = Math.abs(el.getBoundingClientRect().top) > window.innerHeight * 2;
            el.scrollIntoView({ behavior: far ? 'auto' : smooth(), block: 'start' });
          }));
        }}
      >
        <span className="side-name">
          {label}
          {admin && a.shareToken && <span className="lock" title={a.hasPassword ? 'Client link, password protected' : 'Client link'}>{a.hasPassword ? '🔒' : '↗'}</span>}
        </span>
        <span className="meta">{totalLabel(total)}</span>
      </button>
    );
  };

  return (
    <aside
      ref={sideRef}
      className={`side${menuOpen ? ' open' : ''}`}
      // On a phone, choosing where to go closes the menu; utility buttons
      // (rename, copy link, delete) leave it open.
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('.side-link:not(.side-toggle), .closes-menu')) setMenuOpen(false);
      }}
    >
      <button className="side-close" aria-label="Close menu" onClick={() => setMenuOpen(false)}>×</button>
      <Logo width={116} style={{ margin: '4px 0 22px' }} />
      {onBack && (
        <button className="text-btn side-back" onClick={() => {
          if (uploading && !window.confirm(
            "Photos are still uploading.\n\nThey'll keep going while this tab stays open, but you won't see how it's going. Leave this project?",
          )) return;
          onBack();
        }}>← Projects</button>
      )}
      <h2 className="side-title">{data.project.name}</h2>
      {albumTitle && <p className="meta side-line">{albumTitle}</p>}
      {viewOnly && !finalsLink && <p className="meta side-line">Selects</p>}
      {admin && data.project.archived && <p className="meta side-line">Archived</p>}
      {!admin && (viewOnly ? <div style={{ height: 16 }} /> : <div className="side-who">{whoLine}</div>)}
      {admin ? (
        <p className="meta" style={{ marginBottom: 20 }}>
          Reviewing as {data.me.name} ·{' '}
          <button className="text-btn" onClick={async () => {
            const name = window.prompt('Your name, as reviewers and exports will show it:', data.me.name);
            if (!name?.trim()) return;
            if (await attempt('change your name', () =>
              api(`/api/admin/projects/${data.project.id}/me`, { method: 'POST', body: JSON.stringify({ name }) }))) void loadGallery();
          }}>rename</button>
        </p>
      ) : null}

      {admin && (
        <div className="side-actions">
          <button className="side-share closes-menu" aria-haspopup="dialog" onClick={onShare}>Share &amp; export</button>
          {(images.length > 0 || mode !== 'upload') && (
            <button className="ghost closes-menu" onClick={() => setMode(mode === 'upload' ? 'browse' : 'upload')}
              title={mode !== 'upload' && uploading ? 'See the upload' : undefined}>
              {mode === 'upload' ? 'Back to photos'
                : uploading ? `Uploading ${num(upload!.done)} of ${num(upload!.total - upload!.skipped)}…`
                  : uploadFailed > 0 ? `${num(uploadFailed)} didn't upload` : '+ Add photos'}
            </button>
          )}
        </div>
      )}
      {casting && images.length > 0 && (
        <input
          className="find"
          type="search"
          placeholder="Find a name"
          aria-label="Find a name"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setMode('browse'); }}
        />
      )}
      {finalsOn && (
        <div className="final-wrap">
          {/* The shared bucket. While a tile is dragged, the whole sidebar becomes its drop area. */}
          <button
            {...here(filter.kind === 'final' && mode !== 'stats', 'final-bucket')}
            aria-label={`Final selects, ${counts.final}`}
            onClick={() => show({ kind: 'final' })}
          >
            <span className="final-dot" aria-hidden="true" />
            <span className="side-name">Final selects</span>
            <span className="meta">{num(counts.final)}</span>
          </button>
          {counts.final === 0 && (
            <>
              <p className="meta final-hint">Hearts are your own selects. This is the list everyone agrees on.</p>
              <p className="meta final-hint hint-keys">Drag photos here. ⌘- or shift-click highlights several.</p>
            </>
          )}
        </div>
      )}
      <h3 className="side-head">Show</h3>
      <nav style={{ marginBottom: 20 }}>
        {([
          { key: 'all', label: finalsLink ? 'Final selects' : casting ? 'All talent' : 'All photos', n: counts.all },
          { key: 'mine', label: 'My selects', n: counts.mine },
          { key: 'any', label: 'All selects', n: counts.any },
          { key: 'notes', label: 'Notes', n: counts.notes, title: 'Photos with retouch notes' },
        ] as const)
          .filter((f) => !viewOnly || f.key === 'all' || f.key === 'any')
          // Empty filters say nothing; the one you're on stays, so it can't vanish under you.
          .filter((f) => f.key === 'all' || f.n > 0 || (filter.kind === f.key && mode !== 'stats'))
          .map((f) => (
          <button
            key={f.key}
            title={'title' in f ? f.title : undefined}
            aria-label={'title' in f ? `${f.title}, ${f.n}` : undefined}
            {...here(filter.kind === f.key && mode !== 'stats')}
            onClick={() => show({ kind: f.key })}
          >
            <span className="side-name">{f.label}</span>
            <span className="meta">{num(f.n)}</span>
          </button>
        ))}
        {listedPeople.length > 0 && (
          <button className="side-sub side-toggle" aria-expanded={peopleShown}
            onClick={() => setPeopleOpen(!peopleShown)}>
            <span>People · {listedPeople.length}</span>
            <span className={`chev${peopleShown ? ' open' : ''}`} aria-hidden="true" />
          </button>
        )}
        {peopleShown && listedPeople.map((r) => (
          <button
            key={r.id}
            {...here(filter.kind === 'reviewer' && filter.id === r.id && mode !== 'stats')}
            onClick={() => show({ kind: 'reviewer', id: r.id })}
          >
            <span className="side-name">
              {r.name}{r.isMe && <span className="you"> · you</span>}
              {admin && r.hidden && <span className="you" title="Hidden from other reviewers"> · hidden</span>}
            </span>
            <span className="meta">{num(r.count)}</span>
          </button>
        ))}
      </nav>

      <h3 className="side-head">{casting ? 'Agencies' : 'Albums'}</h3>
      <nav>
        {casting && agencies.map((ag) => {
          // People across the agency's boards (someone on two of them counts once).
          const keys = new Set<string>();
          const mine = new Set<string>();
          for (const img of images) {
            if (!ag.albums.includes(img.album)) continue;
            const k = personKey(img);
            keys.add(k);
            if (img.mine) mine.add(k);
          }
          const shared = admin ? ag.albums.map((i) => data.albums[i]!).filter((a) => a.shareToken) : [];
          return (
            <button
              key={ag.label}
              {...here(agency === ag.label && mode === 'browse')}
              aria-pressed={agency === ag.label}
              title={ag.albums.length > 1 ? ag.albums.map((i) => data.albums[i]!.name).join(', ') : undefined}
              onClick={() => {
                setMode('browse');
                setAgency((cur) => (cur === ag.label ? null : ag.label));
                window.scrollTo({ top: 0 });
              }}
            >
              <span className="side-name">
                {ag.label}
                {shared.length > 0 && <span className="lock" title="Has a client link">{shared.some((a) => a.hasPassword) ? '🔒' : '↗'}</span>}
              </span>
              <span className="meta">{totalLabel({ n: keys.size, mine: mine.size })}</span>
            </button>
          );
        })}
        {!casting && (albumGroups ? albumGroups.groups.map((g) => {
          const open = groupOpen[g.label] ?? g.albums.includes(activeAlbum);
          const total = g.albums.reduce((t, i) => {
            const x = albumTotals.get(i);
            return { n: t.n + (x?.n ?? 0), mine: t.mine + (x?.mine ?? 0) };
          }, { n: 0, mine: 0 });
          return (
            <div key={g.label} className="album-group">
              <button className="side-link side-toggle album-group-head" aria-expanded={open}
                onClick={() => setGroupOpen((o) => ({ ...o, [g.label]: !open }))}>
                <span className="side-name"><span className={`chev${open ? ' open' : ''}`} aria-hidden="true" />{g.label}</span>
                <span className="meta">{totalLabel(total)}</span>
              </button>
              {open && g.albums.map((i) => albumLink(i, albumGroups.short[i]!))}
            </div>
          );
        }) : data.albums.map((a, i) => albumLink(i, a.name)))}
      </nav>

      {admin ? (
        images.length > 0 && <div className="side-foot">
          <nav className="side-tools">
            <button
              {...here(mode === 'stats')}
              onClick={() => setMode(mode === 'stats' ? 'browse' : 'stats')}
            >
              <span className="side-name">People &amp; stats</span>
            </button>
            {!casting && counts.dup > 0 && (
              <button
                {...here(filter.kind === 'dup' && mode !== 'stats')}
                onClick={() => show({ kind: 'dup' })}
                title="Different files that point at the same RAW, or the same file uploaded twice"
              >
                <span className="side-name">Possible duplicates</span>
                <span className="meta">{num(counts.dup)}</span>
              </button>
            )}
          </nav>
        </div>
      ) : viewOnly ? null : (
        <div className="side-foot">
          {downloadButton}
        </div>
      )}
    </aside>
  );
}
