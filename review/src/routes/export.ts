import { Hono } from 'hono';
import { slugify } from '../lib/ids';
import { rawMatch, talentGroupName, talentLabel } from '../../shared/names';
import { listProjectNotes, notesLine } from '../lib/notes';
import type { Env, Vars } from '../types';

const exp = new Hono<{ Bindings: Env; Variables: Vars }>();

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/**
 * Reviewer names are the one piece of free text a stranger controls. A name like
 * =HYPERLINK(...) would execute when the CSV opens in a spreadsheet, so neutralise
 * it. Filenames are deliberately NOT touched: they must survive byte-for-byte to
 * match files back in Capture One.
 */
function safeName(name: string): string {
  return /^[=+\-@\t\r]/.test(name) ? `'${name}` : name;
}

/** EXIF times are camera-local with no zone, so print them without one. */
function localTime(ms: number | null): string {
  if (ms == null) return '';
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * GET /projects/:pid/export?format=csv|txt&reviewer=all|<id>&album=<id>&finals=1
 *
 * reviewer=all exports the union of all selects; an id exports one
 * person's. finals=1 exports the project's shared Final selects instead.
 * Rows follow gallery order: album, then frame.
 *
 * POST takes the same query plus { ids }: only the people or photos among those
 * (a casting narrowed to an agency, to Men / Women / Kids, or by name).
 */
exp.on(['GET', 'POST'], '/projects/:pid/export', async (c) => {
  const projectId = c.req.param('pid');
  const format = c.req.query('format') === 'txt' ? 'txt' : 'csv';
  const reviewerParam = c.req.query('reviewer') ?? 'all';
  const albumParam = c.req.query('album') ?? null;
  /** finals=1: the project's shared Final selects, whoever added them. */
  const finalsOnly = c.req.query('finals') === '1';
  let only: Set<string> | null = null;
  if (c.req.method === 'POST') {
    const { ids } = await c.req.json<{ ids?: unknown }>().catch(() => ({ ids: undefined }));
    if (!Array.isArray(ids) || ids.length > 20_000 || !ids.every((id) => typeof id === 'string')) return c.json({ error: 'bad request' }, 400);
    only = new Set(ids as string[]);
  }

  const project = await c.env.DB.prepare(`SELECT id, name, kind FROM projects WHERE id = ?`)
    .bind(projectId)
    .first<{ id: string; name: string; kind: string }>();
  if (!project) return c.json({ error: 'project not found' }, 404);

  const [albums, images, selections, reviewers, finals] = await Promise.all([
    c.env.DB.prepare(`SELECT id, name, seq FROM albums WHERE project_id = ? ORDER BY seq`)
      .bind(projectId)
      .all<{ id: string; name: string; seq: number }>(),
    c.env.DB.prepare(
      `SELECT i.id, i.original_filename, i.album_id, i.capture_time, i.talent_name, i.link, i.info
         FROM images i JOIN albums a ON a.id = i.album_id
        WHERE i.project_id = ?
        ORDER BY a.seq, i.seq`,
    )
      .bind(projectId)
      .all<{
        id: string; original_filename: string; album_id: string; capture_time: number | null;
        talent_name: string | null; link: string | null; info: string | null;
      }>(),
    c.env.DB.prepare(
      `SELECT image_id, reviewer_id FROM selections WHERE project_id = ? ORDER BY created_at`,
    )
      .bind(projectId)
      .all<{ image_id: string; reviewer_id: string }>(),
    c.env.DB.prepare(`SELECT id, display_name FROM reviewers WHERE project_id = ?`)
      .bind(projectId)
      .all<{ id: string; display_name: string }>(),
    c.env.DB.prepare(`SELECT image_id FROM finals WHERE project_id = ?`)
      .bind(projectId)
      .all<{ image_id: string }>(),
  ]);

  const reviewerName = new Map(reviewers.results.map((r) => [r.id, r.display_name]));
  if (reviewerParam !== 'all' && !reviewerName.has(reviewerParam)) {
    return c.json({ error: 'reviewer not in project' }, 404);
  }
  const albumName = new Map(albums.results.map((a) => [a.id, a.name]));
  if (albumParam && !albumName.has(albumParam)) return c.json({ error: 'album not in project' }, 404);

  // A casting shortlist is about people: who, which agency, where to see more.
  const casting = project.kind === 'casting';
  const talent = (img: { talent_name: string | null; original_filename: string }) =>
    talentLabel(img.talent_name, img.original_filename);

  /**
   * What a select is a vote for: a photo in a shoot, a model in a casting (any
   * of their photos, on any board) — the same units the gallery's filters use,
   * so an export holds exactly what the view shows.
   */
  const unitOf = (img: (typeof images.results)[number]) => {
    const name = casting ? talentGroupName(img.talent_name, img.original_filename) : null;
    return name ? `name:${name}` : img.id;
  };
  /** Every board a casting's person is on, in board order. */
  const boardsOf = (photos: Array<{ album_id: string }>) =>
    [...new Set(photos.map((p) => albumName.get(p.album_id) ?? ''))].filter(Boolean).join(', ');
  const unitById = new Map(images.results.map((img) => [img.id, unitOf(img)]));

  const pickers = new Map<string, string[]>();
  for (const s of selections.results) {
    const u = unitById.get(s.image_id);
    if (!u) continue;
    const list = pickers.get(u) ?? pickers.set(u, []).get(u)!;
    if (!list.includes(s.reviewer_id)) list.push(s.reviewer_id);
  }


  // Finals are by unit too: a casting person is in the finals if any of their photos is.
  const finalUnits = new Set(finals.results.map((f) => unitById.get(f.image_id)).filter((u): u is string => !!u));

  const onlyUnits = only && new Set([...only].map((id) => unitById.get(id)).filter((u): u is string => !!u));

  const chosen = images.results.filter((img) => {
    if (albumParam && img.album_id !== albumParam) return false;
    const u = unitById.get(img.id)!;
    if (onlyUnits && !onlyUnits.has(u)) return false;
    if (finalsOnly) return finalUnits.has(u);
    const who = pickers.get(u);
    if (!who) return false;
    return reviewerParam === 'all' || who.includes(reviewerParam);
  });

  const who = finalsOnly ? 'final' : reviewerParam === 'all' ? 'all' : slugify(reviewerName.get(reviewerParam)!);
  const where = albumParam ? `-${slugify(albumName.get(albumParam)!)}` : '';
  const filename = `${slugify(project.name)}-selects-${who}${where}.${format}`;

  // Retouch notes per frame, appended to the CSV as one readable column.
  const notesBy = new Map<string, Parameters<typeof notesLine>[0]>();
  if (format === 'csv') {
    for (const n of await listProjectNotes(c.env, projectId, '')) {
      (notesBy.get(n.imageId) ?? notesBy.set(n.imageId, []).get(n.imageId)!).push(n);
    }
  }
  const notesFor = (id: string) => csvField(safeName(notesLine(notesBy.get(id) ?? [])));

  let body: string;
  // One row per model in a casting (their first photo's details, all their files).
  const people = new Map<string, Array<(typeof chosen)[number]>>();
  if (casting) for (const img of chosen) (people.get(unitById.get(img.id)!) ?? people.set(unitById.get(img.id)!, []).get(unitById.get(img.id)!)!).push(img);

  if (casting && format === 'txt') {
    const rows = [...people.values()].map((photos) => `${talent(photos[0]!)} — ${boardsOf(photos)}`);
    body = rows.join('\n') + (rows.length ? '\n' : '');
  } else if (casting) {
    const lines = ['name,agency,portfolio,status,select_count,selected_by,photos,filenames,notes'];
    for (const [u, photos] of people) {
      const img = photos[0]!;
      const names = (pickers.get(u) ?? []).map((id) => safeName(reviewerName.get(id) ?? '?'));
      const notes = photos.map((p) => notesLine(notesBy.get(p.id) ?? [])).filter(Boolean).join(' | ');
      lines.push([
        csvField(safeName(talent(img))),
        csvField(safeName(boardsOf(photos))),
        csvField(img.link ?? ''),
        csvField(safeName(img.info ?? '')),
        String(names.length),
        csvField(names.join('; ')),
        String(photos.length),
        csvField(photos.map((p) => p.original_filename).join('; ')),
        csvField(safeName(notes)),
      ].join(','));
    }
    body = lines.join('\r\n') + '\r\n';
  } else if (format === 'txt') {
    // The simplest possible handoff: one original filename per line, exactly as uploaded.
    body = chosen.map((i) => i.original_filename).join('\n') + (chosen.length ? '\n' : '');
  } else {
    // Two different exports of one frame ("X.jpg" and "X 1.jpg") resolve to the same
    // RAW. Say so in the file, so the match back in Capture One is never a silent guess.
    const byRaw = new Map<string, string[]>();
    for (const img of chosen) {
      const key = rawMatch(img.original_filename).toLowerCase();
      (byRaw.get(key) ?? byRaw.set(key, []).get(key)!).push(img.original_filename);
    }

    // project and view (which selection this is: "Final", "All", or a person)
    // let the Capture One script name its albums without guessing from the file
    // name. They go last so older readers of the first columns still work.
    const view = finalsOnly ? 'Final'
      : reviewerParam === 'all' ? 'All'
        : safeName(reviewerName.get(reviewerParam)!);
    const viewWithAlbum = albumParam ? `${view} (${albumName.get(albumParam)})` : view;
    const lines = ['filename,raw_match,album,select_count,selected_by,capture_time,note,project,view,retouch_notes'];
    for (const img of chosen) {
      const raw = rawMatch(img.original_filename);
      const siblings = (byRaw.get(raw.toLowerCase()) ?? []).filter((f) => f !== img.original_filename);
      const names = (pickers.get(img.id) ?? []).map((id) => safeName(reviewerName.get(id) ?? '?'));
      lines.push(
        [
          csvField(img.original_filename),
          csvField(raw),
          csvField(albumName.get(img.album_id) ?? ''),
          String(names.length),
          csvField(names.join('; ')),
          localTime(img.capture_time),
          siblings.length ? csvField(`same RAW as ${siblings.join(', ')}`) : '',
          csvField(project.name),
          csvField(viewWithAlbum),
          notesFor(img.id),
        ].join(','),
      );
    }
    body = lines.join('\r\n') + '\r\n';
  }

  return new Response(body, {
    headers: {
      'content-type': format === 'txt' ? 'text/plain; charset=utf-8' : 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'cache-control': 'no-store',
    },
  });
});

export default exp;
