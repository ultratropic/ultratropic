import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from './api';
import type { Img } from './Grid';
import type { NotesApi } from './NotesPanel';
import type { ShareState } from './SharePanel';
import type { TalentGroup } from '../../shared/names';
import type { Note } from '../../shared/notes';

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
export interface RemovedFinal { id: string; by: string | null; at: number }
/** One frame in Final selects, from the server. */
interface FinalRow { id: string; by: string | null; mine: boolean }
const finalState = (f?: FinalRow) =>
  f ? { final: true, finalBy: f.mine ? 'You' : f.by, finalMine: f.mine } : { final: false, finalBy: null, finalMine: false };
export type FinalState = ReturnType<typeof finalState>;

export interface Album extends ShareState { id: string; name: string; slug: string }
export interface Reviewer { id: string; name: string; isMe: boolean; count: number; lastSeen?: number; hidden?: boolean }

export interface GalleryData {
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

/**
 * A project's photos and everyone's selects: loading them, saving your own hearts,
 * notes and Final selects, and picking up what others change.
 */
export function useGalleryData({ base, admin, viewOnly, finalsOn, onLoad }: {
  base: string;
  admin: boolean;
  viewOnly: boolean;
  finalsOn: boolean;
  /** Each time the gallery has loaded, before it's shown. */
  onLoad: (d: GalleryData) => void;
}) {
  const [data, setData] = useState<GalleryData | null>(null);
  const [images, setImages] = useState<GalleryImg[]>([]);
  const [selectedBy, setSelectedBy] = useState<Record<string, string[]>>({});
  const imagesRef = useRef<GalleryImg[]>([]);
  useEffect(() => { imagesRef.current = images; }, [images]);
  const [loadError, setLoadError] = useState('');
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;
  /**
   * Your own changes (hearts and finals) on their way to the server, and a count
   * that moves with every one: a refresh that overlaps any of them is thrown away.
   */
  const changesPending = useRef(0);
  const changesEpoch = useRef(0);
  /** Which version of others' changes this page has; '' asks for everything again. */
  const liveStamp = useRef('');

  /** A short message at the foot of the screen, with Undo when there's something to undo. */
  const [toast, setToast] = useState<{ text: string; undo?: () => void; key: number } | null>(null);
  const toastTimer = useRef(0);
  const showToast = useCallback((text: string, undo?: () => void) => {
    clearTimeout(toastTimer.current);
    setToast({ text, undo, key: Date.now() });
    toastTimer.current = window.setTimeout(() => setToast(null), undo ? 7000 : 4500);
  }, []);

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
        showToast("Couldn't refresh the photos. Check your connection and reload the page.");
        return;
      }
      setLoadError(err instanceof ApiError && err.status === 404
        ? viewOnly ? 'This link is no longer active.' : 'This project no longer exists.'
        : 'Could not load the gallery. Check your connection and try again.');
      return;
    }
    setData(d);
    onLoadRef.current(d);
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
  }, [base, onRemoved, viewOnly, showToast]);

  useEffect(() => { void loadGallery(); }, [loadGallery]);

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
   * Heart toggles, per frame, are optimistic and strictly ordered.
   *
   * The heart flips on click; the request follows. Requests for the same frame
   * are chained, so a quick on-off (a double-click, fast taps) reaches the server
   * in the order it happened, and only the latest request's answer is applied —
   * an earlier one arriving late can't flip the heart back to a stale state.
   * State is read from a ref updated in the same tick, never from inside a
   * setState updater, which runs later and would see yesterday's value.
   */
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
          if (!onRemoved(err)) showToast("Couldn't save your heart. Check your connection and try again.");
        } finally {
          entry.pending--;
          changesPending.current--;
          changesEpoch.current++;
        }
      });
    },
    [base, data, onRemoved, showToast],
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
        if (!onRemoved(err)) showToast("Couldn't save Final selects. Check your connection and try again.");
      } finally {
        for (const id of ids) {
          const s = finalSaved.current.get(id);
          if (s && --s.pending === 0) finalSaved.current.delete(id);
        }
        changesPending.current--;
        changesEpoch.current++;
      }
    });
  }, [base, onRemoved, patchFinals, showToast]);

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

  const deleteImage = useCallback(async (id: string) => {
    await api(`/api/admin/images/${id}`, { method: 'DELETE' });
    setImages((list) => list.filter((img) => img.id !== id));
    setSelectedBy((m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.filter((x) => x !== id)])));
    // Duplicate flags are computed across the project on the server; deleting one
    // of a pair un-flags the survivor, so refresh rather than guess.
    void loadGallery();
  }, [loadGallery]);

  return {
    data, setData, images, setImages, imagesRef, selectedBy,
    loadGallery, loadError, retry: () => { setLoadError(''); void loadGallery(); },
    toast, setToast, showToast,
    needName, nameAsk, setNameAsk, cancelName,
    notesApi, onNotesChanged, toggle, sendFinals, deleteImage,
  };
}
