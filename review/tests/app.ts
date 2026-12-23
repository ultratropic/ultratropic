import { readdirSync, readFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import app from '../src/index';
import type { Env } from '../src/types';

const dir = new URL('../migrations/', import.meta.url);

/** The real app on an empty in-memory database, with every migration applied. */
export async function startApp() {
  const proxy = await getPlatformProxy<Env>({ configPath: new URL('./wrangler.jsonc', import.meta.url).pathname, persist: false });
  const env = proxy.env;
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(new URL(file, dir), 'utf8').replace(/--.*$/gm, '');
    for (const one of sql.split(';')) if (one.trim()) await env.DB.prepare(one).run();
  }
  (globalThis as { caches?: unknown }).caches ??= proxy.caches;

  /** A browser of its own: it keeps the cookies it's given. */
  const browser = () => {
    const jar = new Map<string, string>();
    return async <T = any>(method: string, path: string, body?: unknown, type = 'application/json') => {
      const res = await app.request(`https://review.test${path}`, {
        method,
        headers: {
          cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
          ...(body === undefined ? {} : { 'content-type': type }),
        },
        body: body === undefined ? undefined : body instanceof Uint8Array ? new Blob([body as Uint8Array<ArrayBuffer>]) : JSON.stringify(body),
      }, env, proxy.ctx as never);
      for (const c of res.headers.getSetCookie()) {
        const [k, v] = c.split(';')[0]!.split('=') as [string, string];
        if (/max-age=0/i.test(c)) jar.delete(k); else jar.set(k, v);
      }
      const text = await res.text();
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, body: json as T, text };
    };
  };

  /** Signed in as the studio. */
  const owner = browser();
  await owner('POST', '/api/admin/login', { password: 'test-password' });

  const project = async (more: object = {}) =>
    (await owner<{ id: string; slug: string }>('POST', '/api/admin/projects', { name: 'Shoot', ...more })).body;
  const album = async (pid: string, name: string) =>
    (await owner<{ album: { id: string; name: string; slug: string }; created: boolean }>('POST', `/api/admin/projects/${pid}/albums`, { name })).body;
  const blob = async () =>
    (await owner<{ key: string }>('PUT', '/api/admin/blob', new Uint8Array([1, 2, 3]), 'image/webp')).body.key;
  /** One photo as the uploader sends it; `of` stands for the file's content. */
  const photo = async (albumId: string, filename: string, of = filename) => ({
    albumId, filename, thumbKey: await blob(), previewKey: await blob(), width: 100, height: 80,
    captureTime: null, checksum: Buffer.from(of).toString('hex').padEnd(64, '0').slice(0, 64),
  });
  const commit = async (pid: string, images: unknown[]) =>
    (await owner('POST', `/api/admin/projects/${pid}/images`, { images })).body;

  return { env, browser, owner, project, album, photo, commit, stop: () => proxy.dispose() };
}
