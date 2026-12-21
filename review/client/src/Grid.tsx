import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

export interface Img {
  id: string;
  filename: string;
  thumb: string;
  preview: string;
  w: number;
  h: number;
  selects?: number;
  mine?: boolean;
  /** Casting: who this is, their portfolio, and a status line. */
  name?: string | null;
  link?: string | null;
  info?: string | null;
  /** Casting: how many photos of this model the tile stands for. */
  count?: number;
  /** Retouch notes on this frame: all, and still open. */
  notes?: number;
  notesOpen?: number;
  /** In the project's shared Final selects. */
  final?: boolean;
  /** Who added it to Final selects ("You" for yourself); null if unknown or hidden. */
  finalBy?: string | null;
}

interface Row {
  items: Array<{ img: Img; w: number; h: number }>;
  height: number;
  top: number;
}

const GAP = 6;
const TARGET_ROW_HEIGHT = 260;
const OVERSCAN = 900; // px of off-screen rows to keep mounted
const CAPTION_HEIGHT = 24; // px under each row when tiles carry a caption (one line: name · agency)

/**
 * Justified rows, the layout every photo tool converges on: each row is scaled to
 * fill the width at roughly a target height, so frames keep their true aspect ratio
 * and nothing is cropped. Portrait and landscape can then sit side by side.
 */
function layout(images: Img[], containerWidth: number, caption = 0, target = TARGET_ROW_HEIGHT, maxPerRow = Infinity): { rows: Row[]; total: number } {
  const rows: Row[] = [];
  let current: Img[] = [];
  let ratioSum = 0;
  let top = 0;

  const flush = (isLast: boolean) => {
    if (!current.length) return;
    const gaps = GAP * (current.length - 1);
    const available = containerWidth - gaps;
    // A trailing row keeps the target height rather than stretching to fill.
    const height = isLast
      ? Math.min(target, available / ratioSum)
      : available / ratioSum;
    rows.push({
      items: current.map((img) => ({
        img,
        w: Math.round((img.w / img.h) * height),
        h: Math.round(height),
      })),
      height: Math.round(height),
      top,
    });
    top += Math.round(height) + caption + GAP;
    current = [];
    ratioSum = 0;
  };

  for (const img of images) {
    current.push(img);
    ratioSum += img.w / img.h;
    const gaps = GAP * (current.length - 1);
    if ((containerWidth - gaps) / ratioSum <= target || current.length >= maxPerRow) flush(false);
  }
  flush(true);
  return { rows, total: top };
}

/** Who picked a frame, for the initials beside its heart. */
export interface Picker { name: string; initials: string; me: boolean }

/** "Matthew Ellenberger" → ME, "Matthew" → M. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const first = [...words[0]!][0] ?? '';
  const last = words.length > 1 ? [...words[words.length - 1]!][0] ?? '' : '';
  return (first + last).toUpperCase();
}

/**
 * The heart is yours alone: filled and red if you picked the frame, an outline
 * if you didn't. Anyone else's pick shows as their initials beside it in small
 * circles (yours in red), up to three, then "+N".
 */
function HeartBadge({ img, onToggle, pickers }: { img: Img; onToggle: (id: string) => void; pickers: Picker[] }) {
  const n = img.selects ?? 0;
  const names = pickers.map((p) => (p.me ? 'You' : p.name)).join(', ');
  const label = img.mine
    ? `Deselect ${img.filename}${names ? ` (selected by ${names})` : ''}`
    : `Select ${img.filename}${names ? ` (selected by ${names})` : ''}`;
  const showWho = pickers.some((p) => !p.me);
  const shown = pickers.slice(0, 3);
  return (
    <span className="tile-picks">
      {showWho && (
        <span className="who-dots" title={`Selected by ${names}`} aria-hidden="true">
          {shown.map((p, i) => (
            <span key={`${i}-${p.name}`} className={`who-dot${p.me ? ' me' : ''}`}>{p.initials}</span>
          ))}
          {pickers.length > 3 && <span className="who-dot more">+{pickers.length - 3}</span>}
        </span>
      )}
      <button
        className={`heart${img.mine ? ' on' : ''}${n > 0 ? ' picked' : ''}`}
        aria-pressed={!!img.mine}
        aria-label={label}
        title={names ? `Selected by ${names}` : 'Select'}
        onClick={(e) => { e.stopPropagation(); onToggle(img.id); }}
      >
        {img.mine ? '\u2665\uFE0E' : '\u2661\uFE0E'}
      </button>
    </span>
  );
}

export default function Grid({
  images,
  onOpen,
  onToggle,
  onDelete,
  onDownload,
  onFinal,
  onDragTile,
  onDragEnd,
  picked,
  onPick,
  pickersOf,
  showNames = false,
  caption,
  rowHeight = TARGET_ROW_HEIGHT,
  center = false,
  maxPerRow,
}: {
  images: Img[];
  onOpen: (index: number) => void;
  onToggle?: (id: string) => void;
  /** Owner only; shown where deleting is the point, e.g. reviewing duplicates. */
  onDelete?: (img: Img) => void;
  /** Download this one frame; bottom-left on hover, where Delete isn't. */
  onDownload?: (img: Img) => void;
  /** Add to or take out of Final selects; also makes tiles draggable onto the sidebar bucket. */
  onFinal?: (id: string) => void;
  /** A tile started being dragged (desktop): the page decides what goes with it. */
  onDragTile?: (img: Img, e: React.DragEvent, thumb: HTMLImageElement | null) => void;
  onDragEnd?: () => void;
  /** Tiles picked with ⌘- or shift-click, to drag or act on together. */
  picked?: Set<string>;
  /** ⌘/Ctrl-click toggles one; shift-click picks the run from the last one. */
  onPick?: (id: string, range: boolean) => void;
  /** Who picked a tile, you first; asked only for tiles on screen. */
  pickersOf?: (img: Img) => Picker[];
  /** Filenames on the tiles — what tells two near-identical frames apart. */
  showNames?: boolean;
  /** One line under each photo (casting: name · agency). */
  caption?: (img: Img) => { title: string; tag?: string | null };
  /** Roughly how tall each row is. */
  rowHeight?: number;
  /** Centre a short last row instead of starting it at the left. */
  center?: boolean;
  /** At most this many photos to a row. */
  maxPerRow?: number;
}) {
  const captionHeight = caption ? CAPTION_HEIGHT : 0;
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [range, setRange] = useState({ top: 0, bottom: 0 });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    ro.observe(el);
    setWidth(el.getBoundingClientRect().width);
    return () => ro.disconnect();
  }, []);

  /**
   * Track the visible window in THIS grid's own coordinates, from its live
   * bounding rect. offsetTop is relative to the offset parent, not the document,
   * so with one grid per album section every section computed an offset near
   * zero, thought it was on screen, and mounted all its tiles.
   *
   * Measured synchronously rather than inside requestAnimationFrame: rAF is
   * paused in a background tab, which would freeze the window wherever it last
   * landed. Re-rendering only when the window has moved a meaningful distance
   * keeps the cost of measuring on every scroll event down.
   */
  const lastRange = useRef({ top: NaN, bottom: NaN });
  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const { top } = el.getBoundingClientRect();
    const next = { top: -top - OVERSCAN, bottom: -top + window.innerHeight + OVERSCAN };
    const last = lastRange.current;
    if (Math.abs(next.top - last.top) < 120 && Math.abs(next.bottom - last.bottom) < 120) return;
    lastRange.current = next;
    setRange(next);
  }, []);
  // A grid can come on screen without any scrolling: a filter shrinks the albums
  // above it, a panel closes. So look again after every render, not only on
  // scroll, or an album sits there blank until someone scrolls.
  useLayoutEffect(update);
  useEffect(() => {
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [update]);

  const { rows, total } = useMemo(
    () => (width > 0 ? layout(images, width, captionHeight, rowHeight, maxPerRow) : { rows: [], total: 0 }),
    [images, width, captionHeight, rowHeight, maxPerRow],
  );

  // Index of each image, so a click can open the viewer at the right position.
  const indexOf = useMemo(() => {
    const m = new Map<string, number>();
    images.forEach((img, i) => m.set(img.id, i));
    return m;
  }, [images]);

  const visible = rows.filter((r) => r.top + r.height + captionHeight >= range.top && r.top <= range.bottom);

  return (
    <div ref={ref} style={{ position: 'relative', height: total }}>
      {visible.map((row) => (
        <div
          key={row.top}
          style={{ position: 'absolute', top: row.top, left: 0, ...(center ? { right: 0, justifyContent: 'center' } : {}), display: 'flex', gap: GAP }}
        >
          {row.items.map(({ img, w, h }) => (
            <div key={img.id} style={{ width: w }}>
            <div
              className={`tile${img.mine ? ' selected' : ''}${img.final ? ' final' : ''}${picked?.has(img.id) ? ' picked' : ''}`}
              style={{ width: w, height: h }}
              draggable={!!onDragTile}
              onDragStart={onDragTile ? (e) => onDragTile(img, e, e.currentTarget.querySelector('img')) : undefined}
              onDragEnd={onDragTile ? () => onDragEnd?.() : undefined}
            >
              <button
                onClick={(e) => {
                  if (onPick && (e.metaKey || e.ctrlKey || e.shiftKey)) {
                    e.preventDefault();
                    onPick(img.id, e.shiftKey);
                    return;
                  }
                  onOpen(indexOf.get(img.id)!);
                }}
                title={img.filename}
                style={{
                  width: '100%', height: '100%', padding: 0, border: 'none', borderRadius: 0,
                  background: 'var(--line)', cursor: 'pointer', overflow: 'hidden', display: 'block',
                }}
              >
                <img
                  src={`/i/${img.thumb}`}
                  alt={img.filename}
                  loading="lazy"
                  decoding="async"
                  width={w}
                  height={h}
                  draggable={false}
                  style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }}
                />
              </button>
              {showNames && <span className="tile-name mono">{img.filename}</span>}
              {onDownload && !onDelete && (
                <button
                  className="tile-download"
                  aria-label={`Download ${img.filename}`}
                  title="Download"
                  onClick={(e) => { e.stopPropagation(); onDownload(img); }}
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M3 13.5h10" fill="none" stroke="currentColor"
                      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
              )}
              {onDelete && (
                <button
                  className="tile-delete"
                  aria-label={`Delete ${img.filename}`}
                  onClick={(e) => { e.stopPropagation(); onDelete(img); }}
                >
                  Delete
                </button>
              )}
              {(onFinal || (img.count ?? 1) > 1) && <span className="tile-tr">
              {onFinal && (
                <button
                  className={`final-btn${img.final ? ' on' : ''}`}
                  aria-pressed={!!img.final}
                  aria-label={img.final ? `Take ${img.filename} out of Final selects` : `Add ${img.filename} to Final selects`}
                  title={img.final ? `In Final selects${img.finalBy ? ` · added by ${img.finalBy === 'You' ? 'you' : img.finalBy}` : ''}. Click to take out` : 'Add to Final selects'}
                  onClick={(e) => { e.stopPropagation(); onFinal(img.id); }}
                >
                  {img.final ? (
                    <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
                      <path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : <span aria-hidden="true">+</span>}
                  Final
                </button>
              )}
              {(img.count ?? 1) > 1 && (
                <span className="count-badge" title={`${img.count} photos`}>
                  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                    <rect x="4.5" y="2.5" width="9" height="9" rx="1" fill="none" stroke="currentColor" strokeWidth="1.4" />
                    <path d="M2.5 5v8.5H11" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                  </svg>
                  {img.count}
                </span>
              )}
              </span>}
              {(img.notes ?? 0) > 0 && (
                <span
                  className={`note-badge${img.notesOpen ? '' : ' done'}`}
                  title={img.notesOpen ? `${img.notesOpen} open ${img.notesOpen === 1 ? 'note' : 'notes'}` : 'All notes resolved'}
                >
                  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                    <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                  </svg>
                  {img.notesOpen ? img.notesOpen : '✓'}
                </span>
              )}
              {onToggle && (
                <HeartBadge img={img} onToggle={onToggle} pickers={pickersOf?.(img) ?? []} />
              )}
            </div>
            {caption && (() => {
              const c = caption(img);
              return (
                <div className="tile-caption" style={{ height: CAPTION_HEIGHT }} title={[c.title, c.tag].filter(Boolean).join(' · ')}>
                  <span className="tile-caption-title">{c.title}{c.tag && <span className="tile-caption-tag"> · {c.tag}</span>}</span>
                </div>
              );
            })()}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
