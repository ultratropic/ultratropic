/**
 * Downloads, all in the browser: one frame as a JPEG, or a set as a ZIP.
 *
 * What's stored is the 2400px review copy (originals are never uploaded), mostly
 * as WebP. Clients expect JPEGs, so each frame is re-encoded as it downloads and
 * named with its original filename — the same name that matches the RAW in
 * Capture One. The ZIP is "stored" (JPEGs don't compress) with a folder per album.
 *
 * A big set comes as several ZIPs: one ZIP holds at most 4 GB, and a browser
 * can't keep that much in memory anyway. Each part is saved and let go before
 * the next is fetched.
 */

import { holdPage } from './ui';

const JPEG_QUALITY = 0.92;
/** Finish a ZIP and start the next once it holds this much. */
const PART_BYTES = 1_000_000_000;
/** What a 2400px review copy comes to as a JPEG: 590 KB on average over a shoot of 11,594 (detailed studio frames can reach 950). */
const TYPICAL_JPEG = 600_000;

/** Roughly how big a download is, and in how many ZIPs it will arrive. */
export function estimate(photos: number): { gb: number; parts: number } {
  const bytes = photos * TYPICAL_JPEG;
  return { gb: bytes / 1e9, parts: Math.max(1, Math.ceil(bytes / PART_BYTES)) };
}

let crcTable: Uint32Array | null = null;
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function asJpeg(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/jpeg') return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
  bitmap.close();
  const out = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', JPEG_QUALITY));
  canvas.width = canvas.height = 0; // release the pixels now, not at GC
  if (!out) throw new Error('could not encode JPEG');
  return out;
}

/**
 * A name for each photo in the ZIP. Two that would land on the same path (same
 * name in one album, or X.png beside X.jpg) get " (2)", " (3)": unzipping would
 * otherwise quietly keep only the last.
 */
export function zipPaths(items: ZipItem[]): string[] {
  const used = new Set<string>();
  return items.map((item) => {
    const folder = safeSegment(item.album);
    const file = jpegName(item.filename);
    const dot = file.lastIndexOf('.');
    let path = `${folder}/${file}`;
    for (let n = 2; used.has(path.toLowerCase()); n++) path = `${folder}/${file.slice(0, dot)} (${n})${file.slice(dot)}`;
    used.add(path.toLowerCase());
    return path;
  });
}

/** One frame as a JPEG. A dropped connection or a server hiccup is retried: one blip mustn't lose a long download. */
async function fetchFrame(previewKey: string, signal?: AbortSignal): Promise<Blob> {
  for (let tries = 1; ; tries++) {
    try {
      const res = await fetch(`/i/${previewKey}`, { credentials: 'same-origin', signal });
      if (res.ok) return await asJpeg(await res.blob());
      if (res.status < 500 && res.status !== 429) throw new DOMException(`a photo is no longer available (${res.status})`, 'DataError');
      throw new Error(`the server didn't answer (${res.status})`);
    } catch (err) {
      const name = (err as Error).name;
      if (signal?.aborted || name === 'AbortError' || name === 'DataError' || tries >= 4) {
        throw err instanceof TypeError ? new Error('the connection dropped. Check it and try again') : err;
      }
      await new Promise((r) => setTimeout(r, 1000 * 2 ** (tries - 1)));
    }
  }
}

/** The original name, but always ending .jpg/.jpeg since that's what it now is. */
export function jpegName(filename: string): string {
  return /\.jpe?g$/i.test(filename) ? filename : `${filename.replace(/\.[^.]+$/, '')}.jpg`;
}

export function save(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Long enough to answer "allow several downloads?", which holds the save until then.
  setTimeout(() => URL.revokeObjectURL(url), 300_000);
}

export async function downloadOne(frame: { filename: string; preview: string }): Promise<void> {
  save(await fetchFrame(frame.preview), jpegName(frame.filename));
}

export const safeSegment = (s: string) => s.replace(/[\\/:*?"<>|]+/g, '-').replace(/^\.+/, '').trim() || 'album';

export interface ZipItem { filename: string; preview: string; album: string }

/** The browser asks before closing the tab until it's finished. */
export async function downloadZip(...args: Parameters<typeof run>): Promise<number> {
  const release = holdPage();
  try {
    return await run(...args);
  } finally {
    release();
  }
}

async function run(
  items: ZipItem[],
  zipName: string,
  onProgress: (done: number, total: number) => void,
  signal: AbortSignal,
): Promise<number> {
  const paths = zipPaths(items);
  let done = 0;
  let next = 0;
  let part = 0;
  /** Fetched and not yet saved, by place in the list. */
  let held = new Map<number, { name: string; data: Blob }>();
  let bytes = 0;
  let saving: Promise<void> = Promise.resolve();

  const saveHeld = (last: boolean) => {
    const files = [...held].sort((a, b) => a[0] - b[0]).map(([, f]) => f);
    held = new Map();
    bytes = 0;
    const n = ++part;
    const only = last && n === 1;
    // One after another, so two parts are never being put together at once.
    saving = saving.then(async () => {
      if (signal.aborted) throw new DOMException('cancelled', 'AbortError');
      save(await buildZip(files), `${safeSegment(only ? zipName : `${zipName} (part ${n})`)}.zip`);
    });
    saving.catch(() => {}); // reported where it's awaited
    return saving;
  };

  // A few frames at a time: enough to keep the network busy without holding
  // dozens of decoded 2400px bitmaps at once.
  async function worker() {
    while (next < items.length) {
      if (signal.aborted) throw new DOMException('cancelled', 'AbortError');
      const i = next++;
      const item = items[i]!;
      const data = await fetchFrame(item.preview, signal);
      held.set(i, { name: paths[i]!, data });
      bytes += data.size;
      onProgress(++done, items.length);
      if (bytes >= PART_BYTES && done < items.length) await saveHeld(false);
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
  } catch (err) {
    next = items.length; // the other workers stop too, rather than fetching for nothing
    throw err;
  }
  await saving;
  if (held.size) await saveHeld(true);
  return part;
}

/** A "stored" (uncompressed) ZIP of these files, names as given (UTF-8, "/" for folders). */
export async function buildZip(files: Array<{ name: string; data: Blob }>): Promise<Blob> {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();

  interface Entry { name: Uint8Array<ArrayBuffer>; crc: number; size: number; offset: number; data: Blob }
  const entries: Entry[] = [];
  for (const f of files) {
    entries.push({
      name: enc.encode(f.name), crc: crc32(new Uint8Array(await f.data.arrayBuffer())),
      size: f.data.size, offset: 0, data: f.data,
    });
  }

  const parts: BlobPart[] = [];
  let offset = 0;
  for (const e of entries) {
    e.offset = offset;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);          // version needed
    h.setUint16(6, 0x0800, true);      // UTF-8 names
    h.setUint16(8, 0, true);           // stored
    h.setUint16(10, dosTime, true);
    h.setUint16(12, dosDate, true);
    h.setUint32(14, e.crc, true);
    h.setUint32(18, e.size, true);
    h.setUint32(22, e.size, true);
    h.setUint16(26, e.name.length, true);
    parts.push(h.buffer, e.name, e.data);
    offset += 30 + e.name.length + e.size;
  }
  if (offset > 0xfff00000) throw new Error('too large for one ZIP; download fewer at a time');

  const dirStart = offset;
  for (const e of entries) {
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(10, 0, true);
    c.setUint16(12, dosTime, true);
    c.setUint16(14, dosDate, true);
    c.setUint32(16, e.crc, true);
    c.setUint32(20, e.size, true);
    c.setUint32(24, e.size, true);
    c.setUint16(28, e.name.length, true);
    c.setUint32(42, e.offset, true);
    parts.push(c.buffer, e.name);
    offset += 46 + e.name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, offset - dirStart, true);
  end.setUint32(16, dirStart, true);
  parts.push(end.buffer);
  return new Blob(parts, { type: 'application/zip' });
}
