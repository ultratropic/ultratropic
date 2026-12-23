import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import Grid, { initialsOf, type Img, type Picker } from './Grid';
import Viewer from './Viewer';
import Uploader from './Uploader';
import SharePanel from './SharePanel';
import ShareSheet from './ShareSheet';
import Sidebar, { type Mode } from './Sidebar';
import Stats from './Stats';
import Logo from './Logo';
import { useNoZoom } from './useNoZoom';
import type { Progress } from './uploadPipeline';
import { downloadOne, downloadZip, estimate } from './download';
import NameGate from './NameGate';
import Menu, { CopyItem } from './Menu';
import EditDetails, { type Details } from './EditDetails';
import { DownloadIcon, ListIcon, Tick } from './icons';
import { attempt, num } from './ui';
import type { ProjectNote } from './retouchSheet';
import { useGalleryData, type FinalState, type GalleryData, type GalleryImg, type RemovedFinal } from './useGalleryData';
import { filterName, viewFromUrl, viewToQuery, type Filter } from './view';
import { talentGroupName, talentLabel, groupFromBoard, type TalentGroup } from '../../shared/names';

/**
 * A small preview under the pointer while dragging (the whole tile would hide
 * the target), with a count when several photos go together.
 */
function dragGhost(e: React.DragEvent, thumb: HTMLImageElement | null, n: number) {
  try {
    const wrap = document.createElement('div');
    wrap.className = `drag-ghost${n > 1 ? ' many' : ''}`;
    if (thumb && thumb.complete && thumb.naturalWidth) {
      const k = Math.min(96 / thumb.naturalWidth, 96 / thumb.naturalHeight);
      const w = Math.round(thumb.naturalWidth * k);
      const h = Math.round(thumb.naturalHeight * k);
      const c = document.createElement('canvas');
      c.width = w * 2; c.height = h * 2;
      c.style.width = `${w}px`; c.style.height = `${h}px`;
      c.getContext('2d')?.drawImage(thumb, 0, 0, c.width, c.height);
      wrap.appendChild(c);
    }
    if (n > 1) {
      const b = document.createElement('span');
      b.className = 'drag-count';
      b.textContent = String(n);
      wrap.appendChild(b);
    }
    if (!wrap.childElementCount) return;
    document.body.appendChild(wrap);
    e.dataTransfer.setDragImage(wrap, 20, 20);
    setTimeout(() => wrap.remove(), 0);
  } catch { /* the browser's own preview, then */ }
}

const GROUPS: Array<{ key: TalentGroup; label: string }> = [
  { key: 'men', label: 'Men' }, { key: 'women', label: 'Women' }, { key: 'kids', label: 'Kids' },
];

/** A board's agency for a casting caption: "Wilhelmina — Men" reads as "Wilhelmina". */
const agencyLabel = (albumName: string | undefined) => albumName?.split(/\s+[—–-]\s+/)[0]?.trim() || albumName || null;
/**
 * The agency under a casting photo — none for boards that aren't an agency
 * (influencers, people without one): they show by name only.
 */
const NOT_AN_AGENCY = /^(influencers?|creators?|no agency|unrepresented|independent|self[- ]?rep(resented)?)$/i;
const agencyTag = (albumName: string | undefined) => {
  const a = agencyLabel(albumName);
  return a && !NOT_AN_AGENCY.test(a) ? a : null;
};

/** Who's in a casting photo: the name given, or one made from the filename. */
const talentName = (img: { name?: string | null; filename: string }) => talentLabel(img.name, img.filename);

const scrollKey = () => `review-scroll:${location.pathname}${location.search}`;

export default function Gallery({
  base,
  admin,
  onBack,
  viewOnly = false,
}: {
  /** API prefix: /api/admin/projects/<id>, /api/p/<slug>, /api/a/<token> or /api/v/<token>. */
  base: string;
  admin: boolean;
  onBack?: () => void;
  /**
   * A client's view-only link (/v/<token>): the same gallery, holding only the
   * selects it was made for, with nothing to change — no hearts, notes,
   * downloads, filters or reviewers.
   */
  viewOnly?: boolean;
}) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const [frozenIds, setFrozenIds] = useState<string[] | null>(null);
  const liveListRef = useRef<GalleryImg[]>([]);
  useEffect(() => { if (openIndex === null) setFrozenIds(null); }, [openIndex]);

  // Full screen gets its own history entry, so Back (the button, or an edge
  // swipe on a phone) closes it instead of leaving the gallery.
  const openViewer = useCallback((i: number) => {
    if (!history.state?.viewer) history.pushState({ ...history.state, viewer: true }, '');
    // The tile or sidebar button you clicked keeps focus behind the viewer, and
    // Space presses a focused button: it would jump the gallery to an album.
    (document.activeElement as HTMLElement | null)?.blur?.();
    setFrozenIds((cur) => cur ?? liveListRef.current.map((img) => img.id));
    setOpenIndex(i);
  }, []);
  // history.back() is async: a second close before popstate lands (Escape and a
  // click together) would step back twice, out of the gallery.
  const closing = useRef(false);
  const closeViewer = useCallback(() => {
    if (closing.current) return;
    if (history.state?.viewer) {
      closing.current = true;
      history.back(); // popstate below does the closing
    } else setOpenIndex(null);
  }, []);
  useEffect(() => {
    // A refresh while full screen leaves the marker behind with nothing open.
    if (history.state?.viewer) history.replaceState({ ...history.state, viewer: false }, '');
    const onPop = () => {
      closing.current = false;
      if (!history.state?.viewer) setOpenIndex(null);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const [activeAlbum, setActiveAlbum] = useState(0);
  /**
   * Casting: one grid of everyone; picking an agency in the sidebar narrows it
   * to all of that agency's boards ("LA Models — Female" and "LA Models — Male"
   * are one line, "LA Models"). Men / Women / Kids then narrow it further.
   */
  const [agency, setAgency] = useState<string | null>(null);
  /** Casting: Men / Women / Kids, on top of whichever filter is on. */
  const [who, setWho] = useState<'all' | TalentGroup>('all');
  useNoZoom();
  /** A curated link (/c/<token>): its sections, no sidebar, no filters. */
  const curatedLink = base.startsWith('/api/c/');
  /** Final selects: everywhere but view-only and curated links. */
  const finalsOn = !viewOnly && !curatedLink;
  const [initialView] = useState(() => (viewOnly || curatedLink ? { filter: { kind: 'all' } as Filter, stats: false } : viewFromUrl()));
  const [arrival] = useState(() => {
    const q = new URLSearchParams(location.search);
    return { shared: q.get('shared') === '1', album: q.get('album') };
  });
  const [shareNote, setShareNote] = useState(arrival.shared && !admin);
  const [mode, setMode] = useState<Mode>(initialView.stats ? 'stats' : 'browse');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [filter, setFilter] = useState<Filter>(initialView.filter);
  const restored = useRef(false);
  const holdUpload = useRef(false);
  /** An upload under way, or finished with failures; it carries on while you look at something else. */
  const [upload, setUpload] = useState<Progress | null>(null);
  const uploading = !!upload && upload.phase !== 'done';
  const uploadFailed = upload?.phase === 'done' ? upload.failedFiles.length + upload.left.length : 0;
  const [sharing, setSharing] = useState<string | null>(null);
  const [dl, setDl] = useState<{ done: number; total: number; label: string; error?: string; doneText?: string } | null>(null);
  const [sheetResolved, setSheetResolved] = useState(false);
  const dlAbort = useRef<AbortController | null>(null);
  /** Phones: the sidebar lives behind this full-screen menu. */
  const [menuOpen, setMenuOpen] = useState(false);
  /** Owner: the Share & export window. */
  const [shareOpen, setShareOpen] = useState(false);
  /** Owner, casting: the photo whose details are being edited. */
  const [editing, setEditing] = useState<GalleryImg | null>(null);
  /** Casting: narrow the view to names containing this. */
  const [query, setQuery] = useState('');
  const [editingBrief, setEditingBrief] = useState<string | null>(null);
  const sectionRefs = useRef<Array<HTMLElement | null>>([]);

  const viewOpened = useRef(false);

  const {
    data, setData, images, setImages, imagesRef, selectedBy, loadGallery, loadError, retry,
    toast, setToast, showToast, needName, nameAsk, setNameAsk, cancelName,
    notesApi, onNotesChanged, toggle, sendFinals, deleteImage,
  } = useGalleryData({
    base, admin, viewOnly, finalsOn,
    onLoad: (d) => {
      if (d.curated) document.title = d.curated.title ? `${d.curated.title} · ${d.project.name}` : d.project.name;
      if (viewOnly) {
        document.title = `${d.view?.finals ? 'Final selects' : 'Selects'} · ${d.project.name}`;
        // First load only: open on the selects the link was made for.
        if (!viewOpened.current) {
          viewOpened.current = true;
          setFilter(d.view?.finals ? { kind: 'all' } : d.view?.person ? { kind: 'reviewer', id: d.view.person } : { kind: 'any' });
        }
      }
      // An empty project has nothing to browse — go straight to adding photos.
      // Only the owner is sent to the uploader when there's nothing to show.
      // After an upload with failures, stay put: leaving would throw away the list of
      // what failed and the button that retries it.
      setMode((m) => (d.rows.length === 0 && admin ? 'upload' : m === 'upload' && !holdUpload.current ? 'browse' : m));
    },
  });

  // A saved ?person= link for someone since removed or hidden: fall back to everything.
  useEffect(() => {
    if (data && filter.kind === 'reviewer' && !data.reviewers.some((r) => r.id === filter.id)) {
      setFilter({ kind: 'all' });
    }
  }, [data, filter]);

  useEffect(() => {
    if (mode === 'upload' || viewOnly || curatedLink) return;
    const query = viewToQuery(filter, mode === 'stats');
    if (location.search !== query) history.replaceState(history.state, '', location.pathname + query);
  }, [filter, mode, viewOnly, curatedLink]);

  // Remember scroll position per view, and put it back after a refresh. The
  // grids size themselves after first render, so retry until the page is tall
  // enough to scroll to the saved spot.
  useEffect(() => {
    let t = 0;
    const save = () => {
      clearTimeout(t);
      t = window.setTimeout(() => {
        try { sessionStorage.setItem(scrollKey(), String(Math.round(window.scrollY))); } catch { /* private mode */ }
      }, 150);
    };
    window.addEventListener('scroll', save, { passive: true });
    return () => { window.removeEventListener('scroll', save); clearTimeout(t); };
  }, []);

  useEffect(() => {
    if (restored.current || !data || images.length === 0 || !arrival.album) return;
    const i = data.albums.findIndex((a) => a.slug === arrival.album);
    if (i < 0) return;
    restored.current = true;
    if (data.project.kind === 'casting') { setAgency(agencyLabel(data.albums[i]!.name)); return; }
    let tries = 0;
    const land = () => {
      const el = sectionRefs.current[i];
      if (el && el.getBoundingClientRect().height > 0) {
        el.scrollIntoView({ block: 'start' });
        // Let the sidebar highlight catch up with where we landed.
        window.dispatchEvent(new Event('scroll'));
      } else if (tries++ < 20) setTimeout(land, 50);
    };
    setTimeout(land, 0);
  }, [data, images.length, arrival.album]);

  // Browsing away from what was shared retires the note.
  useEffect(() => {
    if (JSON.stringify(filter) !== JSON.stringify(initialView.filter)) setShareNote(false);
  }, [filter, initialView.filter]);

  useEffect(() => {
    if (restored.current || images.length === 0 || mode !== 'browse') return;
    restored.current = true;
    let target = 0;
    try { target = Number(sessionStorage.getItem(scrollKey()) ?? 0); } catch { /* private mode */ }
    if (!target) return;
    let tries = 0;
    const attempt = () => {
      if (document.documentElement.scrollHeight >= target + window.innerHeight || tries++ > 20) {
        window.scrollTo(0, target);
      } else {
        setTimeout(attempt, 50);
      }
    };
    setTimeout(attempt, 0);
  }, [images.length, mode]);

  /** Several tiles picked with ⌘- or shift-click, to drag or act on together. */
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const pickAnchor = useRef<string | null>(null);
  useEffect(() => { setPicked(new Set()); pickAnchor.current = null; }, [filter, mode, agency, who, query]);
  useEffect(() => {
    if (!picked.size || openIndex !== null) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPicked(new Set()); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [picked.size, openIndex]);
  /** Dragging: what goes, and whether it's over the drop area. */
  const dragIds = useRef<string[] | null>(null);
  const [dragCount, setDragCount] = useState(0);
  const [dropOver, setDropOver] = useState(false);
  const endDrag = useCallback(() => { dragIds.current = null; setDragCount(0); setDropOver(false); }, []);

  const startZipRef = useRef<() => Promise<void>>(async () => {});

  const casting = data?.project.kind === 'casting';

  // ---- casting: one tile per model ----
  /**
   * Which model a photo is of. By name across the whole casting: someone on two
   * boards (an agency's and "Client requests", say) is one person, one tile.
   */
  const personKey = (img: GalleryImg) => {
    const name = talentGroupName(img.name, img.filename);
    return name ? `name:${name}` : `photo:${img.id}`;
  };
  /** Every photo of each model, whatever the filter: opening a model shows them all. */
  const peopleByKey = useMemo(() => {
    if (!casting) return null;
    const m = new Map<string, GalleryImg[]>();
    for (const img of images) {
      const k = personKey(img);
      (m.get(k) ?? m.set(k, []).get(k)!).push(img);
    }
    return m;
  }, [casting, images]);

  /** Each person's group: one set on them, else what their board's name says. */
  const groupByPerson = useMemo(() => {
    const m = new Map<string, TalentGroup | null>();
    if (!peopleByKey || !data) return m;
    for (const [k, members] of peopleByKey) {
      m.set(k, members.find((x) => x.group)?.group
        ?? members.map((x) => groupFromBoard(data.albums[x.album]?.name)).find(Boolean) ?? null);
    }
    return m;
  }, [peopleByKey, data]);
  const groupOf = (img: GalleryImg) => groupByPerson.get(personKey(img)) ?? null;
  const inWho = (img: GalleryImg) => who === 'all' || !casting || groupOf(img) === who;

  /**
   * What a select is a vote for: a photo in a shoot, a model in a casting (any
   * of their photos). Filters and counts work in these units, so the grid
   * and the numbers beside it always agree.
   */
  const unitOf = (img: GalleryImg) => (casting ? personKey(img) : img.id);
  const unitPicks = useMemo(() => {
    const byId = new Map(images.map((img) => [img.id, img]));
    const perReviewer: Record<string, string[]> = {};
    const pickers = new Map<string, Set<string>>();
    for (const [rid, ids] of Object.entries(selectedBy)) {
      const units = new Set<string>();
      for (const id of ids) {
        const img = byId.get(id);
        if (img) units.add(unitOf(img));
      }
      perReviewer[rid] = [...units];
      for (const u of units) (pickers.get(u) ?? pickers.set(u, new Set()).get(u)!).add(rid);
    }
    return { perReviewer, pickers };
  }, [images, selectedBy, casting]);
  const unitCount = peopleByKey ? peopleByKey.size : images.length;
  const pickerCount = (img: GalleryImg) => (casting ? unitPicks.pickers.get(unitOf(img))?.size ?? 0 : img.selects);
  /** How many tiles a set of photos makes: models in a casting, photos in a shoot. */
  const countUnits = (list: GalleryImg[]) => (casting ? new Set(list.map(unitOf)).size : list.length);

  const byFilter = useMemo(() => {
    switch (filter.kind) {
      case 'mine': return images.filter((i) => i.mine);
      case 'any': return images.filter((i) => pickerCount(i) > 0);
      case 'final': return images.filter((i) => i.final);
      case 'notes': return images.filter((i) => (i.notes ?? 0) > 0);
      case 'dup': return images.filter((i) => i.dup);
      case 'reviewer': {
        const ids = new Set(selectedBy[filter.id] ?? []);
        return images.filter((i) => ids.has(i.id));
      }
      default: return images;
    }
  }, [images, filter, selectedBy, unitPicks]);

  /** Casting: the agencies, in board order, each with the boards it covers. */
  const agencies = useMemo(() => {
    const m = new Map<string, number[]>();
    (data?.albums ?? []).forEach((a, i) => {
      const k = agencyLabel(a.name) ?? a.name;
      (m.get(k) ?? m.set(k, []).get(k)!).push(i);
    });
    return [...m].map(([label, albums]) => ({ label, albums }));
  }, [data?.albums]);
  const agencyAlbums = useMemo(
    () => (agency === null ? null : new Set(agencies.find((a) => a.label === agency)?.albums ?? [])),
    [agency, agencies],
  );

  // Casting: the name search narrows whatever filter is on.
  // A casting is one grid of everyone, A to Z (the agency shows by each name),
  // optionally narrowed to one agency's board from the sidebar.
  /** Curated link: each photo's place on the page — section by section, people in the link's order. */
  const curatedRank = useMemo(() => {
    const m = new Map<string, { section: number; at: number }>();
    data?.curated?.sections.forEach((s, section) => s.ids.forEach((id, at) => m.set(id, { section, at })));
    return data?.curated ? m : null;
  }, [data?.curated]);
  const visible = useMemo(() => {
    if (curatedRank) {
      const rank = (i: GalleryImg) => curatedRank.get(i.id) ?? { section: Infinity, at: 0 };
      return byFilter.filter((i) => curatedRank.has(i.id))
        .sort((a, b) => rank(a).section - rank(b).section || rank(a).at - rank(b).at);
    }
    if (!casting) return byFilter;
    const q = query.trim().toLowerCase();
    let list = agencyAlbums === null ? byFilter : byFilter.filter((i) => agencyAlbums.has(i.album));
    if (who !== 'all') list = list.filter(inWho);
    if (q) list = list.filter((i) => talentName(i).toLowerCase().includes(q));
    const name = (i: GalleryImg) => talentGroupName(i.name, i.filename) ?? talentName(i);
    return [...list].sort((a, b) => name(a).localeCompare(name(b), undefined, { sensitivity: 'base' }) || a.album - b.album);
  }, [byFilter, casting, query, agencyAlbums, who, groupByPerson, curatedRank]);

  /**
   * What full screen steps through. A shoot: the photos on screen. A casting:
   * each model on screen with all of their photos together, so the arrows go
   * through one model's photos and then on to the next model.
   */
  const liveList = useMemo(() => {
    if (!peopleByKey) return visible;
    const seen = new Set<string>();
    const out: GalleryImg[] = [];
    for (const img of visible) {
      const k = personKey(img);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(...peopleByKey.get(k)!);
    }
    return out;
  }, [visible, peopleByKey]);
  liveListRef.current = liveList;
  // While full screen is open its set stays put: unselecting under "My selects"
  // (or Final selects…) keeps the photo on screen instead of skipping it, or
  // closing the viewer if it was the last. Filters apply again on close.
  const byId = useMemo(() => new Map(images.map((img) => [img.id, img])), [images]);
  const viewerList = useMemo(
    () => (frozenIds ? frozenIds.flatMap((id) => byId.get(id) ?? []) : liveList),
    [frozenIds, byId, liveList],
  );

  const byAlbum = useMemo(() => {
    const groups = new Map<number, GalleryImg[]>();
    for (const img of visible) {
      const list = groups.get(img.album);
      if (list) list.push(img);
      else groups.set(img.album, [img]);
    }
    return groups;
  }, [visible]);

  /** Reviewer ids that picked each frame; follows your own clicks instantly. */
  const pickersByImage = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const [rid, ids] of Object.entries(selectedBy)) {
      for (const id of ids) (m.get(id) ?? m.set(id, []).get(id)!).push(rid);
    }
    return m;
  }, [selectedBy]);

  const albumTotals = useMemo(() => {
    const m = new Map<number, { n: number; mine: number }>();
    // A casting counts people (a model with three photos is one), a shoot counts photos.
    const seen = new Map<string, boolean>();
    for (const img of images) {
      const t = m.get(img.album) ?? { n: 0, mine: 0 };
      if (casting) {
        // Per board: someone on two boards counts on each.
        const k = `${img.album}:${personKey(img)}`;
        const had = seen.get(k);
        if (had === undefined) { t.n++; if (img.mine) t.mine++; }
        else if (!had && img.mine) t.mine++;
        seen.set(k, !!had || !!img.mine);
      } else {
        t.n++;
        if (img.mine) t.mine++;
      }
      m.set(img.album, t);
    }
    return m;
  }, [images, casting]);

  const indexOf = useMemo(() => {
    const m = new Map<string, number>();
    viewerList.forEach((img, i) => m.set(img.id, i));
    return m;
  }, [viewerList]);

  /**
   * A casting album's tiles: one per model, showing their first photo, with
   * hearts and notes summed across all their photos.
   */
  const tilesFor = (list: GalleryImg[]): GalleryImg[] => {
    if (!peopleByKey) return list;
    const seen = new Set<string>();
    const tiles: GalleryImg[] = [];
    for (const img of list) {
      const k = personKey(img);
      if (seen.has(k)) continue;
      seen.add(k);
      const members = peopleByKey.get(k)!;
      if (members.length === 1) { tiles.push(img); continue; }
      const pickers = new Set(members.flatMap((m) => pickersByImage.get(m.id) ?? []));
      tiles.push({
        ...members[0]!,
        count: members.length,
        mine: members.some((m) => m.mine),
        final: members.some((m) => m.final),
        selects: pickers.size,
        notes: members.reduce((n, m) => n + (m.notes ?? 0), 0),
        notesOpen: members.reduce((n, m) => n + (m.notesOpen ?? 0), 0),
      });
    }
    return tiles;
  };

  /** The heart on a model's tile: on if you've picked any of their photos; off clears them all. */
  const toggleTile = (id: string) => {
    const img = images.find((x) => x.id === id);
    const members = img && peopleByKey ? peopleByKey.get(personKey(img)) ?? [img] : null;
    if (!members || members.length < 2) { toggle(id); return; }
    const mine = members.filter((m) => m.mine);
    if (mine.length) mine.forEach((m) => toggle(m.id));
    else toggle(members[0]!.id);
  };

  /**
   * Final selects by tile. In a casting a tile is a person: they're in if any
   * of their photos is, and adding one that's already in does nothing.
   * perPhoto (full screen) works on the one photo instead.
   */
  const unitWord = (n: number, perPhoto: boolean) =>
    casting && !perPhoto ? `${num(n)} ${n === 1 ? 'person' : 'people'}` : `${num(n)} ${n === 1 ? 'photo' : 'photos'}`;
  const finalUnits = (ids: string[], perPhoto: boolean) => {
    const now = new Map(imagesRef.current.map((i) => [i.id, i]));
    const seen = new Set<string>();
    const out: GalleryImg[][] = [];
    for (const id of ids) {
      const img = now.get(id);
      if (!img) continue;
      const k = casting && !perPhoto ? personKey(img) : img.id;
      if (seen.has(k)) continue;
      seen.add(k);
      const members = casting && !perPhoto ? (peopleByKey?.get(k) ?? [img]).map((m) => now.get(m.id) ?? m) : [img];
      out.push(members.includes(img) ? members : [img, ...members.filter((m) => m.id !== img.id)]);
    }
    return out;
  };
  const addFinals = (ids: string[], perPhoto = false) => needName('to build Final selects', () => {
    const units = finalUnits(ids, perPhoto);
    const fresh = units.filter((u) => !u.some((m) => m.final));
    const already = units.length - fresh.length;
    if (!fresh.length) {
      showToast(already === 1 ? 'Already in Final selects' : `All ${already} are already in Final selects`);
      return;
    }
    const add = fresh.map((u) => u[0]!.id);
    sendFinals(add, true);
    showToast(
      `Added ${unitWord(add.length, perPhoto)} to Final selects${already ? ` · ${already} already in` : ''}`,
      () => { sendFinals(add, false); showToast('Undone'); },
    );
  });
  const removeFinals = (ids: string[], perPhoto = false) => needName('to build Final selects', () => {
    const out: string[] = [];
    let units = 0;
    const lockedBy: Array<string | null> = [];
    for (const u of finalUnits(ids, perPhoto)) {
      const inFinal = u.filter((m) => m.final);
      if (!inFinal.length) continue;
      const ok = inFinal.filter((m) => admin || m.finalMine);
      const locked = inFinal.find((m) => !(admin || m.finalMine));
      if (locked) lockedBy.push(locked.finalBy ?? null);
      if (ok.length) { out.push(...ok.map((m) => m.id)); units++; }
    }
    if (!out.length) {
      if (lockedBy.length === 1) showToast(`Added by ${lockedBy[0] ?? 'someone else'} — only they or the project owner can take it out`);
      else if (lockedBy.length > 1) showToast('Added by others — only they or the project owner can take those out');
      return;
    }
    const taken = { rows: [] as RemovedFinal[], was: new Map<string, FinalState>() };
    sendFinals(out, false, taken);
    showToast(
      `Took ${unitWord(units, perPhoto)} out of Final selects${lockedBy.length ? ` · ${lockedBy.length} added by others stay` : ''}`,
      () => { sendFinals(out, true, taken); showToast('Undone'); },
    );
  });
  /** The ✓ Final on a tile: in or out. */
  const toggleFinalTile = (id: string) => {
    const [u] = finalUnits([id], false);
    if (!u) return;
    if (u.some((m) => m.final)) removeFinals([id]); else addFinals([id]);
  };
  /** Full screen (button or F): this one photo. */
  const toggleFinalPhoto = (id: string) => {
    const img = imagesRef.current.find((x) => x.id === id);
    if (!img) return;
    if (img.final) removeFinals([id], true); else addFinals([id], true);
  };
  const toggleFinalPhotoRef = useRef(toggleFinalPhoto);
  toggleFinalPhotoRef.current = toggleFinalPhoto;

  /** Tiles in screen order, for shift-click runs. */
  const tileOrder = () => tilesFor(visible).map((i) => i.id);
  const pickedTiles = picked.size ? tilesFor(visible).filter((t) => picked.has(t.id)) : [];
  const pickedInOrder = () => pickedTiles.map((t) => t.id);
  const onPick = (id: string, range: boolean) => {
    const order = tileOrder();
    const a = pickAnchor.current ? order.indexOf(pickAnchor.current) : -1;
    const b = order.indexOf(id);
    setPicked((cur) => {
      const next = new Set(cur);
      if (range && a >= 0 && b >= 0) {
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) next.add(order[i]!);
      } else if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    if (!range || a < 0) pickAnchor.current = id;
  };
  const onDragTile = (img: Img, e: React.DragEvent, thumb: HTMLImageElement | null) => {
    const ids = picked.has(img.id) ? pickedInOrder() : [img.id];
    dragIds.current = ids;
    // Firefox won't start a drag without data.
    e.dataTransfer.setData('text/plain', ids.length === 1 ? img.filename : `${ids.length} photos`);
    e.dataTransfer.effectAllowed = 'copy';
    dragGhost(e, thumb, ids.length);
    // Changing the page during dragstart can cancel the drag in Chrome: show the drop area a moment later.
    setTimeout(() => { if (dragIds.current === ids) setDragCount(ids.length); }, 0);
  };

  // Keep the viewer on a real frame when the set under it shrinks (a delete).
  useEffect(() => {
    if (openIndex === null) return;
    if (viewerList.length === 0) closeViewer();
    else if (openIndex > viewerList.length - 1) setOpenIndex(viewerList.length - 1);
  }, [viewerList.length, openIndex, closeViewer]);

  // Closing full screen puts the keyboard on the photo you were at, not back at the top of the page.
  const lastOpen = useRef<GalleryImg | null>(null);
  useEffect(() => {
    if (openIndex !== null) { lastOpen.current = (viewerList[openIndex] as GalleryImg | undefined) ?? lastOpen.current; return; }
    const img = lastOpen.current;
    lastOpen.current = null;
    if (!img) return;
    // In a casting the tile is the person's, under one of their photos.
    const ids = [img.id, ...(peopleByKey?.get(personKey(img)) ?? []).map((x) => x.id)];
    const tile = ids.map((id) => document.querySelector<HTMLElement>(`[data-tile="${id}"]`)).find(Boolean);
    tile?.focus({ preventScroll: true });
  }, [openIndex, viewerList]);

  // Highlight whichever album heading is nearest the top of the viewport.
  useEffect(() => {
    const onScroll = () => {
      let best = 0;
      sectionRefs.current.forEach((el, i) => {
        if (el && el.getBoundingClientRect().top <= 120) best = i;
      });
      setActiveAlbum(best);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [data]);

  // Space selects the frame on screen, F puts it in Final selects: a pass never needs the mouse.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (openIndex === null || viewOnly) return;
      // Typing a note: those keys are letters, not shortcuts.
      if ((e.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      if (e.key === ' ') {
        // Never also press whatever button has focus (a gallery button behind
        // the viewer, or the viewer's own Select, which would undo the toggle).
        if (document.activeElement instanceof HTMLButtonElement) document.activeElement.blur();
        e.preventDefault();
        if (e.repeat) return; // holding the key mustn't flicker the select
        const img = viewerList[openIndex];
        if (img) void toggle(img.id);
      } else if (e.key.toLowerCase() === 'f' && !e.metaKey && !e.ctrlKey && !e.altKey && finalsOn) {
        if (document.activeElement instanceof HTMLButtonElement) document.activeElement.blur();
        e.preventDefault();
        if (e.repeat) return;
        const img = viewerList[openIndex];
        if (img) toggleFinalPhotoRef.current(img.id);
      }
    };
    // Browsers press a focused button on Space's release; cancel that too.
    const onKeyUp = (e: KeyboardEvent) => {
      if (openIndex !== null && e.key === ' ' && !(e.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"], .sheet, [role="menu"]')) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onKeyUp); };
  }, [openIndex, viewerList, toggle, viewOnly, finalsOn]);

  if (!data) {
    return (
      <div className="wrap">
        <p className="sub">{loadError || 'Loading…'}</p>
        {loadError.startsWith('Could not') && <p><button onClick={retry}>Try again</button></p>}
        {loadError && onBack && <button className="ghost" onClick={onBack}>← Projects</button>}
      </div>
    );
  }

  // In a casting a person's count is models picked, not photos.
  const picksOf = (rid: string) => (casting ? unitPicks.perReviewer[rid]?.length : selectedBy[rid]?.length) ?? 0;
  const reviewers = data.reviewers.map((r) => ({ ...r, count: picksOf(r.id) }));
  const nameOf = (id: string) => reviewers.find((r) => r.id === id)?.name;
  /** Who picked a tile (in a casting, any photo of the person): you first, then in the order they joined. */
  const pickerInfo = new Map(data.reviewers.map((r, i) => [r.id, { name: r.name, initials: initialsOf(r.name), me: r.isMe, order: r.isMe ? -1 : i }]));
  const pickersOf = (img: Img): Picker[] => {
    const members: Img[] = casting && peopleByKey ? peopleByKey.get(personKey(img as GalleryImg)) ?? [img] : [img];
    const ids = new Set(members.flatMap((m) => pickersByImage.get(m.id) ?? []));
    return [...ids].flatMap((id) => pickerInfo.get(id) ?? []).sort((x, y) => x.order - y.order)
      .map(({ name, initials, me }) => ({ name, initials, me }));
  };
  const people = reviewers.filter((r) => r.count > 0);
  // The counts follow Men / Women / Kids, so "My selects 12" is what shows.
  const mineCount = countUnits(images.filter((i) => i.mine && inWho(i)));
  const anyCount = countUnits(images.filter((i) => pickerCount(i) > 0 && inWho(i)));
  const unitFinals = new Set(images.filter((i) => i.final).map(unitOf));
  const finalCount = countUnits(images.filter((i) => i.final && inWho(i)));
  const notesCount = countUnits(images.filter((i) => (i.notes ?? 0) > 0 && inWho(i)));
  // Men / Women / Kids counts follow the agency picked in the sidebar.
  const whoCount = (g: TalentGroup) => [...groupByPerson].filter(([k, x]) => x === g
    && (agencyAlbums === null || (peopleByKey?.get(k) ?? []).some((m) => agencyAlbums.has(m.album)))).length;
  const allTalentCount = who === 'all' || !casting ? unitCount : whoCount(who);
  const dupCount = images.filter((i) => i.dup).length;

  /** A casting narrowed to an agency, a group or a name: the shortlist holds just those people. */
  const narrowed = casting && (agency !== null || who !== 'all' || !!query.trim());
  const inExport = (i: GalleryImg) => inWho(i) && (agencyAlbums === null || agencyAlbums.has(i.album))
    && (!query.trim() || talentName(i).toLowerCase().includes(query.trim().toLowerCase()));
  const exportPool = narrowed ? images.filter(inExport) : images;
  /** What the download control acts on, as a phrase: "all photos", "Alice's selects". */
  const downloadPhrase = filterName(filter, nameOf);
  /** A client's view-only link to Final selects: nothing but those photos. */
  const finalsLink = !!data.view?.finals;
  const canDownload = !viewOnly && (admin || data.project.allowDownloads);

  const busy = !!dl && !dl.error && dl.done < dl.total;
  const startZip = async () => {
    if (busy) return;
    const items = visible.map((img) => ({
      filename: img.filename, preview: img.preview, album: data.albums[img.album]?.name ?? 'Photos',
    }));
    const size = estimate(items.length);
    if (size.parts > 1 && !window.confirm(
      `Download ${num(items.length)} photos?\n\nThat's about ${size.gb < 10 ? size.gb.toFixed(1) : Math.round(size.gb)} GB, saved as around ${size.parts} ZIP files one after another. ` +
      `Keep this tab open until it finishes. If your browser asks to allow several downloads, allow it.`,
    )) return;
    const controller = new AbortController();
    dlAbort.current = controller;
    setDl({ done: 0, total: items.length, label: downloadPhrase });
    try {
      const parts = await downloadZip(items, `${data.project.name} - ${filterName(filter, nameOf, true)}`,
        (done, total) => setDl((d) => d && { ...d, done, total }), controller.signal);
      setDl((d) => d && { ...d, done: d.total, ...(parts > 1 ? { doneText: `Downloaded ${num(items.length)} photos in ${parts} ZIP files` } : {}) });
      setTimeout(() => setDl((d) => (d && d.done >= d.total && !d.error ? null : d)), 2500);
    } catch (err) {
      if ((err as Error).name === 'AbortError') setDl(null);
      else setDl((d) => d && { ...d, error: (err as Error).message });
    }
  };

  /** Owner, casting: name, portfolio link, features and group for one photo. */
  const saveDetails = async (img: GalleryImg, { name, link, info, group }: Details) => {
    await api(`/api/admin/images/${img.id}/details`, {
      method: 'POST', body: JSON.stringify({ name, link, info, group }),
    });
    const patch = { name: name.trim() || null, link: link.trim() || null, info: info.trim() || null };
    // The group is the person's: every photo with the same name gets it.
    const sameName = (x: GalleryImg) => x.id === img.id || (!!patch.name && talentGroupName(x.name, x.filename) === patch.name.toLowerCase());
    const apply = (list: GalleryImg[]) => list.map((x) => (x.id === img.id ? { ...x, ...patch, group } : sameName(x) ? { ...x, group } : x));
    imagesRef.current = apply(imagesRef.current);
    setImages(apply);
  };

  /** Owner: the retouch sheet for the photos with notes in the current view. */
  const sheetFrames = visible.filter((i) => (i.notes ?? 0) > 0 && (sheetResolved || (i.notesOpen ?? 0) > 0));
  const startSheet = async (format: 'pdf' | 'zip') => {
    if (busy) return;
    const controller = new AbortController();
    dlAbort.current = controller;
    setDl({ done: 0, total: sheetFrames.length, label: 'retouch sheet' });
    try {
      // Loaded on demand: the PDF library is big and most visits never need it.
      const [{ makeRetouchSheet }, { notes }] = await Promise.all([
        import('./retouchSheet'),
        api<{ notes: ProjectNote[] }>(`/api/admin/projects/${data.project.id}/notes`),
      ]);
      const n = await makeRetouchSheet({
        format,
        project: data.project.name,
        frames: sheetFrames.map((i) => ({ id: i.id, filename: i.filename, preview: i.preview, album: data.albums[i.album]?.name ?? 'Photos' })),
        notes,
        includeResolved: sheetResolved,
        onProgress: (done, total) => setDl((d) => d && { ...d, done, total }),
        signal: controller.signal,
      });
      setDl((d) => d && { ...d, done: d.total, doneText: `Retouch sheet ready · ${n} ${n === 1 ? 'photo' : 'photos'}` });
      setTimeout(() => setDl((d) => (d && d.done >= d.total && !d.error ? null : d)), 3000);
    } catch (err) {
      if ((err as Error).name === 'AbortError') setDl(null);
      else setDl((d) => d && { ...d, error: (err as Error).message });
    }
  };

  startZipRef.current = startZip;
  const startZipNamed = () => needName('to download photos', () => void startZipRef.current());

  const downloadFrame = (img: { filename: string; preview: string }) => needName('to download photos', () => {
    downloadOne(img).catch((err) =>
      setDl({ done: 0, total: 1, label: img.filename, error: (err as Error).message }));
  });

  const downloadButton = canDownload && mode === 'browse' && visible.length > 0 ? (
    <button className="ghost download-btn closes-menu" onClick={() => { setShareOpen(false); startZipNamed(); }} disabled={busy}>
      <DownloadIcon />
      <span className="side-name">Download {downloadPhrase}</span>
      <span className="meta">{num(visible.length)}</span>
    </button>
  ) : null;

  /** For the person who opened a shared link: what they were sent. */
  const sharedLabel = (() => {
    if (!shareNote) return null;
    if (arrival.album) return data.albums.find((a) => a.slug === arrival.album)?.name ?? null;
    const f = initialView.filter;
    if (f.kind === 'reviewer' && !nameOf(f.id)) return null;
    if (f.kind === 'reviewer' || f.kind === 'any' || f.kind === 'final') return filterName(f, nameOf, true);
    return null;
  })();

  const viewLabel =
    mode === 'stats' ? 'People & stats'
      : mode === 'upload' ? 'Add photos'
        : filter.kind === 'notes' ? 'Notes'
          : filter.kind === 'reviewer' ? nameOf(filter.id) ?? 'Selects'
            : filter.kind === 'all' && casting ? 'All talent' : filterName(filter, nameOf, true);
  const viewCount = mode === 'browse' ? countUnits(visible) : null;

  /** Copy link, private link and delete for one album, behind a ⋯ (an album's header, or the agency picked in a casting). */
  const albumActions = (album: GalleryData['albums'][number], i: number) => (
    <Menu label={`${album.name}: links and delete`}>
      {(close) => (
        <>
          {data.project.slug && (
            <CopyItem url={`${location.origin}/p/${data.project.slug}?album=${album.slug}&shared=1`} hint="The whole project, opened at this album" close={close} />
          )}
          <button role="menuitem" onClick={() => { close(); setSharing(sharing === album.id ? null : album.id); }}>
            {sharing === album.id ? 'Hide private link' : 'Private link'}
            <span className="meta">This album only, with its own password if you like</span>
          </button>
          <button role="menuitem" className="danger" onClick={async () => {
            close();
            const n = images.filter((x) => x.album === i).length;
            if (!window.confirm(`Delete album "${album.name}" and its ${num(n)} ${n === 1 ? 'photo' : 'photos'}, with their selects and notes? This cannot be undone.`)) return;
            if (!(await attempt('delete the album', () => api(`/api/admin/albums/${album.id}`, { method: 'DELETE' })))) return;
            setAgency(null);
            void loadGallery();
          }}>Delete album</button>
        </>
      )}
    </Menu>
  );

  /** Who's reviewing (or "a guest"), with the way to change it. */
  const whoLine = data.me.id ? (
    <p className="meta" style={{ margin: 0 }}>
      Reviewing as {data.me.name} ·{' '}
      <button className="text-btn" onClick={async () => {
        try {
          await api(`${base}/leave`, { method: 'POST' });
          location.reload();
        } catch {
          window.alert("Couldn't sign you out. Check your connection and try again.");
        }
      }}>not you?</button>
    </p>
  ) : (
    <p className="meta" style={{ margin: 0 }}>
      Viewing as a guest ·{' '}
      <button className="text-btn" onClick={() => needName('so your hearts and notes are yours', () => {})}>
        add your name
      </button>
    </p>
  );
  const curated = data.curated ?? null;

  return (
    <div
      className={`gallery${canDownload ? '' : ' no-save'}${curated ? ' curated' : ''}`}
      onContextMenu={canDownload ? undefined : (e) => {
        if ((e.target as HTMLElement).tagName === 'IMG') e.preventDefault();
      }}
    >
      {curated ? (
        <header className="curated-top">
          <Logo width={112} />
          <div className="curated-title">
            <h1>{data.project.name}</h1>
            {curated.title && <p className="meta">{curated.title}</p>}
          </div>
          <div className="curated-who">
            {whoLine}
          </div>
        </header>
      ) : <>
      <div className="mobile-bar">
        <Logo width={112} />
        <button className="mobile-menu" aria-expanded={menuOpen} aria-label={`Menu: ${viewLabel}`}
          onClick={() => setMenuOpen(true)}>
          <span className="mobile-menu-label">{viewLabel}</span>
          {viewCount !== null && <span className="meta">{num(viewCount)}</span>}
          <ListIcon />
        </button>
      </div>

      <Sidebar
        {...{
          data, images, admin, viewOnly, casting, finalsOn, finalsLink, whoLine,
          menuOpen, setMenuOpen, mode, setMode, filter, setFilter, agency, setAgency, query, setQuery,
          people, agencies, personKey, albumTotals, activeAlbum, sectionRefs,
          upload, uploading, uploadFailed, downloadButton, onBack, loadGallery,
        }}
        counts={{ all: allTalentCount, mine: mineCount, any: anyCount, final: finalCount, notes: notesCount, dup: dupCount }}
        onShare={() => setShareOpen(true)}
      />
      </>}

      <main className="main">
        {/* Stays in place, out of sight, while an upload runs: it must survive a look at the photos. */}
        {(mode === 'upload' || uploading || uploadFailed > 0) && (
          <div style={{ maxWidth: 600 }} hidden={mode !== 'upload'}>
            <h3 style={{ fontSize: 'var(--t-m)', fontWeight: 500, margin: '8px 0 16px' }}>Add photos</h3>
            <Uploader
              projectId={data.project.id}
              projectName={data.project.name}
              previewEdge={data.project.previewEdge}
              onProgress={setUpload}
              onDone={(missing, stopped) => {
                holdUpload.current = missing > 0;
                if (modeRef.current !== 'upload') {
                  showToast(missing === 0 ? 'Upload finished'
                    : stopped ? `Upload stopped · ${num(missing)} not uploaded` : `Upload finished · ${num(missing)} didn't make it`);
                }
                void loadGallery();
              }}
            />
          </div>
        )}

        {mode === 'stats' && (
          <Stats
            albums={data.albums}
            images={images}
            reviewers={reviewers}
            unitOf={(img) => unitOf(img as GalleryImg)}
            pickersOf={(u) => unitPicks.pickers.get(u)}
            finalUnits={new Set(images.filter((i) => i.final).map(unitOf))}
            casting={casting}
            onHide={async (id, hidden) => {
              if (await attempt(hidden ? 'hide them' : 'show them', () =>
                api(`/api/admin/reviewers/${id}/hidden`, { method: 'POST', body: JSON.stringify({ hidden }) }))) void loadGallery();
            }}
            onRemove={async (r) => {
              const ok = window.confirm(
                `Remove ${r.name}?\n\nTheir ${r.count} ${r.count === 1 ? 'select is' : 'selects are'} deleted permanently, along with their notes. ` +
                `If they open the link again they start from scratch — to keep them out, change the password in Share & export, Project settings.` +
                (data.followed?.[r.id] ? `\n\nClient pages that show their selects will be left empty: ${data.followed[r.id]!.join(', ')}.` : ''),
              );
              if (!ok) return;
              if (!(await attempt('remove them', () => api(`/api/admin/reviewers/${r.id}`, { method: 'DELETE' })))) return;
              if (filter.kind === 'reviewer' && filter.id === r.id) setFilter({ kind: 'all' });
              void loadGallery();
            }}
          />
        )}

        {casting && mode === 'browse' && (data.project.brief || admin) && (
          <div className="brief">
            {editingBrief !== null ? (
              <>
                <textarea
                  value={editingBrief}
                  onChange={(e) => setEditingBrief(e.target.value)}
                  placeholder="The casting brief reviewers see: dates, location, rate, usage, what you're looking for."
                  autoFocus
                />
                <button className="text-btn" onClick={async () => {
                  const brief = editingBrief;
                  if (!(await attempt('save the brief', () => api(`/api/admin/projects/${data.project.id}/settings`, {
                    method: 'POST', body: JSON.stringify({ brief }),
                  })))) return;
                  setEditingBrief(null);
                  setData((d) => d && { ...d, project: { ...d.project, brief: brief.trim() || null } });
                }}>Save brief</button>{' '}
                <button className="text-btn" onClick={() => setEditingBrief(null)}>Cancel</button>
              </>
            ) : (
              <>
                {data.project.brief ? <><strong>Brief</strong>{'\n'}{data.project.brief}</> : null}
                {admin && (
                  <>
                    {data.project.brief ? '\n' : null}
                    <button className="text-btn" onClick={() => setEditingBrief(data.project.brief ?? '')}>
                      {data.project.brief ? 'Edit brief' : 'Add a brief'}
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        )}
        {sharedLabel && mode === 'browse' && (
          <div className="share-note">
            <span>Shared with you: <strong>{sharedLabel}</strong></span>
            <button className="text-btn" onClick={() => {
              setShareNote(false);
              setFilter({ kind: 'all' });
              window.scrollTo(0, 0);
            }}>{casting ? 'See everyone' : 'See all photos'}</button>
            <button className="text-btn" aria-label="Dismiss" onClick={() => setShareNote(false)}>×</button>
          </div>
        )}
        {mode === 'browse' && images.length === 0 && !admin && (
          <p className="sub empty">No photos here yet. Check back soon.</p>
        )}
        {mode === 'browse' && filter.kind === 'dup' && visible.length > 0 && (
          <p className="meta" style={{ margin: '4px 0 16px', maxWidth: 640 }}>
            Photos that would match the same RAW in Capture One (e.g. <span className="mono">X.jpg</span> and{' '}
            <span className="mono">X 1.jpg</span>), or the same file uploaded twice. Delete the copy you don't want.
          </p>
        )}
        {mode === 'browse' && visible.length === 0 && images.length > 0 && casting && query.trim() !== '' && (
          <p className="sub empty">
            No one named “{query.trim()}”{filter.kind === 'all' && agency === null && who === 'all' ? '' : ' in this view'}.{' '}
            <button className="text-btn" onClick={() => setQuery('')}>Clear search</button>
          </p>
        )}
        {mode === 'browse' && filter.kind !== 'all' && visible.length === 0 && !(casting && query.trim()) && (
          <p className="sub empty">
            {filter.kind === 'dup' ? 'No duplicates.'
              : filter.kind === 'final' ? (
                <>
                  Nothing in Final selects yet.{' '}
                  <span className="hint-keys">Drag photos onto Final selects in the sidebar, or open a photo and choose Add to Final selects.</span>
                  <span className="hint-touch">Open a photo and choose Add to Final selects.</span>
                </>
              )
              : filter.kind === 'notes' ? 'No notes yet. Open a photo and choose Notes to add one.'
                : 'Nothing selected yet.'}
          </p>
        )}
        {mode === 'browse' && finalsOn && visible.length > 0
          && (filter.kind === 'mine' || filter.kind === 'reviewer' || filter.kind === 'any') && (() => {
          // It belongs to the view, so picking photos never makes it appear (that would
          // push the grid down mid-click). While some are picked it acts on those, not on all.
          const n = pickedTiles.length;
          const tiles = n > 0 ? pickedTiles : tilesFor(visible);
          const out = tiles.filter((t) => !t.final);
          const whose = downloadPhrase;
          return (
            <div className="final-all-row">
              {out.length > 0 ? (
                <button className="final-all" onClick={() => { addFinals(out.map((t) => t.id)); if (n > 0) setPicked(new Set()); }}>
                  <span className="final-dot" aria-hidden="true" />
                  {n > 0 ? `Add ${num(out.length)} highlighted to Final selects`
                    : out.length === tiles.length ? `Add ${whose} (${num(out.length)}) to Final selects`
                      : `Add the ${num(out.length)} of ${whose} not in Final selects yet`}
                </button>
              ) : (
                <span className="meta final-all-done"><span className="final-dot" aria-hidden="true" />
                  {n > 0 ? `All ${num(n)} highlighted are in Final selects` : `All of ${whose} (${num(tiles.length)}) are in Final selects`}
                </span>
              )}
            </div>
          );
        })()}
        {mode === 'browse' && curated && curated.sections.map((sec, n) => {
          const ids = new Set(sec.ids);
          const list = tilesFor(visible.filter((img) => ids.has(img.id)));
          if (list.length === 0) return null;
          return (
            <section key={n}>
              <header className="section-head">
                <h3>{sec.title}</h3>
              </header>
              <Grid
                images={list}
                onOpen={(localIndex) => {
                  const img = list[localIndex];
                  const i = img ? indexOf.get(img.id) : undefined;
                  if (i !== undefined) openViewer(i);
                }}
                onToggle={casting ? toggleTile : toggle}
                pickersOf={pickersOf}
                onDownload={canDownload ? downloadFrame : undefined}
                showNames={false}
                rowHeight={340}
                maxPerRow={4}
                center
                caption={casting ? (img) => ({
                  title: talentName(img),
                  tag: [...new Set((peopleByKey?.get(personKey(img as GalleryImg)) ?? [img as GalleryImg])
                    .map((m) => agencyTag(data.albums[m.album]?.name)))].filter(Boolean).join(', '),
                }) : undefined}
              />
            </section>
          );
        })}
        {curated && downloadButton && <div className="curated-foot">{downloadButton}</div>}
        {mode === 'browse' && casting && !curated && (() => {
          const list = tilesFor(visible);
          const boards = agencyAlbums === null ? [] : [...agencyAlbums];
          const mineHere = list.filter((x) => x.mine).length;
          return (
            <section>
              {GROUPS.some((g) => whoCount(g.key) > 0) && (
                <div className="who-row" role="group" aria-label="Men, women or kids">
                  {([{ key: 'all' as const, label: 'All' }, ...GROUPS.filter((g) => whoCount(g.key) > 0)]).map((g) => (
                    <button
                      key={g.key}
                      className={`who-pill${who === g.key ? ' on' : ''}`}
                      aria-pressed={who === g.key}
                      onClick={() => setWho(g.key)}
                    >
                      {g.label}
                      {g.key !== 'all' && <span className="who-n">{whoCount(g.key)}</span>}
                    </button>
                  ))}
                </div>
              )}
              <header className="section-head">
                <h3>
                  {agency ?? (who === 'all' ? 'Everyone' : GROUPS.find((g) => g.key === who)!.label)}
                  {agency !== null && who !== 'all' && ` · ${GROUPS.find((g) => g.key === who)!.label}`}
                </h3>
                <span className="meta">
                  {num(list.length)} {list.length === 1 ? 'person' : 'people'}
                  {mineHere > 0 && ` · ${num(mineHere)} selected by you`}
                </span>
                {agency !== null ? (
                  <span className="section-actions">
                    <button className="text-btn" onClick={() => setAgency(null)}>Show everyone</button>
                    {admin && boards.length === 1 && albumActions(data.albums[boards[0]!]!, boards[0]!)}
                  </span>
                ) : null}
              </header>
              {/* Owner: an agency with several boards keeps each board's links and delete, one line each. */}
              {admin && boards.length > 1 && (
                <div className="agency-boards">
                  {boards.map((i) => (
                    <div key={data.albums[i]!.id} className="meta">
                      <span>{data.albums[i]!.name}</span>
                      <span className="section-actions">{albumActions(data.albums[i]!, i)}</span>
                    </div>
                  ))}
                </div>
              )}
              {admin && boards.map((i) => data.albums[i]!).filter((album) => sharing === album.id).map((album) => (
                <SharePanel
                  key={album.id}
                  albumId={album.id}
                  state={album}
                  projectHasPassword={!!data.project.hasPassword}
                  onSaved={(st) => setData((d) => d && {
                    ...d,
                    albums: d.albums.map((a) => (a.id === album.id ? { ...a, ...st } : a)),
                  })}
                />
              ))}
              <Grid
                images={list}
                onOpen={(localIndex) => {
                  const img = list[localIndex];
                  const i = img ? indexOf.get(img.id) : undefined;
                  if (i !== undefined) openViewer(i);
                }}
                onToggle={viewOnly ? undefined : toggleTile}
                pickersOf={pickersOf}
                onFinal={finalsOn ? toggleFinalTile : undefined}
                onDragTile={finalsOn ? onDragTile : undefined}
                onDragEnd={endDrag}
                picked={finalsOn ? picked : undefined}
                onPick={finalsOn ? onPick : undefined}
                onDownload={canDownload ? downloadFrame : undefined}
                showNames={false}
                caption={(img) => ({
                  title: talentName(img),
                  // Every board they're on, e.g. "Client requests, LA Models".
                  tag: agency === null
                    ? [...new Set((peopleByKey?.get(personKey(img as GalleryImg)) ?? [img as GalleryImg])
                      .map((m) => agencyTag(data.albums[m.album]?.name)))].filter(Boolean).join(', ')
                    : null,
                })}
              />
              {(() => {
                // Casting videos of the people above, set apart below a line.
                const shown = new Set(list.map((x) => personKey(x)));
                const inView = (data.videos ?? []).filter((v) => shown.has(`name:${v.name.trim().toLowerCase()}`));
                if (!inView.length) return null;
                // Each person's clips and stills side by side, people in order of their first item.
                const first = new Map<string, number>();
                inView.forEach((v, i) => { const k = v.name.trim().toLowerCase(); if (!first.has(k)) first.set(k, i); });
                const vids = inView.map((v, i) => ({ v, i })).sort((a, b) =>
                  first.get(a.v.name.trim().toLowerCase())! - first.get(b.v.name.trim().toLowerCase())! || a.i - b.i).map((x) => x.v);
                const clips = vids.filter((v) => v.kind !== 'photo').length;
                const stills = vids.length - clips;
                return (
                  <div className="video-section">
                    <header className="section-head">
                      <h3>Videos</h3>
                      <span className="meta">
                        {[clips && `${clips} ${clips === 1 ? 'video' : 'videos'}`, stills && `${stills} ${stills === 1 ? 'photo' : 'photos'}`].filter(Boolean).join(' · ')}
                      </span>
                    </header>
                    <div className="video-row">
                      {vids.map((v) => (
                        <figure key={v.id} className="video-tile">
                          {v.kind === 'photo' ? (
                            <img src={`/i/${v.src}`} alt={v.caption ? `${v.name}: ${v.caption}` : v.name} loading="lazy" style={{ aspectRatio: `${v.w} / ${v.h}` }} />
                          ) : (
                            <video
                              controls
                              playsInline
                              preload="metadata"
                              poster={v.poster ? `/i/${v.poster}` : undefined}
                              src={`/i/${v.src}`}
                              style={{ aspectRatio: `${v.w} / ${v.h}` }}
                            />
                          )}
                          <figcaption className="tile-caption-title">
                            {v.name}{v.caption && <span className="video-caption"> · {v.caption}</span>}
                          </figcaption>
                        </figure>
                      ))}
                    </div>
                  </div>
                );
              })()}
            </section>
          );
        })()}
        {mode === 'browse' && !casting && !curated && data.albums.map((album, i) => {
          const list = byAlbum.get(i) ?? [];
          if (list.length === 0 && filter.kind !== 'all') return null;
          const mineHere = list.filter((x) => x.mine).length;
          return (
            <section key={album.id} ref={(el) => { sectionRefs.current[i] = el; }}>
              <header className="section-head">
                <h3>{album.name}</h3>
                <span className="meta">
                  {num(list.length)} {list.length === 1 ? 'photo' : 'photos'}
                  {mineHere > 0 && ` · ${num(mineHere)} selected by you`}
                </span>
                {admin && (
                  <span className="section-actions">
                    {albumActions(album, i)}
                  </span>
                )}
              </header>
              {admin && sharing === album.id && (
                <SharePanel
                  albumId={album.id}
                  state={album}
                  projectHasPassword={!!data.project.hasPassword}
                  onSaved={(s) => setData((d) => d && {
                    ...d,
                    albums: d.albums.map((a) => (a.id === album.id ? { ...a, ...s } : a)),
                  })}
                />
              )}
              <Grid
                images={list}
                onOpen={(localIndex) => {
                  const img = list[localIndex];
                  const i = img ? indexOf.get(img.id) : undefined;
                  if (i !== undefined) openViewer(i);
                }}
                onToggle={viewOnly ? undefined : toggle}
                pickersOf={pickersOf}
                onFinal={finalsOn ? toggleFinalTile : undefined}
                onDragTile={finalsOn ? onDragTile : undefined}
                onDragEnd={endDrag}
                picked={finalsOn ? picked : undefined}
                onPick={finalsOn ? onPick : undefined}
                onDownload={canDownload ? downloadFrame : undefined}
                showNames={admin && filter.kind === 'dup'}
                onDelete={admin && filter.kind === 'dup' ? (img) => {
                  if (window.confirm(`Delete ${img.filename}, with its selects and notes? This cannot be undone.`)) void attempt('delete the photo', () => deleteImage(img.id));
                } : undefined}
              />
            </section>
          );
        })}
      </main>

      {dragCount > 0 && (
        // While dragging, the whole sidebar is the drop area: big, always in the same place, never under the tile you picked up.
        <div
          className={`final-drop${dropOver ? ' over' : ''}`}
          onDragEnter={(e) => { if (dragIds.current) { e.preventDefault(); setDropOver(true); } }}
          onDragOver={(e) => { if (dragIds.current) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setDropOver(true); } }}
          onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropOver(false); }}
          onDrop={(e) => {
            e.preventDefault();
            const ids = dragIds.current;
            endDrag();
            if (!ids) return;
            addFinals(ids);
            setPicked(new Set());
          }}
        >
          <div className="final-drop-box">
            <Tick size={28} weight={1.8} />
            <strong>{dropOver ? 'Release' : 'Drop here'}</strong>
            <span>to add {dragCount === 1 ? (casting ? 'them' : 'this photo') : `${dragCount} ${casting ? 'tiles' : 'photos'}`} to Final selects</span>
          </div>
        </div>
      )}

      {(toast || (pickedTiles.length > 0 && mode === 'browse')) && (
        <div className={`float-stack${dl ? ' above-dl' : ''}`}>
          {toast && (
            <div className="final-toast" role="status" key={toast.key}>
              <span>{toast.text}</span>
              {toast.undo && (
                <button className="text-btn" onClick={() => { const u = toast.undo; setToast(null); u?.(); }}>Undo</button>
              )}
            </div>
          )}
          {pickedTiles.length > 0 && mode === 'browse' && (
            <div className="pick-bar" role="toolbar" aria-label="Highlighted photos">
              <span><strong>{num(pickedTiles.length)}</strong> highlighted</span>
              {pickedTiles.some((t) => !t.final) ? (
                <button className="pick-add" onClick={() => { addFinals(pickedTiles.map((t) => t.id)); setPicked(new Set()); }}>
                  Add to Final selects
                </button>
              ) : <span className="meta">All in Final selects</span>}
              {pickedTiles.some((t) => t.final) && (
                <button className="text-btn" onClick={() => { removeFinals(pickedTiles.map((t) => t.id)); setPicked(new Set()); }}>
                  Take out
                </button>
              )}
              <button className="text-btn" onClick={() => setPicked(new Set())}>Clear<span className="hint-keys"> (Esc)</span></button>
            </div>
          )}
        </div>
      )}

      {dl && (
        <div className="dl-toast" role="status">
          {dl.error ? (
            <span>{dl.label === 'retouch sheet' ? 'Retouch sheet' : 'Download'} failed: {dl.error}</span>
          ) : dl.done < dl.total ? (
            <>
              <span>Preparing {dl.label} · {num(dl.done)} / {num(dl.total)}</span>
              <div className="dl-bar"><div style={{ width: `${Math.round((dl.done / Math.max(dl.total, 1)) * 100)}%` }} /></div>
            </>
          ) : (
            <span>{dl.doneText ?? `Downloaded ${num(dl.total)} ${dl.total === 1 ? 'photo' : 'photos'}`}</span>
          )}
          {dl.error || dl.done >= dl.total ? (
            <button className="text-btn" onClick={() => setDl(null)}>Dismiss</button>
          ) : (
            <button className="text-btn" onClick={() => dlAbort.current?.abort()}>Cancel</button>
          )}
        </div>
      )}

      {openIndex !== null && viewerList[openIndex] && (
        <Viewer
          images={viewerList}
          index={openIndex}
          onIndex={setOpenIndex}
          onClose={closeViewer}
          onToggle={viewOnly ? undefined : toggle}
          onFinal={finalsOn ? toggleFinalPhoto : undefined}
          onDelete={admin ? deleteImage : undefined}
          // With no cover chosen, the first frame of the shoot stands in.
          coverId={data.project.coverImageId ?? images[0]?.id ?? null}
          onSetCover={admin ? async (id) => {
            if (!(await attempt('set the cover', () => api(`/api/admin/projects/${data.project.id}/cover`, {
              method: 'POST', body: JSON.stringify({ imageId: id }),
            })))) return;
            setData((d) => d && { ...d, project: { ...d.project, coverImageId: id } });
          } : undefined}
          albumName={(() => {
            // A casting board that isn't an agency (influencers…) isn't shown: names only.
            const name = data.albums[viewerList[openIndex]!.album]?.name;
            return casting && !agencyTag(name) ? undefined : name;
          })()}
          talent={casting ? (img) => {
            const members = peopleByKey?.get(personKey(img as GalleryImg)) ?? [];
            const at = members.findIndex((m) => m.id === img.id);
            return {
              name: talentName(img), link: img.link, info: img.info,
              of: members.length > 1 ? `photo ${at + 1} of ${members.length}` : null,
            };
          } : undefined}
          onEditDetails={admin && casting ? (img) => setEditing(img as GalleryImg) : undefined}
          notesApi={viewOnly ? undefined : notesApi}
          heartOnPhoto={!!curated}
          workScope={base}
          onNotesChanged={onNotesChanged}
          canModerate={admin}
          onDownload={canDownload ? downloadFrame : undefined}
          pickers={(() => {
            // You first, then everyone else in the order they joined.
            const ids = new Set(pickersByImage.get(viewerList[openIndex]!.id) ?? []);
            return reviewers
              .filter((r) => ids.has(r.id))
              .sort((a, b) => Number(b.isMe) - Number(a.isMe))
              .map((r) => (r.isMe ? 'You' : r.name));
          })()}
        />
      )}
      {admin && editing && (
        <EditDetails
          initial={{
            name: talentName(editing), link: editing.link ?? '', info: editing.info ?? '',
            group: (peopleByKey?.get(personKey(editing)) ?? [editing]).map((x) => x.group).find(Boolean) ?? null,
          }}
          boardGroup={(peopleByKey?.get(personKey(editing)) ?? [editing]).map((x) => groupFromBoard(data.albums[x.album]?.name)).find(Boolean) ?? null}
          onSave={(d) => saveDetails(editing, d)}
          onClose={() => setEditing(null)}
        />
      )}
      {admin && (
        <ShareSheet
          {...{
            data, setData, images, casting, mode, filter, setFilter, viewLabel, reviewers, nameOf, selectedBy,
            narrowed, exportPool, countUnits, sheetResolved, setSheetResolved, busy, downloadButton, loadGallery, onBack,
          }}
          open={shareOpen}
          onClose={() => setShareOpen(false)}
          pickedBy={(img, who) => (who === 'all' ? pickerCount(img) > 0 : !!unitPicks.pickers.get(unitOf(img))?.has(who))}
          isFinal={(img) => unitFinals.has(unitOf(img))}
          hasNotes={notesCount > 0}
          sheetCount={sheetFrames.length}
          startSheet={(format) => void startSheet(format)}
        />
      )}
      {nameAsk && (
        <NameGate
          base={base}
          why={nameAsk}
          onDone={async () => { await loadGallery(); setNameAsk(null); }}
          onCancel={cancelName}
        />
      )}
    </div>
  );
}
