import { afterAll, beforeAll, expect, test } from 'vitest';
import { startApp } from './app';

let a: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => { a = await startApp(); });
afterAll(() => a.stop());

const pause = () => new Promise((r) => setTimeout(r, 5));

/** A project with two albums of one photo each, and album one's client link. */
async function shoot(password?: string) {
  const p = await a.project({ password });
  const [one, two] = [(await a.album(p.id, 'One')).album, (await a.album(p.id, 'Two')).album];
  const [x, y] = [await a.photo(one.id, 'x.jpg'), await a.photo(two.id, 'y.jpg')];
  await a.commit(p.id, [x, y]);
  const share = (await a.owner('POST', `/api/admin/albums/${one.id}/share`, {})).body;
  const rows = (await a.owner('GET', `/api/admin/projects/${p.id}/gallery`)).body.rows as unknown[][];
  return { ...p, one, two, x, y, token: share.shareToken as string, xId: rows[0]![0] as string, yId: rows[1]![0] as string };
}
const see = async (b: ReturnType<typeof a.browser>, base: string) => (await b('GET', `${base}/gallery`)).status;
const image = async (b: ReturnType<typeof a.browser>, key: string) => (await b('GET', `/i/${key}`)).status;
const join = (b: ReturnType<typeof a.browser>, base: string, name: string) =>
  b('POST', `${base}/join`, { name, email: `${name.toLowerCase()}@example.com` });

test('without the password there is nothing to see', async () => {
  const s = await shoot('first');
  const b = a.browser();
  const base = `/api/p/${s.slug}`;
  expect(await see(b, base)).toBe(401);
  expect((await b('POST', `${base}/unlock`, { password: 'wrong' })).status).toBe(401);
  expect(await image(b, s.x.thumbKey)).toBe(401);
  expect((await b('POST', `${base}/unlock`, { password: 'first' })).status).toBe(200);
  expect(await see(b, base)).toBe(200);
  expect(await image(b, s.x.thumbKey)).toBe(200);
});

test('changing the password signs out everyone, and keeps their selects', async () => {
  const s = await shoot('first');
  const base = `/api/p/${s.slug}`;
  const b = a.browser();
  await b('POST', `${base}/unlock`, { password: 'first' });
  await join(b, base, 'Ana');
  expect((await b('PUT', `${base}/selections/${s.xId}`)).status).toBe(200);
  await pause();
  await a.owner('POST', `/api/admin/projects/${s.id}/share`, { password: 'second' });
  await pause();
  expect(await see(b, base)).toBe(401);
  expect(await image(b, s.x.thumbKey)).toBe(404);
  expect((await b('PUT', `${base}/selections/${s.yId}`)).status).toBe(401);
  expect((await b('POST', `${base}/unlock`, { password: 'first' })).status).toBe(401);
  await b('POST', `${base}/unlock`, { password: 'second' });
  const g = await b('GET', `${base}/gallery`);
  expect(g.body.me.name).toBe('Ana');
  expect(g.body.reviewers.find((r: { isMe: boolean }) => r.isMe).count).toBe(1);
});

test('replacing the project link kills the old one and its sessions, not the album links', async () => {
  const s = await shoot();
  const [old, client] = [a.browser(), a.browser()];
  await old('POST', `/api/p/${s.slug}/unlock`, {});
  await client('POST', `/api/a/${s.token}/unlock`, {});
  await pause();
  const { slug } = (await a.owner('POST', `/api/admin/projects/${s.id}/share`, { rotate: true })).body;
  await pause();
  expect(await see(old, `/api/p/${s.slug}`)).toBe(404);
  expect(await image(old, s.y.thumbKey)).toBe(404);
  // Opening an album link renews the cookie; it must not bring the project back.
  await old('POST', `/api/a/${s.token}/unlock`, {});
  expect(await image(old, s.x.thumbKey)).toBe(200);
  expect(await image(old, s.y.thumbKey)).toBe(404);
  expect(await see(client, `/api/a/${s.token}`)).toBe(200);
  expect(await see(old, `/api/p/${slug}`)).toBe(401);
});

test('an album link shows its album only, and its password change signs its people out', async () => {
  const s = await shoot();
  const b = a.browser();
  await b('POST', `/api/a/${s.token}/unlock`, {});
  const g = (await b('GET', `/api/a/${s.token}/gallery`)).body;
  expect(g.rows).toHaveLength(1);
  expect(g.project.slug).toBeNull();
  expect(await image(b, s.y.previewKey)).toBe(404);
  expect(await see(b, `/api/p/${s.slug}`)).toBe(401);
  await pause();
  await a.owner('POST', `/api/admin/albums/${s.one.id}/share`, { password: 'just this' });
  await pause();
  expect(await see(b, `/api/a/${s.token}`)).toBe(401);
  expect(await image(b, s.x.thumbKey)).toBe(404);
});

test("a new project password also guards albums without one of their own", async () => {
  const s = await shoot();
  const b = a.browser();
  await b('POST', `/api/a/${s.token}/unlock`, {});
  await pause();
  await a.owner('POST', `/api/admin/projects/${s.id}/share`, { password: 'now' });
  expect(await see(b, `/api/a/${s.token}`)).toBe(401);
});

test("a hidden reviewer's name reaches no other reviewer", async () => {
  const s = await shoot();
  const base = `/api/p/${s.slug}`;
  const [hid, other] = [a.browser(), a.browser()];
  for (const [b, name] of [[hid, 'Secretname'], [other, 'Ben']] as const) {
    await b('POST', `${base}/unlock`, {});
    await join(b, base, name);
  }
  const note = (await other('POST', `${base}/images/${s.xId}/notes`, { body: 'Fix the collar' })).body;
  await hid('POST', `${base}/notes/${note.id}/resolve`, { resolved: true });
  await hid('PUT', `${base}/selections/${s.xId}`);
  await hid('POST', `${base}/finals`, { ids: [s.xId], final: true });
  const who = (await a.owner('GET', `/api/admin/projects/${s.id}/gallery`)).body.reviewers.find((r: { name: string }) => r.name === 'Secretname');
  await a.owner('POST', `/api/admin/reviewers/${who.id}/hidden`, { hidden: true });
  for (const path of ['gallery', 'finals', `images/${s.xId}/notes`]) {
    const res = await other('GET', `${base}/${path}`);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Secretname');
  }
  expect((await a.owner('GET', `/api/admin/projects/${s.id}/images/${s.xId}/notes`)).body.notes[0].resolvedBy).toBe('Secretname');
});

test("the owner is told which client pages follow a reviewer's selects", async () => {
  const s = await shoot();
  const b = a.browser();
  await b('POST', `/api/p/${s.slug}/unlock`, {});
  await join(b, `/api/p/${s.slug}`, 'Ana');
  const rid = (await b('GET', `/api/p/${s.slug}/gallery`)).body.me.id;
  await a.env.DB.prepare(`INSERT INTO curated_links (id, project_id, token, title, layout, created_at) VALUES ('c1', ?, ?, 'For the brand', ?, 0)`)
    .bind(s.id, 'T'.repeat(24), JSON.stringify({ sections: [{ title: 'Picks', from: rid }] })).run();
  expect((await a.owner('GET', `/api/admin/projects/${s.id}/gallery`)).body.followed).toEqual({ [rid]: ['For the brand'] });
  expect((await b('GET', `/api/p/${s.slug}/gallery`)).body.followed).toBeUndefined();
});
