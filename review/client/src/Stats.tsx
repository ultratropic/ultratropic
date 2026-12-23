import { num } from './ui';

interface Album { id: string; name: string }
interface Reviewer { id: string; name: string; isMe: boolean; count: number; lastSeen?: number; hidden?: boolean }
interface Img { id: string; album: number; selects: number }

function ago(ms?: number): string {
  if (!ms) return '—';
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 2) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * Plain counts, no score, in the gallery's own units (photos in a shoot, models
 * in a casting), so a number here always matches the sidebar.
 */
export default function Stats({
  albums,
  images,
  reviewers,
  unitOf,
  pickersOf,
  finalUnits,
  casting = false,
  onHide,
  onRemove,
}: {
  albums: Album[];
  images: Img[];
  reviewers: Reviewer[];
  /** What a select counts toward: the photo, or the model it's of. */
  unitOf: (img: Img) => string;
  pickersOf: (unit: string) => Set<string> | undefined;
  /** Units in the shared Final selects. */
  finalUnits: Set<string>;
  casting?: boolean;
  onHide: (id: string, hidden: boolean) => void;
  onRemove: (r: Reviewer) => void;
}) {
  const active = reviewers.filter((r) => r.count > 0);

  const rows = albums.map((a, i) => {
    const units = [...new Set(images.filter((img) => img.album === i).map(unitOf))];
    const n = (u: string) => pickersOf(u)?.size ?? 0;
    return {
      name: a.name,
      total: units.length,
      selected: units.filter((u) => n(u) > 0).length,
      final: units.filter((u) => finalUnits.has(u)).length,
      per: active.map((r) => units.filter((u) => pickersOf(u)?.has(r.id)).length),
    };
  });
  const sum = (k: 'total' | 'selected' | 'final') => rows.reduce((n, r) => n + r[k], 0);

  return (
    <div style={{ maxWidth: 1000 }}>
      <h3 className="stats-title">Reviewers</h3>
      <div style={{ overflowX: 'auto' }}>
      <table className="table">
        <thead>
          <tr><th>Name</th><th className="num">Selects</th><th className="num">Last active</th><th /></tr>
        </thead>
        <tbody>
          {reviewers.map((r) => (
            <tr key={r.id} className={r.hidden ? 'is-hidden' : undefined}>
              <td>
                {r.name}
                {r.isMe && <span className="meta"> · you</span>}
                {r.hidden && <span className="meta"> · hidden from reviewers</span>}
              </td>
              <td className="num">{num(r.count)}</td>
              <td className="num meta">{ago(r.lastSeen)}</td>
              <td className="num actions">
                <button
                  className="text-btn"
                  title={r.hidden
                    ? 'Let other reviewers see their name and selects again'
                    : 'Hide their name and selects from other reviewers. You still see them.'}
                  onClick={() => onHide(r.id, !r.hidden)}
                >
                  {r.hidden ? 'Show' : 'Hide'}
                </button>
                {!r.isMe && (
                  <button className="text-btn danger" onClick={() => onRemove(r)}>Remove</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>

      <h3 className="stats-title">By album</h3>
      <div style={{ overflowX: 'auto' }}>
        <table className="table">
          <thead>
            <tr>
              <th>Album</th>
              <th className="num">{casting ? 'People' : 'Images'}</th>
              <th className="num">Selected</th>
              <th className="num">Final selects</th>
              {active.map((r) => <th key={r.id} className="num">{r.name}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name}>
                <td>{r.name}</td>
                <td className="num">{num(r.total)}</td>
                <td className="num">{r.selected ? num(r.selected) : '—'}</td>
                <td className="num">{r.final ? num(r.final) : '—'}</td>
                {r.per.map((n, i) => <td key={i} className="num">{n ? num(n) : '—'}</td>)}
              </tr>
            ))}
            <tr className="total">
              <td>Total</td>
              <td className="num">{num(sum('total'))}</td>
              <td className="num">{num(sum('selected'))}</td>
              <td className="num">{num(sum('final'))}</td>
              {active.map((r) => <td key={r.id} className="num">{num(r.count)}</td>)}
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
