import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from './api';
import Grid, { initialsOf, type Img, type Picker } from './Grid';
import Viewer from './Viewer';
import type { Note, NotesApi } from './NotesPanel';
import Uploader from './Uploader';
import Sheet from './Sheet';
import LinkAccess from './LinkAccess';
import SharePanel, { type ShareState } from './SharePanel';
import Stats from './Stats';
import CopyLink from './CopyLink';
import Logo from './Logo';
import { useNoZoom } from './useNoZoom';
import type { Progress } from './uploadPipeline';
import { downloadOne, downloadZip, estimate, save } from './download';
import NameGate from './NameGate';
import EditDetails, { type Details } from './EditDetails';
import { attempt, copyLink, num } from './ui';
import type { ProjectNote } from './retouchSheet';
import { talentGroupName, talentLabel, groupFromBoard, type TalentGroup } from '../../shared/names';

export interface GalleryImg extends Img {
  album: number;
  selects: number;
  mine: boolean;
  dup: boolean;
  /** Casting: 'men', 'women' or 'kids' when set for the person. */
  group?: TalentGroup | null;
  /** You added it to Final selects (a reviewer may take out only their own). */
  finalMine?: boolean;
}

/** A frame just taken out, as it was, so Undo can put it back under the same name (owner). */
interface RemovedFinal { id: string; by: string | null; at: number }
/** One frame in Final selects, from the server. */
interface FinalRow { id: string; by: string | null; mine: boolean }
const finalState = (f?: FinalRow) =>
  f ? { final: true, finalBy: f.mine ? 'You' : f.by, finalMine: f.mine } : { final: false, finalBy: null, finalMine: false };
type FinalState = ReturnType<typeof finalState>;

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

interface Album extends ShareState { id: string; name: string; slug: string }
interface Reviewer { id: string; name: string; isMe: boolean; count: number; lastSeen?: number; hidden?: boolean }

interface GalleryData {
  project: {
    id: string; name: string; slug: string | null; previewEdge: number;
    hasPassword?: boolean; coverImageId?: string | null;
    /** Owner only: moved off the project list into Archive. */
    archived?: boolean;
    /** Whether reviewers get download buttons. The owner always does. */
    allowDownloads: boolean;
    /** A casting shows people: names under photos, portfolio links, a brief. */
    kind: 'shoot' | 'casting';
    brief: string | null;
  };
  me: { id: string; name: string };
  /** Owner only: the client pages that follow each reviewer's selects, by title. */
  followed?: Record<string, string[]>;
  albums: Album[];
  reviewers: Reviewer[];
  selectionsByReviewer: Record<string, string[]>;
  /** The project's shared Final selects. Not on view-only or curated links. */
  finals?: FinalRow[];
  rows: unknown[][];
  /** View-only links: where the page opens — one person's selects, or (null) everyone's. */
  view?: { person: string | null; finals?: boolean };
  /** Casting videos of the people this page shows (src/poster are /i/ keys). */
  videos?: Array<{ id: string; name: string; src: string; poster: string | null; w: number; h: number; duration: number | null; kind?: 'video' | 'photo'; caption?: string | null }>;
  /** Curated links (/c/): titled sections of chosen people, each with its photos' ids. */
  curated?: { title: string | null; sections: Array<{ title: string; ids: string[] }> };
}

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
function viewFromUrl(): { filter: Filter; stats: boolean } {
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

function viewToQuery(filter: Filter, stats: boolean): string {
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
  const [data, setData] = useState<GalleryData | null>(null);
  const [images, setImages] = useState<GalleryImg[]>([]);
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
  /** Owner: view-only links already fetched this visit, by reviewer id ('all' = everyone's selects). */
  const [viewTokens, setViewTokens] = useState<Record<string, string>>({});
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
  const [copiedAlbum, setCopiedAlbum] = useState<string | null>(null);
  const [mode, setMode] = useState<'browse' | 'upload' | 'stats'>(initialView.stats ? 'stats' : 'browse');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [filter, setFilter] = useState<Filter>(initialView.filter);
  const restored = useRef(false);
  const holdUpload = useRef(false);
  /** An upload under way, or finished with failures; it carries on while you look at something else. */
  const [upload, setUpload] = useState<Progress | null>(null);
  const uploading = !!upload && upload.phase !== 'done';
  const uploadFailed = upload?.phase === 'done' ? upload.failedFiles.length + upload.left.length : 0;
  const [selectedBy, setSelectedBy] = useState<Record<string, string[]>>({});
  const [sharing, setSharing] = useState<string | null>(null);
  const [dl, setDl] = useState<{ done: number; total: number; label: string; error?: string; doneText?: string } | null>(null);
  const [sheetResolved, setSheetResolved] = useState(false);
  const dlAbort = useRef<AbortController | null>(null);
  /** Phones: the sidebar lives behind this full-screen menu. */
  const [menuOpen, setMenuOpen] = useState(false);
  const [c1Help, setC1Help] = useState(false);
  /** Owner: rarely used project settings (downloads, casting, reset, delete), folded at the foot of Share & export. */
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Owner: the Share & export window. */
  const [shareOpen, setShareOpen] = useState(false);
  /** Owner, casting: the photo whose details are being edited. */
  const [editing, setEditing] = useState<GalleryImg | null>(null);
  /** The other people's selects: folded for reviewers, and for the owner once the list is long (null = decide by the view). */
  const [peopleOpen, setPeopleOpen] = useState<boolean | null>(null);
  /** Sidebar album groups ("Day 1 · Look 01" → under "Day 1"), opened or closed by hand. */
  const [groupOpen, setGroupOpen] = useState<Record<string, boolean>>({});
  /** Owner: which album's ⋯ menu (copy link, private link, delete) is open. */
  const [albumMenu, setAlbumMenu] = useState<string | null>(null);
  useEffect(() => {
    if (!albumMenu) return;
    const onDown = (e: Event) => {
      if (!(e.target as HTMLElement | null)?.closest?.('.album-menu')) setAlbumMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setAlbumMenu(null); };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); window.removeEventListener('keydown', onKey); };
  }, [albumMenu]);
  /** Casting: narrow the view to names containing this. */
  const [query, setQuery] = useState('');
  const [editingBrief, setEditingBrief] = useState<string | null>(null);
  const sectionRefs = useRef<Array<HTMLElement | null>>([]);
  const sideRef = useRef<HTMLElement | null>(null);
  const imagesRef = useRef<GalleryImg[]>([]);
  useEffect(() => { imagesRef.current = images; }, [images]);

  const [loadError, setLoadError] = useState('');
  const viewOpened = useRef(false);

  /**
   * Signed out under our feet: a reviewer who was removed, or an owner whose
   * session expired. Reloading shows the join or sign-in screen instead of
   * hearts that silently flip back; unfinished notes are kept in the browser
   * and saved once signed in again.
   */
  const onRemoved = useCallback((err: unknown) => {
    if (err instanceof ApiError && err.status === 401) {
      location.reload();
      return true;
    }
    return false;
  }, []);

  const loadSeq = useRef(0);
  const loadGallery = useCallback(async () => {
    const seq = ++loadSeq.current;
    const epoch = changesEpoch.current;
    let d: GalleryData;
    try {
      d = await api<GalleryData>(`${base}/gallery`);
      if (seq !== loadSeq.current) return; // a newer load is on its way
    } catch (err) {
      if (seq !== loadSeq.current || onRemoved(err)) return;
      if (imagesRef.current.length > 0) {
        toastRef.current("Couldn't refresh the photos. Check your connection and reload the page.");
        return;
      }
      setLoadError(err instanceof ApiError && err.status === 404
        ? viewOnly ? 'This link is no longer active.' : 'This project no longer exists.'
        : 'Could not load the gallery. Check your connection and try again.');
      return;
    }
    setData(d);
    if (d.curated) document.title = d.curated.title ? `${d.curated.title} · ${d.project.name}` : d.project.name;
    if (viewOnly) {
      document.title = `${d.view?.finals ? 'Final selects' : 'Selects'} · ${d.project.name}`;
      // First load only: open on the selects the link was made for.
      if (!viewOpened.current) {
        viewOpened.current = true;
        setFilter(d.view?.finals ? { kind: 'all' } : d.view?.person ? { kind: 'reviewer', id: d.view.person } : { kind: 'any' });
      }
    }
    const finals = new Map((d.finals ?? []).map((f) => [f.id, f]));
    // Something was picked while this was on its way, so it may be from before that:
    // for photos already here keep what's on screen, and let the next refresh settle it.
    const stale = changesPending.current > 0 || epoch !== changesEpoch.current;
    const here = new Map(stale ? imagesRef.current.map((img) => [img.id, img]) : []);
    const keep = (id: string): Partial<GalleryImg> => {
      const x = here.get(id);
      return x ? { selects: x.selects, mine: x.mine, final: x.final, finalBy: x.finalBy, finalMine: x.finalMine } : {};
    };
    if (stale) liveStamp.current = '';
    setImages(
      d.rows.map((r) => ({
        id: r[0] as string,
        filename: r[1] as string,
        thumb: r[2] as string,
        preview: r[3] as string,
        w: r[4] as number,
        h: r[5] as number,
        album: r[6] as number,
        selects: r[7] as number,
        mine: (r[8] as number) === 1,
        dup: (r[9] as number) === 1,
        name: (r[10] as string | null) ?? null,
        link: (r[11] as string | null) ?? null,
        info: (r[12] as string | null) ?? null,
        notes: (r[13] as number) ?? 0,
        notesOpen: (r[14] as number) ?? 0,
        group: (r[15] as TalentGroup | null) ?? null,
        ...finalState(finals.get(r[0] as string)),
        ...keep(r[0] as string),
      })),
    );
    if (!stale) setSelectedBy(d.selectionsByReviewer ?? {});
    // An empty project has nothing to browse — go straight to adding photos.
    // Only the owner is sent to the uploader when there's nothing to show.
    // After an upload with failures, stay put: leaving would throw away the list of
    // what failed and the button that retries it.
    setMode((m) => (d.rows.length === 0 && admin ? 'upload' : m === 'upload' && !holdUpload.current ? 'browse' : m));
  }, [base, onRemoved, admin, viewOnly]);

  useEffect(() => { void loadGallery(); }, [loadGallery]);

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
    const html = document.documentElement;
    const prevBody = document.body.style.overflow;
    const prevHtml = html.style.overflow;
    document.body.style.overflow = 'hidden';
    html.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevBody;
      html.style.overflow = prevHtml;
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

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

  /**
   * Optimistic: the heart fills on click and the request settles behind it.
   * A failure rolls the image back to exactly what it was rather than leaving a
   * selection that looks saved but isn't.
   */
  /**
   * Heart toggles, per frame, are optimistic and strictly ordered.
   *
   * The heart flips on click; the request follows. Requests for the same frame
   * are chained, so a quick on-off (a double-click, fast taps) reaches the server
   * in the order it happened, and only the latest request's answer is applied —
   * an earlier one arriving late can't flip the heart back to a stale state.
   * State is read from a ref updated in the same tick, never from inside a
   * setState updater, which runs later and would see yesterday's value.
   */
  // ---- guests: anyone with the link can look; a name is asked for on the first
  // heart, note or download, and whatever they were doing then goes through.
  const named = admin || !!data?.me.id;
  const namedRef = useRef(named);
  namedRef.current = named;
  const [nameAsk, setNameAsk] = useState<string | null>(null);
  const afterName = useRef<{ run: () => void; cancel: () => void }[]>([]);
  const needName = useCallback((why: string, run: () => void, cancel: () => void = () => {}) => {
    if (namedRef.current) { run(); return; }
    afterName.current.push({ run, cancel });
    setNameAsk((w) => w ?? why);
  }, []);
  const whenNamed = useCallback((why: string) => new Promise<void>((resolve, reject) =>
    needName(why, resolve, () => reject(new Error('Add your name to save it')))), [needName]);
  // Runs once the gallery has reloaded as the named reviewer (their own earlier
  // picks included), so a queued heart sees the real state.
  useEffect(() => {
    if (!named || afterName.current.length === 0) return;
    const queued = afterName.current;
    afterName.current = [];
    queued.forEach((q) => q.run());
  }, [named]);
  const cancelName = useCallback(() => {
    const queued = afterName.current;
    afterName.current = [];
    setNameAsk(null);
    queued.forEach((q) => q.cancel());
  }, []);

  /** Retouch notes for the viewer; the same paths work for the owner and reviewers. */
  const notesApi = useMemo<NotesApi>(() => {
    type R = { notes: Note[] };
    const ensure = async () => { if (!namedRef.current) await whenNamed('to leave notes'); };
    return {
      list: (imageId) => api<R>(`${base}/images/${imageId}/notes`).then((r) => r.notes),
      add: async (imageId, input, opts) => {
        await ensure();
        return api<R>(`${base}/images/${imageId}/notes`, { method: 'POST', body: JSON.stringify(input), keepalive: opts?.keepalive })
          .then((r) => r.notes);
      },
      resolve: async (noteId, resolved) => {
        await ensure();
        return api<R>(`${base}/notes/${noteId}/resolve`, { method: 'POST', body: JSON.stringify({ resolved }) }).then((r) => r.notes);
      },
      remove: async (noteId) => {
        await ensure();
        return api<R>(`${base}/notes/${noteId}`, { method: 'DELETE' }).then((r) => r.notes);
      },
    };
  }, [base, whenNamed]);

  const onNotesChanged = useCallback((imageId: string, all: number, open: number) => {
    const patch = (img: GalleryImg) => (img.id === imageId ? { ...img, notes: all, notesOpen: open } : img);
    if (!imagesRef.current.some((img) => img.id === imageId && (img.notes !== all || img.notesOpen !== open))) return;
    changesEpoch.current++; // an answer already on its way may be from before this
    imagesRef.current = imagesRef.current.map(patch);
    setImages((list) => list.map(patch));
  }, []);

  /**
   * Hearts on their way, per frame. `saved` is what the server is known to hold,
   * which is what a failure goes back to: with two quick clicks and no connection,
   * the state before the second click was never saved either.
   */
  const inflight = useRef(new Map<string, { chain: Promise<unknown>; seq: number; pending: number; saved: { mine: boolean; selects: number } }>());
  /**
   * Your own changes (hearts and finals) on their way to the server, and a count
   * that moves with every one: a refresh that overlaps any of them is thrown away.
   */
  const changesPending = useRef(0);
  const changesEpoch = useRef(0);
  /** Which version of others' changes this page has; '' asks for everything again. */
  const liveStamp = useRef('');
  const toastRef = useRef<(text: string) => void>(() => {});
  const toggleNow = useCallback(
    (id: string) => {
      const current = imagesRef.current.find((img) => img.id === id);
      if (!current || !data) return;
      const want = !current.mine;
      const meId = data.me.id;

      const apply = (selected: boolean, count: number) => {
        imagesRef.current = imagesRef.current.map((img) =>
          img.id === id ? { ...img, mine: selected, selects: count } : img);
        setImages((list) => list.map((img) => (img.id === id ? { ...img, mine: selected, selects: count } : img)));
        setSelectedBy((m) => {
          const mine = new Set(m[meId] ?? []);
          if (selected) mine.add(id); else mine.delete(id);
          return { ...m, [meId]: [...mine] };
        });
      };

      const last = inflight.current.get(id);
      const entry = last?.pending ? last
        : { chain: last?.chain ?? Promise.resolve(), seq: last?.seq ?? 0, pending: 0, saved: { mine: current.mine, selects: current.selects } };
      entry.pending++;
      const seq = ++entry.seq;
      inflight.current.set(id, entry);
      changesPending.current++;
      changesEpoch.current++;
      apply(want, Math.max(0, current.selects + (want ? 1 : -1)));

      const isLatest = () => entry.seq === seq;
      entry.chain = entry.chain.then(async () => {
        try {
          const res = await api<{ selected: boolean; count: number }>(
            `${base}/selections/${id}`,
            { method: want ? 'PUT' : 'DELETE' },
          );
          entry.saved = { mine: res.selected, selects: res.count };
          if (isLatest()) apply(res.selected, res.count);
        } catch (err) {
          if (isLatest()) apply(entry.saved.mine, entry.saved.selects);
          liveStamp.current = ''; // no telling what got through: check with the server next time
          if (!onRemoved(err)) toastRef.current("Couldn't save your heart. Check your connection and try again.");
        } finally {
          entry.pending--;
          changesPending.current--;
          changesEpoch.current++;
        }
      });
    },
    [base, data, onRemoved],
  );
  const toggleNowRef = useRef(toggleNow);
  toggleNowRef.current = toggleNow;
  /** A guest's first heart asks for their name, then lands (unless they'd already picked it before). */
  const toggle = useCallback((id: string) => {
    if (namedRef.current) { toggleNow(id); return; }
    needName('to heart photos', () => {
      const img = imagesRef.current.find((x) => x.id === id);
      if (img && !img.mine) toggleNowRef.current(id);
    });
  }, [toggleNow, needName]);

  /**
   * Final selects: one shared list. Changes show at once and go to the server
   * one after another, in order, so an add and its Undo can't cross on the way.
   * Per frame, only the latest change's answer is applied.
   */
  const finalQueue = useRef<Promise<unknown>>(Promise.resolve());
  const finalOp = useRef(0);
  const finalLatest = useRef(new Map<string, number>());
  /** Frames with a change on its way: how many, and what the server is known to hold (what a failure goes back to). */
  const finalSaved = useRef(new Map<string, { pending: number; state: FinalState }>());
  const [finalToast, setFinalToast] = useState<{ text: string; undo?: () => void; key: number } | null>(null);
  const toastTimer = useRef(0);
  const showFinalToast = useCallback((text: string, undo?: () => void) => {
    clearTimeout(toastTimer.current);
    setFinalToast({ text, undo, key: Date.now() });
    toastTimer.current = window.setTimeout(() => setFinalToast(null), undo ? 7000 : 4500);
  }, []);
  toastRef.current = showFinalToast;
  const patchFinals = useCallback((rows: Map<string, FinalState>) => {
    if (!rows.size) return;
    const apply = (img: GalleryImg) => { const x = rows.get(img.id); return x ? { ...img, ...x } : img; };
    imagesRef.current = imagesRef.current.map(apply);
    setImages((list) => list.map(apply));
  }, []);
  /**
   * taken: filled with what a removal took out. Passing it back with an add is
   * Undo, which returns each photo under whoever had added it.
   */
  const sendFinals = useCallback((ids: string[], want: boolean, taken?: { rows: RemovedFinal[]; was: Map<string, FinalState> }) => {
    if (!ids.length) return;
    const op = ++finalOp.current;
    changesEpoch.current++;
    const idSet = new Set(ids);
    const before = new Map<string, FinalState>();
    for (const img of imagesRef.current) {
      if (idSet.has(img.id)) before.set(img.id, { final: !!img.final, finalBy: img.finalBy ?? null, finalMine: !!img.finalMine });
    }
    for (const id of ids) {
      finalLatest.current.set(id, op);
      const s = finalSaved.current.get(id);
      if (s) s.pending++;
      else finalSaved.current.set(id, { pending: 1, state: before.get(id) ?? finalState() });
    }
    if (taken && !want) taken.was = before;
    patchFinals(new Map(ids.map((id) => [id, !want ? finalState()
      : taken?.was.get(id) ?? { final: true, finalBy: 'You', finalMine: true }])));
    const latest = (m: Map<string, FinalState>) =>
      new Map([...m].filter(([id]) => finalLatest.current.get(id) === op));
    changesPending.current++;
    finalQueue.current = finalQueue.current.then(async () => {
      try {
        const settled = new Map<string, FinalState>();
        for (let i = 0; i < ids.length; i += 2000) {
          const chunk = ids.slice(i, i + 2000);
          const inChunk = new Set(chunk);
          const restore = want && taken ? taken.rows.filter((r) => inChunk.has(r.id)) : [];
          const res = await api<{ finals: FinalRow[]; removed?: RemovedFinal[] }>(`${base}/finals`, {
            method: 'POST', body: JSON.stringify(restore.length ? { restore } : { ids: chunk, final: want }),
          });
          if (!want && taken) taken.rows.push(...(res.removed ?? []));
          const got = new Map(res.finals.map((f) => [f.id, f]));
          for (const id of chunk) {
            const state = finalState(got.get(id));
            settled.set(id, state);
            const s = finalSaved.current.get(id);
            if (s) s.state = state;
          }
        }
        patchFinals(latest(settled));
      } catch (err) {
        patchFinals(latest(new Map(ids.map((id) => [id, finalSaved.current.get(id)?.state ?? finalState()]))));
        liveStamp.current = '';
        if (!onRemoved(err)) showFinalToast("Couldn't save Final selects. Check your connection and try again.");
      } finally {
        for (const id of ids) {
          const s = finalSaved.current.get(id);
          if (s && --s.pending === 0) finalSaved.current.delete(id);
        }
        changesPending.current--;
        changesEpoch.current++;
      }
    });
  }, [base, onRemoved, patchFinals, showFinalToast]);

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

  // What others change (Final selects, their hearts and notes, who's here) shows up without a
  // reload: every 30 s, and on coming back to the tab.
  const hasData = !!data;
  useEffect(() => {
    if (!hasData || !finalsOn) return;
    let stopped = false;
    type Live = { stamp: string; same?: true; finals: FinalRow[]; selectionsByReviewer: Record<string, string[]>; reviewers: Reviewer[]; notes: Array<[string, number, number]> };
    const poll = async () => {
      if (document.visibilityState !== 'visible' || changesPending.current > 0) return;
      const epoch = changesEpoch.current;
      const since = liveStamp.current;
      try {
        const res = await api<Live>(`${base}/finals${since ? `?since=${since}` : ''}`);
        if (stopped || res.same || changesPending.current > 0 || epoch !== changesEpoch.current) return;
        const finals = new Map(res.finals.map((f) => [f.id, f]));
        const noted = new Map(res.notes.map(([id, all, open]) => [id, { all, open }]));
        const count = new Map<string, number>();
        for (const ids of Object.values(res.selectionsByReviewer)) for (const id of ids) count.set(id, (count.get(id) ?? 0) + 1);
        const me = res.reviewers.find((r) => r.isMe)?.id;
        const mine = new Set(me ? res.selectionsByReviewer[me] ?? [] : []);
        const apply = (img: GalleryImg): GalleryImg => {
          const n = noted.get(img.id);
          const x = { ...finalState(finals.get(img.id)), selects: count.get(img.id) ?? 0, mine: mine.has(img.id), notes: n?.all ?? 0, notesOpen: n?.open ?? 0 };
          return x.final === !!img.final && x.finalBy === (img.finalBy ?? null) && x.finalMine === !!img.finalMine
            && x.selects === img.selects && x.mine === img.mine
            && x.notes === (img.notes ?? 0) && x.notesOpen === (img.notesOpen ?? 0) ? img : { ...img, ...x };
        };
        const next = imagesRef.current.map(apply);
        if (next.some((img, i) => img !== imagesRef.current[i])) { imagesRef.current = next; setImages(next); }
        setSelectedBy(res.selectionsByReviewer);
        setData((d) => d && { ...d, reviewers: res.reviewers });
        liveStamp.current = res.stamp;
      } catch (err) {
        // Access was cut off, or the link replaced: reloading shows what to do now. Anything else: next time.
        if (!stopped && err instanceof ApiError && (err.status === 401 || err.status === 404)) location.reload();
      }
    };
    const t = window.setInterval(() => void poll(), 30_000);
    const onVis = () => void poll();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', onVis);
    return () => {
      stopped = true;
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('online', onVis);
    };
  }, [hasData, finalsOn, base]);
  const startZipRef = useRef<() => Promise<void>>(async () => {});

  const deleteImage = useCallback(async (id: string) => {
    await api(`/api/admin/images/${id}`, { method: 'DELETE' });
    setImages((list) => list.filter((img) => img.id !== id));
    setSelectedBy((m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.filter((x) => x !== id)])));
    // Duplicate flags are computed across the project on the server; deleting one
    // of a pair un-flags the survivor, so refresh rather than guess.
    void loadGallery();
  }, [loadGallery]);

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
  }, [casting, images]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Each person's group: one set on them, else what their board's name says. */
  const groupByPerson = useMemo(() => {
    const m = new Map<string, TalentGroup | null>();
    if (!peopleByKey || !data) return m;
    for (const [k, members] of peopleByKey) {
      m.set(k, members.find((x) => x.group)?.group
        ?? members.map((x) => groupFromBoard(data.albums[x.album]?.name)).find(Boolean) ?? null);
    }
    return m;
  }, [peopleByKey, data]); // eslint-disable-line react-hooks/exhaustive-deps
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
  }, [images, selectedBy, casting]); // eslint-disable-line react-hooks/exhaustive-deps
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
  }, [images, filter, selectedBy, unitPicks]); // eslint-disable-line react-hooks/exhaustive-deps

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
  }, [byFilter, casting, query, agencyAlbums, who, groupByPerson, curatedRank]); // eslint-disable-line react-hooks/exhaustive-deps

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
  }, [visible, peopleByKey]); // eslint-disable-line react-hooks/exhaustive-deps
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
  }, [images, casting]); // eslint-disable-line react-hooks/exhaustive-deps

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
      showFinalToast(already === 1 ? 'Already in Final selects' : `All ${already} are already in Final selects`);
      return;
    }
    const add = fresh.map((u) => u[0]!.id);
    sendFinals(add, true);
    showFinalToast(
      `Added ${unitWord(add.length, perPhoto)} to Final selects${already ? ` · ${already} already in` : ''}`,
      () => { sendFinals(add, false); showFinalToast('Undone'); },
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
      if (lockedBy.length === 1) showFinalToast(`Added by ${lockedBy[0] ?? 'someone else'} — only they or the project owner can take it out`);
      else if (lockedBy.length > 1) showFinalToast('Added by others — only they or the project owner can take those out');
      return;
    }
    const taken = { rows: [] as RemovedFinal[], was: new Map<string, FinalState>() };
    sendFinals(out, false, taken);
    showFinalToast(
      `Took ${unitWord(units, perPhoto)} out of Final selects${lockedBy.length ? ` · ${lockedBy.length} added by others stay` : ''}`,
      () => { sendFinals(out, true, taken); showFinalToast('Undone'); },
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
      if (openIndex !== null && e.key === ' ' && !(e.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"]')) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onKeyUp); };
  }, [openIndex, viewerList, toggle, viewOnly, finalsOn]);

  if (!data) {
    return (
      <div className="wrap">
        <p className="sub">{loadError || 'Loading…'}</p>
        {loadError.startsWith('Could not') && <p><button onClick={() => { setLoadError(''); void loadGallery(); }}>Try again</button></p>}
        {loadError && onBack && <button className="ghost" onClick={onBack}>← Projects</button>}
      </div>
    );
  }

  // In a casting a person's count is models picked, not photos.
  const picksOf = (rid: string) => (casting ? unitPicks.perReviewer[rid]?.length : selectedBy[rid]?.length) ?? 0;
  const reviewers = data.reviewers.map((r) => ({ ...r, count: picksOf(r.id) }));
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

  // Export follows the current filter: filtered to Alice, you export Alice's.
  const exportWho = filter.kind === 'mine' ? data.me.id : filter.kind === 'reviewer' ? filter.id : 'all';
  const exportFinal = filter.kind === 'final';
  const exportLabel =
    exportFinal ? 'Final selects'
      : exportWho === 'all' ? 'All selects'
      : exportWho === data.me.id ? 'My selects'
        : `${reviewers.find((r) => r.id === exportWho)?.name ?? 'Their'}'s selects`;
  /** A casting narrowed to an agency, a group or a name: the shortlist holds just those people. */
  const narrowed = casting && (agency !== null || who !== 'all' || !!query.trim());
  const inExport = (i: GalleryImg) => inWho(i) && (agencyAlbums === null || agencyAlbums.has(i.album))
    && (!query.trim() || talentName(i).toLowerCase().includes(query.trim().toLowerCase()));
  const exportPool = narrowed ? images.filter(inExport) : images;
  const exportCount = countUnits(exportPool.filter((i) => (exportFinal ? unitFinals.has(unitOf(i))
    : exportWho === 'all' ? pickerCount(i) > 0 : unitPicks.pickers.get(unitOf(i))?.has(exportWho))));
  const exportHref = (format: 'csv' | 'txt') =>
    `/api/admin/projects/${data.project.id}/export?format=${format}&reviewer=${exportWho}${exportFinal ? '&finals=1' : ''}`;
  /** Narrowed, the list of people is too long for a link: ask for the file, then save it. */
  const exportNarrowed = (format: 'csv' | 'txt') => attempt('download the shortlist', async () => {
    const res = await fetch(exportHref(format), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: exportPool.map((i) => i.id) }),
    });
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? `shortlist.${format}`;
    save(await res.blob(), name);
  });
  const exportClick = (format: 'csv' | 'txt') => (e: React.MouseEvent) => {
    if (!narrowed) return; // a plain link does it
    e.preventDefault();
    void exportNarrowed(format);
  };

  /** What the download control acts on, as a phrase: "all photos", "Alice's selects". */
  const downloadPhrase =
    filter.kind === 'mine' ? 'my selects'
      : filter.kind === 'any' ? 'all selects'
        : filter.kind === 'final' ? 'Final selects'
        : filter.kind === 'notes' ? 'photos with notes'
        : filter.kind === 'dup' ? 'possible duplicates'
          : filter.kind === 'reviewer' ? `${reviewers.find((r) => r.id === filter.id)?.name ?? 'their'}'s selects`
            : 'all photos';
  /** A client's view-only link to Final selects: nothing but those photos. */
  const finalsLink = !!data.view?.finals;
  const capitalised = downloadPhrase.charAt(0).toUpperCase() + downloadPhrase.slice(1);
  const canDownload = !viewOnly && (admin || data.project.allowDownloads);

  const startZip = async () => {
    if (dl && !dl.error && dl.done < dl.total) return;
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
      const parts = await downloadZip(items, `${data.project.name} - ${capitalised}`,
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
    if (dl && !dl.error && dl.done < dl.total) return;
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
          <button className="ghost download-btn closes-menu" onClick={() => { setShareOpen(false); startZipNamed(); }}
            disabled={!!dl && !dl.error && dl.done < dl.total}>
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M3 13.5h10" fill="none" stroke="currentColor"
                strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="side-name">Download {downloadPhrase}</span>
            <span className="meta">{num(visible.length)}</span>
          </button>
  ) : null;

  const shareBase = data.project.slug ? `${location.origin}/p/${data.project.slug}` : null;
  /** The reviewer link for the current view: where a client lands when they open it. */
  const shareTarget: { url: string; label: string; hiddenPerson?: boolean } | null = (() => {
    if (!shareBase) return null;
    const personLink = (id: string) => {
      const r = reviewers.find((x) => x.id === id);
      return { url: `${shareBase}?person=${id}&shared=1`, label: `${r?.name ?? 'their'}'s selects`, hiddenPerson: !!r?.hidden };
    };
    if (mode !== 'browse') return { url: shareBase, label: 'all photos' };
    switch (filter.kind) {
      case 'mine': return personLink(data.me.id);
      case 'reviewer': return personLink(filter.id);
      case 'any': return { url: `${shareBase}?show=all&shared=1`, label: 'all selects' };
      case 'final': return { url: `${shareBase}?show=final&shared=1`, label: 'Final selects' };
      default: return { url: shareBase, label: 'all photos' };
    }
  })();

  /** Owner: whose selects a view-only link would show for the current view, if any ('final' = Final selects). */
  const viewKey: string | null = !admin || mode !== 'browse' ? null
    : filter.kind === 'mine' ? data.me.id
      : filter.kind === 'reviewer' ? filter.id
        : filter.kind === 'any' ? 'all' : filter.kind === 'final' ? 'final' : null;

  /** For the person who opened a shared link: what they were sent. */
  const sharedLabel = (() => {
    if (!shareNote) return null;
    if (arrival.album) return data.albums.find((a) => a.slug === arrival.album)?.name ?? null;
    const f = initialView.filter;
    if (f.kind === 'reviewer') {
      const r = reviewers.find((x) => x.id === f.id);
      return r ? `${r.name}'s selects` : null;
    }
    if (f.kind === 'any') return 'All selects';
    if (f.kind === 'final') return 'Final selects';
    return null;
  })();

  const viewLabel =
    mode === 'stats' ? 'People & stats'
      : mode === 'upload' ? 'Add photos'
        : filter.kind === 'mine' ? 'My selects'
          : filter.kind === 'any' ? 'All selects'
            : filter.kind === 'final' ? 'Final selects'
            : filter.kind === 'notes' ? 'Notes'
            : filter.kind === 'dup' ? 'Possible duplicates'
              : filter.kind === 'reviewer' ? (reviewers.find((r) => r.id === filter.id)?.name ?? 'Selects')
                : casting ? 'All talent' : 'All photos';
  const viewCount = mode === 'browse' ? countUnits(visible) : null;

  /** Copy link, private link and delete for one album, behind a ⋯ (an album's header, or the agency picked in a casting). */
  const albumActions = (album: GalleryData['albums'][number], i: number) => (
    <span className="album-menu">
      <button
        className="text-btn album-menu-btn"
        aria-label={`${album.name}: links and delete`}
        aria-haspopup="menu"
        aria-expanded={albumMenu === album.id}
        onClick={() => setAlbumMenu(albumMenu === album.id ? null : album.id)}
      >
        ⋯
      </button>
      {albumMenu === album.id && (
        <span className="album-menu-list" role="menu">
          {shareBase && (
            <button
              role="menuitem"
              title="The full project, opened at this album"
              onClick={async () => {
                if (!(await copyLink(`${shareBase}?album=${album.slug}&shared=1`))) return;
                setCopiedAlbum(album.id);
                setTimeout(() => {
                  setCopiedAlbum((c) => (c === album.id ? null : c));
                  setAlbumMenu((m) => (m === album.id ? null : m));
                }, 900);
              }}
            >
              {copiedAlbum === album.id ? 'Copied' : 'Copy link'}
            </button>
          )}
          <button
            role="menuitem"
            title="A link to this album only, optionally with its own password"
            onClick={() => { setAlbumMenu(null); setSharing(sharing === album.id ? null : album.id); }}
          >
            {sharing === album.id ? 'Hide private link' : 'Private link'}
          </button>
          <button role="menuitem" className="danger" onClick={async () => {
            setAlbumMenu(null);
            const n = images.filter((x) => x.album === i).length;
            if (!window.confirm(`Delete album "${album.name}" and its ${n} images, with their selects and notes? This cannot be undone.`)) return;
            if (!(await attempt('delete the album', () => api(`/api/admin/albums/${album.id}`, { method: 'DELETE' })))) return;
            setAgency(null);
            void loadGallery();
          }}>Delete album</button>
        </span>
      )}
    </span>
  );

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
    ? <span title={`${num(t.mine)} picked by you, of ${num(t.n)}`}><span className="mine-n">♥ {num(t.mine)}</span> · {num(t.n)}</span>
    : num(t.n));
  const albumLink = (i: number, label: string) => {
    const a = data.albums[i]!;
    // Totals, not the filtered view: the sidebar is a map of the whole
    // shoot and shouldn't read "0" everywhere because a filter is active.
    const total = albumTotals.get(i) ?? { n: 0, mine: 0 };
    return (
      <button
        key={a.id}
        className={`side-link${activeAlbum === i && mode === 'browse' ? ' active' : ''}`}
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
            el.scrollIntoView({ behavior: far ? 'auto' : 'smooth', block: 'start' });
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

  // A reviewer's own picks are "My selects": the list is everyone else, folded unless you're looking at one of them.
  const listedPeople = admin ? people : people.filter((r) => !r.isMe);
  const peopleShown = (peopleOpen ?? ((admin && listedPeople.length <= 6)
    || (filter.kind === 'reviewer' && listedPeople.some((r) => r.id === filter.id))));

  /** Shows a project setting at once and saves it; if that fails, says so and puts it back. */
  const saveSetting = async (to: Partial<GalleryData['project']>, before: Partial<GalleryData['project']>) => {
    const show = (x: Partial<GalleryData['project']>) => setData((d) => d && { ...d, project: { ...d.project, ...x } });
    show(to);
    const ok = await attempt('save that setting', () => api(`/api/admin/projects/${data.project.id}/settings`, {
      method: 'POST', body: JSON.stringify(to),
    }));
    if (!ok) show(before);
    return ok;
  };
  /** The view-only link for these selects: the one there is, or a new one in its place. */
  const getViewLink = (key: string, rotate = false) => attempt('make the link', async () => {
    const r = await api<{ token: string }>(`/api/admin/projects/${data.project.id}/view-link`, {
      method: 'POST', body: JSON.stringify({ reviewerId: key === 'all' ? null : key, rotate }),
    });
    setViewTokens((t) => ({ ...t, [key]: r.token }));
  });
  const albumTitle = data.albums.length === 1 && !admin && !data.project.slug ? data.albums[0]!.name : null;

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
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <rect x="2" y="3" width="12" height="2" rx="1" />
            <rect x="2" y="7" width="12" height="2" rx="1" />
            <rect x="2" y="11" width="12" height="2" rx="1" />
          </svg>
        </button>
      </div>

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
        {albumTitle && <p className="meta" style={{ margin: '0 0 4px' }}>{albumTitle}</p>}
        {viewOnly && !finalsLink && <p className="meta" style={{ margin: '0 0 4px' }}>Selects</p>}
        {admin && data.project.archived && <p className="meta" style={{ margin: '0 0 4px' }}>Archived</p>}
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
            <button className="side-share closes-menu" aria-haspopup="dialog" onClick={() => setShareOpen(true)}>Share &amp; export</button>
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
              className={`side-link final-bucket${filter.kind === 'final' && mode !== 'stats' ? ' active' : ''}`}
              aria-label={`Final selects, ${finalCount}`}
              title="The list everyone agrees on. Drag photos here; ⌘- or shift-click picks several."
              onClick={() => { setFilter({ kind: 'final' }); setAgency(null); setMode('browse'); }}
            >
              <span className="final-dot" aria-hidden="true" />
              <span className="side-name">Final selects</span>
              <span className="meta">{num(finalCount)}</span>
            </button>
            {finalCount === 0 && (
              <>
                <p className="meta final-hint">Hearts are your own picks. This is the list everyone agrees on.</p>
                <p className="meta final-hint hint-keys">Drag photos here. ⌘- or shift-click picks several.</p>
              </>
            )}
          </div>
        )}
        <label>Show</label>
        {/* Picking what to show starts from everyone again: an agency picked below is cleared. */}
        <nav style={{ marginBottom: 20 }}>
          {([
            { key: 'all', label: finalsLink ? 'Final selects' : casting ? 'All talent' : 'All photos', n: allTalentCount },
            { key: 'mine', label: 'My selects', n: mineCount },
            { key: 'any', label: 'All selects', n: anyCount },
            { key: 'notes', label: 'Notes', n: notesCount, title: 'Photos with retouch notes' },
          ] as const)
            .filter((f) => viewOnly ? f.key === 'all' || f.key === 'any'
              : admin || f.key === 'all' || f.key === 'mine' || f.key === 'any' || f.key === 'notes')
            // Empty filters say nothing; the one you're on stays, so it can't vanish under you.
            .filter((f) => f.key === 'all' || f.n > 0 || (filter.kind === f.key && mode !== 'stats'))
            .map((f) => (
            <button
              key={f.key}
              title={'title' in f ? f.title : undefined}
              aria-label={'title' in f ? `${f.title}, ${f.n}` : undefined}
              className={`side-link${filter.kind === f.key && mode !== 'stats' ? ' active' : ''}`}
              onClick={() => { setFilter({ kind: f.key }); setAgency(null); setMode('browse'); }}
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
              className={`side-link${filter.kind === 'reviewer' && filter.id === r.id && mode !== 'stats' ? ' active' : ''}`}
              onClick={() => { setFilter({ kind: 'reviewer', id: r.id }); setAgency(null); setMode('browse'); }}
            >
              <span className="side-name">
                {r.name}{r.isMe && <span className="you"> · you</span>}
                {admin && r.hidden && <span className="you" title="Hidden from other reviewers"> · hidden</span>}
              </span>
              <span className="meta">{num(r.count)}</span>
            </button>
          ))}
        </nav>

        <label>{casting ? 'Agencies' : 'Albums'}</label>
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
                className={`side-link${agency === ag.label && mode === 'browse' ? ' active' : ''}`}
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
            {(
              <nav className="side-tools">
                <button
                  className={`side-link${mode === 'stats' ? ' active' : ''}`}
                  onClick={() => setMode(mode === 'stats' ? 'browse' : 'stats')}
                >
                  <span className="side-name">People &amp; stats</span>
                </button>
                {!casting && dupCount > 0 && (
                  <button
                    className={`side-link${filter.kind === 'dup' && mode !== 'stats' ? ' active' : ''}`}
                    onClick={() => { setFilter({ kind: 'dup' }); setMode('browse'); }}
                    title="Different files that point at the same RAW, or the same file uploaded twice"
                  >
                    <span className="side-name">Possible duplicates</span>
                    <span className="meta">{num(dupCount)}</span>
                  </button>
                )}
              </nav>
            )}
          </div>
        ) : viewOnly ? null : (
          <div className="side-foot">
            {downloadButton}
          </div>
        )}
      </aside>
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
                  showFinalToast(missing === 0 ? 'Upload finished'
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
          <p className="sub" style={{ padding: '24px 0' }}>No photos here yet. Check back soon.</p>
        )}
        {mode === 'browse' && filter.kind === 'dup' && visible.length > 0 && (
          <p className="meta" style={{ margin: '4px 0 16px', maxWidth: 640 }}>
            Frames that would match the same RAW in Capture One (e.g. <span className="mono">X.jpg</span> and{' '}
            <span className="mono">X 1.jpg</span>), or the same file uploaded twice. Delete the copy you don't want.
          </p>
        )}
        {mode === 'browse' && visible.length === 0 && images.length > 0 && casting && query.trim() !== '' && (
          <p className="sub" style={{ padding: '24px 0' }}>
            No one named “{query.trim()}”{filter.kind === 'all' && agency === null && who === 'all' ? '' : ' in this view'}.{' '}
            <button className="text-btn" onClick={() => setQuery('')}>Clear search</button>
          </p>
        )}
        {mode === 'browse' && filter.kind !== 'all' && visible.length === 0 && !(casting && query.trim()) && (
          <p className="sub" style={{ padding: '24px 0' }}>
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
          const whose = filter.kind === 'mine' ? 'my selects'
            : filter.kind === 'reviewer' ? `${reviewers.find((x) => x.id === filter.id)?.name ?? 'their'}'s selects` : 'all selects';
          return (
            <div className="final-all-row">
              {out.length > 0 ? (
                <button className="final-all" onClick={() => { addFinals(out.map((t) => t.id)); if (n > 0) setPicked(new Set()); }}>
                  <span className="final-dot" aria-hidden="true" />
                  {n > 0 ? `Add ${num(out.length)} picked to Final selects`
                    : out.length === tiles.length ? `Add ${whose} (${num(out.length)}) to Final selects`
                      : `Add the ${num(out.length)} of ${whose} not in Final selects yet`}
                </button>
              ) : (
                <span className="meta final-all-done"><span className="final-dot" aria-hidden="true" />
                  {n > 0 ? `All ${num(n)} picked are in Final selects` : `All of ${whose} (${num(tiles.length)}) are in Final selects`}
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
                  {mineHere > 0 && ` · ${num(mineHere)} picked by you`}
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
          const photos = byAlbum.get(i) ?? [];
          if (photos.length === 0 && (filter.kind !== 'all' || (casting && query.trim()))) return null;
          const list = tilesFor(photos);
          const mineHere = list.filter((x) => x.mine).length;
          return (
            <section key={album.id} ref={(el) => { sectionRefs.current[i] = el; }}>
              <header className="section-head">
                <h3>{album.name}</h3>
                <span className="meta">
                  {num(list.length)} {list.length === 1 ? 'image' : 'images'}
                  {mineHere > 0 && ` · ${num(mineHere)} picked by you`}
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
                onToggle={viewOnly ? undefined : casting ? toggleTile : toggle}
                pickersOf={pickersOf}
                onFinal={finalsOn ? toggleFinalTile : undefined}
                onDragTile={finalsOn ? onDragTile : undefined}
                onDragEnd={endDrag}
                picked={finalsOn ? picked : undefined}
                onPick={finalsOn ? onPick : undefined}
                onDownload={canDownload ? downloadFrame : undefined}
                showNames={admin && filter.kind === 'dup'}
                caption={casting ? (img) => ({ title: talentName(img) }) : undefined}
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
            <svg viewBox="0 0 16 16" width="28" height="28" aria-hidden="true">
              <path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <strong>{dropOver ? 'Release' : 'Drop here'}</strong>
            <span>to add {dragCount === 1 ? (casting ? 'them' : 'this photo') : `${dragCount} ${casting ? 'tiles' : 'photos'}`} to Final selects</span>
          </div>
        </div>
      )}

      {(finalToast || (pickedTiles.length > 0 && mode === 'browse')) && (
        <div className={`float-stack${dl ? ' above-dl' : ''}`}>
          {finalToast && (
            <div className="final-toast" role="status" key={finalToast.key}>
              <span>{finalToast.text}</span>
              {finalToast.undo && (
                <button className="text-btn" onClick={() => { const u = finalToast.undo; setFinalToast(null); u?.(); }}>Undo</button>
              )}
            </div>
          )}
          {pickedTiles.length > 0 && mode === 'browse' && (
            <div className="pick-bar" role="toolbar" aria-label="Picked photos">
              <span><strong>{num(pickedTiles.length)}</strong> picked</span>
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
              <button className="text-btn" onClick={() => setPicked(new Set())} title="Esc">Clear</button>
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
      {admin && shareOpen && (
        <Sheet title="Share & export"
          sub={mode === 'browse' ? <>For what you're viewing now: <strong>{viewLabel}</strong></> : null}
          onClose={() => setShareOpen(false)}>
          <div className="sheet-body">
            {data.project.slug && (
              <>
                <h3>Reviewer link · opens on {shareTarget?.label}</h3>
                <p className="meta">They can look, heart, leave notes and build Final selects.</p>
                <CopyLink url={shareTarget?.url ?? `${location.origin}/p/${data.project.slug}`} />
                {shareTarget?.hiddenPerson && (
                  <p className="meta" style={{ margin: '8px 0 0' }}>
                    This person is hidden from reviewers, so the link opens on all photos.
                  </p>
                )}
              </>
            )}
            {viewKey && (
              <>
                <h3>View-only link · {shareTarget?.label}</h3>
                <p className="meta">{viewKey === 'final'
                  ? 'For a client: only the photos in Final selects, as they are whenever it\'s opened. They can\'t see who picked what, or anything else in the project.'
                  : 'Opens on these, but the whole project and everyone\'s selects can be browsed too. Nothing can be changed.'}</p>
                {viewTokens[viewKey] ? (
                  <>
                    <CopyLink url={`${location.origin}/v/${viewTokens[viewKey]}`} />
                    <p className="meta" style={{ margin: '8px 0 0' }}>
                      <button className="text-btn" onClick={() => {
                        if (window.confirm('Replace this view-only link? The current one stops working for everyone who has it.')) void getViewLink(viewKey, true);
                      }}>Replace link</button>
                    </p>
                  </>
                ) : (
                  <button className="ghost" 
                    title="A read-only page for a client, opening on these selects"
                    onClick={() => void getViewLink(viewKey)}>
                    Get view-only link
                  </button>
                )}
              </>
            )}
        {images.length > 0 && casting && (
          <>
            <h3>Shortlist · {exportLabel} ({num(exportCount)})</h3>
            <div className="export-row">
              <a href={exportHref('csv')} download onClick={exportClick('csv')} aria-disabled={exportCount === 0}
                title="Name, agency, portfolio, status and who picked them — opens in Numbers or Excel">
                Download shortlist
              </a>
            </div>
            <p className="meta export-more">
              <a href={exportHref('txt')} download onClick={exportClick('txt')} aria-disabled={exportCount === 0}>Names only</a>
            </p>
          </>
        )}
        {images.length > 0 && !casting && (
          <>
            <h3>Capture One · {exportLabel} ({num(exportCount)})</h3>
            <div className="export-row">
              <a href={exportHref('csv')} download aria-disabled={exportCount === 0}
                title="Downloads a file for Scripts → Import Review Selects in Capture One">
                Send to Capture One
              </a>
            </div>
            <p className="meta export-more">
              <a href={exportHref('txt')} download aria-disabled={exportCount === 0}>Filenames only</a>
              {' · '}
              <button className="text-btn" aria-expanded={c1Help} onClick={() => setC1Help((v) => !v)}>
                {c1Help ? 'Hide script setup' : 'Get the script'}
              </button>
            </p>
            {c1Help && (
              <div className="meta c1-help">
                <p>Once per computer:</p>
                <ol>
                  <li>
                    <a href="/capture-one/import-review-selects.scpt" download="Import Review Selects.scpt">
                      Download the script
                    </a>
                  </li>
                  <li>In Capture One, choose Scripts → Open Scripts Folder and drag it in</li>
                  <li>Choose Scripts → Update Scripts Menu</li>
                </ol>
                <p>Then each time: Send to Capture One here, and in Capture One choose
                  Scripts → Import Review Selects and pick the file you just downloaded.</p>
              </div>
            )}
          </>
        )}

        {notesCount > 0 && (
          <>
            <h3 title="Each photo with its marks drawn on and its notes numbered beside it">
              Retouch sheet · {sheetFrames.length} {sheetFrames.length === 1 ? 'photo' : 'photos'}
            </h3>
            <div className="export-row">
              <button className="export-btn" disabled={sheetFrames.length === 0 || (!!dl && !dl.error && dl.done < dl.total)}
                title="One page per photo: the photo with its marks, notes beside it"
                onClick={() => { setShareOpen(false); void startSheet('pdf'); }}>PDF</button>
              <button className="export-btn" disabled={sheetFrames.length === 0 || (!!dl && !dl.error && dl.done < dl.total)}
                title="Each photo as a JPEG with its marks drawn on, plus a text file of the notes"
                onClick={() => { setShareOpen(false); void startSheet('zip'); }}>Marked JPEGs</button>
            </div>
            <label className="radio setting">
              <input type="checkbox" checked={sheetResolved} onChange={(e) => setSheetResolved(e.target.checked)} />
              <span>Include resolved notes</span>
            </label>
          </>
        )}

            {downloadButton && (
              <>
                <h3>Photos</h3>
                {downloadButton}
              </>
            )}
            <button className="ghost settings-toggle" aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen((v) => !v)}>
              {settingsOpen ? 'Hide project settings' : 'Project settings'}
            </button>
            {settingsOpen && <div className="settings-panel">
            {data.project.slug && (
              <LinkAccess<{ slug: string; hasPassword: boolean }>
                path={`/api/admin/projects/${data.project.id}/share`}
                hasPassword={!!data.project.hasPassword}
                note={data.project.hasPassword ? 'The reviewer link asks for a password.' : 'The reviewer link has no password: anyone with it can view.'}
                onSaved={(s) => setData((d) => d && { ...d, project: { ...d.project, ...s } })}
              />
            )}
            <label className="radio setting">
              <input
                type="checkbox"
                checked={data.project.allowDownloads}
                onChange={(e) => void saveSetting({ allowDownloads: e.target.checked }, { allowDownloads: !e.target.checked })}
              />
              <span>Reviewers can download</span>
            </label>
            <label className="radio setting" title="Names under photos, portfolio links, a brief and a shortlist export">
              <input
                type="checkbox"
                checked={casting}
                onChange={async (e) => {
                  if (await saveSetting({ kind: e.target.checked ? 'casting' : 'shoot' }, { kind: data.project.kind })) void loadGallery();
                }}
              />
              <span>Casting project</span>
            </label>

            <button
              className="ghost"
              style={{ width: '100%', marginBottom: 10 }}
              title={data.project.archived ? 'Back on the project list' : 'Off the project list, into Archive. Its links keep working.'}
              onClick={async () => {
                const archived = !data.project.archived;
                const ok = window.confirm(archived
                  ? `Archive "${data.project.name}"?\n\nIt moves off your project list into Archive. Its links keep working, and nothing in it changes. You can restore it any time.`
                  : `Restore "${data.project.name}" to your project list?`);
                if (!ok) return;
                if (!(await attempt(archived ? 'archive it' : 'restore it', () => api(`/api/admin/projects/${data.project.id}/settings`, {
                  method: 'POST', body: JSON.stringify({ archived }),
                })))) return;
                if (archived) onBack?.();
                else setData((d) => d && { ...d, project: { ...d.project, archived } });
              }}
            >
              {data.project.archived ? 'Move back to Projects' : 'Archive project'}
            </button>

            <button
              className="ghost danger"
              style={{ marginBottom: 10 }}
              onClick={async () => {
                const others = reviewers.filter((r) => !r.isMe).length;
                const emptied = [...new Set(Object.values(data.followed ?? {}).flat())];
                const picks = Object.values(selectedBy).reduce((n, ids) => n + ids.length, 0);
                // Two steps: say exactly what goes, then make them type it.
                const first = window.confirm(
                  `Reset "${data.project.name}"?\n\n` +
                  `• ${picks} ${picks === 1 ? 'select' : 'selects'} will be cleared, including yours\n` +
                  `• Final selects (${images.filter((i) => i.final).length}) will be emptied\n` +
                  `• ${others} ${others === 1 ? 'reviewer' : 'reviewers'} will be removed (you stay), with their notes\n\n` +
                  `Photos, albums, your notes, client links and settings are kept. This cannot be undone.` +
                  (emptied.length ? `\n\nClient pages that follow someone's selects will be left empty: ${emptied.join(', ')}.` : ''),
                );
                if (!first) return;
                const typed = window.prompt('To confirm, type RESET');
                if (typed?.trim().toUpperCase() !== 'RESET') return;
                if (!(await attempt('reset it', () => api(`/api/admin/projects/${data.project.id}/reset`, {
                  method: 'POST', body: JSON.stringify({ confirm: 'RESET' }),
                })))) return;
                setFilter({ kind: 'all' });
                void loadGallery();
              }}
            >
              Reset selects &amp; reviewers
            </button>

            <button
              className="ghost danger"
              onClick={async () => {
                const ok = window.confirm(
                  `Delete "${data.project.name}"?\n\n${data.albums.length} albums and ${images.length} images will be permanently removed, along with every select, note and reviewer, and its links stop working. This cannot be undone.` +
                  (data.project.archived ? '' : '\n\nTo keep it out of the way instead, choose Archive project.'),
                );
                if (!ok) return;
                if (window.prompt(`To delete "${data.project.name}", type DELETE`)?.trim().toUpperCase() !== 'DELETE') return;
                if (await attempt('delete it', () => api(`/api/admin/projects/${data.project.id}`, { method: 'DELETE' }))) onBack?.();
              }}
            >
              Delete project
            </button>
            </div>}
          </div>
        </Sheet>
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
