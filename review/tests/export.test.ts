import { afterAll, beforeAll, expect, test } from 'vitest';
import { startApp } from './app';

let a: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => { a = await startApp(); });
afterAll(() => a.stop());

/** One CSV row to its cells, quotes and all. */
const cells = (line: string) => [...line.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].slice(0, -1).map((m) => m[1]!.replace(/^"|"$/g, '').replace(/""/g, '"'));
const table = (text: string) => {
  const [head, ...rows] = text.trimEnd().split('\r\n').map(cells);
  return rows.map((r) => Object.fromEntries(head!.map((h, i) => [h, r[i] ?? ''])));
};
const names = (rows: Array<Record<string, string>>) => rows.map((r) => r.filename);

async function shoot(kind?: 'casting') {
  const p = await a.project();
  if (kind) await a.owner('POST', `/api/admin/projects/${p.id}/settings`, { kind });
  const ids: Record<string, string> = {};
  const add = async (album: string, files: string[]) => {
    const { album: al } = await a.album(p.id, album);
    const photos = [];
    for (const f of files) photos.push(await a.photo(al.id, f));
    await a.commit(p.id, photos);
    const { results } = await a.env.DB.prepare('SELECT id, original_filename AS f FROM images WHERE album_id = ?').bind(al.id).all<{ id: string; f: string }>();
    for (const r of results) ids[r.f] = r.id;
    return al.id;
  };
  const reviewer = async (name: string) => {
    const who = a.browser();
    await who('POST', `/api/p/${p.slug}/unlock`, {});
    await who('POST', `/api/p/${p.slug}/join`, { name, email: `${name.replace(/\W/g, '')}@example.com` });
    const id = (await a.env.DB.prepare('SELECT id FROM reviewers WHERE project_id = ? AND display_name = ?').bind(p.id, name).first<{ id: string }>())!.id;
    return { id, pick: (f: string) => who('PUT', `/api/p/${p.slug}/selections/${ids[f]}`), who };
  };
  const get = (q: string) => a.owner('GET', `/api/admin/projects/${p.id}/export?${q}`);
  return { ...p, ids, add, reviewer, get };
}

test('Capture One: all selects, one person, one album and Final selects each hold just those photos', async () => {
  const s = await shoot();
  const look1 = await s.add('Look 1', ['A_001.jpg', 'A_001 1.jpg', 'A_002.jpg']);
  await s.add('Look 2', ['B_001.jpg', 'B, "two".jpg']);
  const ann = await s.reviewer('Ann Lee');
  const bo = await s.reviewer('=HYPERLINK("x")');
  await ann.pick('A_001.jpg'); await ann.pick('A_001 1.jpg'); await ann.pick('B, "two".jpg');
  await bo.pick('A_001.jpg');

  const all = table((await s.get('format=csv')).text);
  expect(names(all).sort()).toEqual(['A_001 1.jpg', 'A_001.jpg', 'B, "two".jpg']);
  const both = all.find((r) => r.filename === 'A_001.jpg')!;
  expect(both).toMatchObject({ raw_match: 'A_001', album: 'Look 1', select_count: '2', project: 'Shoot', view: 'All', note: 'same RAW as A_001 1.jpg' });
  // A name that would run as a formula in a spreadsheet is made harmless.
  expect(both.selected_by!.split('; ').sort()).toEqual([`'=HYPERLINK("x")`, 'Ann Lee']);

  expect(names(table((await s.get(`format=csv&reviewer=${bo.id}`)).text))).toEqual(['A_001.jpg']);
  const inAlbum = table((await s.get(`format=csv&reviewer=${ann.id}&album=${look1}`)).text);
  expect(names(inAlbum).sort()).toEqual(['A_001 1.jpg', 'A_001.jpg']);
  expect(inAlbum[0]!.view).toBe('Ann Lee (Look 1)');

  await a.owner('POST', `/api/admin/projects/${s.id}/finals`, { ids: [s.ids['A_002.jpg']], final: true });
  const finals = await s.get('format=csv&finals=1');
  expect(table(finals.text)).toMatchObject([{ filename: 'A_002.jpg', select_count: '0', view: 'Final' }]);
  expect((await s.get('format=txt&finals=1')).text).toBe('A_002.jpg\n');
  expect((await s.get('format=txt&reviewer=nobody')).status).toBe(404);
});

test('an empty selection is an empty list, not an error', async () => {
  const s = await shoot();
  await s.add('Look 1', ['A_001.jpg']);
  expect((await s.get('format=txt')).text).toBe('');
  expect(table((await s.get('format=csv')).text)).toEqual([]);
});

test('casting: one row per person, whichever of their photos was picked, narrowed to who is asked for', async () => {
  const s = await shoot('casting');
  await s.add('Ford — Women', ['ann_lee_01.jpg', 'ann_lee_02.jpg', 'mia_cole_01.jpg']);
  await s.add('Requests', ['ann_lee_03.jpg']);
  const r = await s.reviewer('Pat');
  await r.pick('ann_lee_02.jpg'); await r.pick('ann_lee_03.jpg'); await r.pick('mia_cole_01.jpg');
  const rows = table((await s.get('format=csv')).text);
  expect(rows).toMatchObject([
    { name: 'Ann Lee', agency: 'Ford — Women, Requests', select_count: '1', selected_by: 'Pat', photos: '3' },
    { name: 'Mia Cole', agency: 'Ford — Women', photos: '1' },
  ]);
  const only = await a.owner('POST', `/api/admin/projects/${s.id}/export?format=txt`, { ids: [s.ids['mia_cole_01.jpg']] });
  expect(only.text).toBe('Mia Cole — Ford — Women\n');
});

test('exports are for the owner only', async () => {
  const s = await shoot();
  const r = await s.reviewer('Pat');
  expect((await r.who('GET', `/api/admin/projects/${s.id}/export`)).status).toBe(401);
});
