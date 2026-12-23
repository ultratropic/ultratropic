import type { ResizeRequest, ResizeResult } from './resize.worker';
import { api } from './api';
import { holdPage } from './ui';

/**
 * One photo to upload. Bytes are fetched on demand via `load`, not held up front:
 * a folder pick already works this way, and a ZIP entry has to — expanding a 3 GB
 * archive into memory before the first resize would take the tab down.
 */
export interface UploadFile {
  name: string;
  load: () => Promise<ArrayBuffer>;
  /** Folder this file came from, i.e. the album it lands in. */
  folder: string;
}

export interface Progress {
  total: number;
  done: number;
  failed: number;
  skipped: number;
  current: string;
  phase: 'idle' | 'resizing' | 'committing' | 'done';
  /** Every failure, verbatim. A bare count tells you nothing actionable. */
  errors: string[];
  /** The files behind those failures, so they can be retried without re-dropping the folder. */
  failedFiles: UploadFile[];
  /** Files not sent because the upload was stopped, so it can carry on from there. */
  left: UploadFile[];
}

const THUMB_EDGE = 400;
const COMMIT_BATCH = 100;
type LeftOut = { albumId: string; filename: string };
/** Record finished photos this often, so closing the tab costs a few seconds' work at most. */
const COMMIT_EVERY_MS = 2000;

/** Which of these filenames the project already has, and in which album. Asked in parts: a shoot can be tens of thousands. */
export async function existingNames(projectId: string, names: string[]): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (let i = 0; i < names.length; i += 10_000) {
    const res = await api<{ existing: Record<string, string> }>(`/api/admin/projects/${projectId}/existing`, {
      method: 'POST',
      body: JSON.stringify({ names: names.slice(i, i + 10_000) }),
    });
    Object.assign(found, res.existing);
  }
  return found;
}

async function putBlob(blob: Blob, signal?: AbortSignal): Promise<string> {
  if (!blob.type) throw new Error('encoder returned a blob with no type');
  const res = await fetch('/api/admin/blob', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'content-type': blob.type },
    body: blob,
    signal,
  });
  if (!res.ok) {
    throw new Error(`upload ${res.status}: ${(await res.text()).slice(0, 160)} (sent ${blob.type})`);
  }
  return ((await res.json()) as { key: string }).key;
}

/** Retry transient network failures; a flaky hotel wifi shouldn't cost the whole shoot. */
async function withRetry<T>(fn: () => Promise<T>, signal?: AbortSignal, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) break;
      await new Promise((r) => setTimeout(r, 400 * 2 ** i));
    }
  }
  throw lastErr;
}

/** Uploads photos into a project's albums. The browser asks before closing the tab until it's finished. */
export async function uploadFiles(...args: Parameters<typeof run>): Promise<Progress> {
  const release = holdPage();
  try {
    return await run(...args);
  } finally {
    release();
  }
}

async function run(
  projectId: string,
  files: UploadFile[],
  previewEdge: number,
  onProgress: (p: Progress) => void,
  /** Stopping keeps what has gone up; the rest comes back as `left`. */
  signal?: AbortSignal,
): Promise<Progress> {
  // Resolve each distinct folder to an album up front. The endpoint is idempotent,
  // so re-dropping a folder maps to the same album rather than making a second one.
  const folders = [...new Set(files.map((f) => f.folder))];
  const albumIds = new Map<string, string>();
  for (const folder of folders) {
    const { album } = await api<{ album: { id: string } }>(
      `/api/admin/projects/${projectId}/albums`,
      {
        method: 'POST',
        body: JSON.stringify({ name: folder }),
      },
    );
    albumIds.set(folder, album.id);
  }

  const progress: Progress = {
    total: files.length,
    done: 0,
    failed: 0,
    skipped: 0,
    current: '',
    phase: 'resizing',
    errors: [],
    failedFiles: [],
    left: [],
  };
  onProgress({ ...progress });

  function fail(item: UploadFile, err: unknown): void {
    progress.failed++;
    progress.failedFiles.push(item);
    const message = `${item.name}: ${(err as Error).message}`;
    progress.errors.push(message);
    console.error('[upload]', message, err);
  }

  const poolSize = Math.max(2, Math.min(navigator.hardwareConcurrency || 4, 8));
  const workers = Array.from({ length: poolSize }, () =>
    new Worker(new URL('./resize.worker.ts', import.meta.url), { type: 'module' }),
  );

  const queue = [...files];
  const commitBuffer: Array<{ item: UploadFile; image: Record<string, unknown> }> = [];

  let committing = false;
  let lastCommit = Date.now();

  /**
   * Commit buffered images, every couple of seconds or sooner if many are waiting.
   * Only then do they count as done: until the server has recorded a photo, closing
   * the tab loses it. A batch that can't be committed goes back in the buffer for
   * the next attempt; on the last attempt its files are reported as failed.
   */
  async function flush(final = false): Promise<void> {
    if (committing) return;
    if (!final && commitBuffer.length < COMMIT_BATCH && Date.now() - lastCommit < COMMIT_EVERY_MS) return;
    committing = true;
    try {
      await commitWaiting(final);
    } finally {
      committing = false;
      lastCommit = Date.now();
    }
  }

  async function commitWaiting(final: boolean): Promise<void> {
    for (let first = true; commitBuffer.length >= (final || first ? 1 : COMMIT_BATCH); first = false) {
      const batch = commitBuffer.splice(0, COMMIT_BATCH);
      let res: { same: LeftOut[]; conflicts: LeftOut[] };
      try {
        res = await withRetry(() =>
          api<{ same: LeftOut[]; conflicts: LeftOut[] }>(`/api/admin/projects/${projectId}/images`, {
            method: 'POST',
            body: JSON.stringify({ images: batch.map((b) => b.image) }),
          }),
        );
      } catch (err) {
        if (!final) {
          commitBuffer.unshift(...batch);
          return;
        }
        for (const b of batch) fail(b.item, err);
        continue;
      }
      // Only what was really added counts as uploaded.
      const idOf = (x: { albumId?: unknown; filename?: unknown }) => `${x.albumId}/${x.filename}`;
      const same = new Set(res.same.map(idOf));
      const conflicts = new Set(res.conflicts.map(idOf));
      for (const b of batch) {
        if (conflicts.has(idOf(b.image))) {
          fail(b.item, new Error(`"${b.item.folder}" already has a different photo with this name. Rename the file to add it`));
        } else if (same.has(idOf(b.image))) progress.skipped++;
        else progress.done++;
      }
      onProgress({ ...progress });
    }
  }

  async function runWorker(worker: Worker): Promise<void> {
    while (queue.length > 0 && !signal?.aborted) {
      const item = queue.shift();
      if (!item) break;
      const albumId = albumIds.get(item.folder)!;
      progress.current = item.name;

      try {
        const buffer = await item.load();
        const result = await new Promise<ResizeResult>((resolve, reject) => {
          // A worker that dies (out of memory on a huge file) never answers; without
          // the error listener this promise, and the whole upload, would hang.
          const cleanup = () => {
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
          };
          const onMessage = (e: MessageEvent<ResizeResult>) => {
            cleanup();
            e.data.error ? reject(new Error(e.data.error)) : resolve(e.data);
          };
          const onError = (e: ErrorEvent) => {
            cleanup();
            reject(new Error(e.message || 'could not process this file'));
          };
          worker.addEventListener('message', onMessage);
          worker.addEventListener('error', onError);
          const req: ResizeRequest = {
            id: item.name,
            filename: item.name,
            buffer,
            thumbEdge: THUMB_EDGE,
            previewEdge,
          };
          worker.postMessage(req, [buffer]);
        });

        const [thumbKey, previewKey] = await Promise.all([
          withRetry(() => putBlob(result.thumb, signal), signal),
          withRetry(() => putBlob(result.preview, signal), signal),
        ]);

        commitBuffer.push({
          item,
          image: {
            albumId,
            filename: result.filename,
            thumbKey,
            previewKey,
            width: result.width,
            height: result.height,
            captureTime: result.captureTime,
            checksum: result.checksum,
          },
        });
      } catch (err) {
        if (signal?.aborted) progress.left.push(item);
        else fail(item, err);
      }
      await flush();
      onProgress({ ...progress });
    }
  }

  await Promise.all(workers.map(runWorker));
  progress.left.push(...queue);
  progress.phase = 'committing';
  onProgress({ ...progress });
  await flush(true);

  workers.forEach((w) => w.terminate());

  progress.phase = 'done';
  progress.current = '';
  onProgress({ ...progress });
  return progress;
}
