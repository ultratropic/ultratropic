/** A retouch note as the server sends it and the page shows it. */

/** A mark on the photo; every coordinate is a fraction of its width or height. */
export type Shape =
  | { t: 'pen'; c: string; p: Array<[number, number]> }
  | { t: 'ellipse' | 'arrow'; c: string; a: [number, number]; b: [number, number] };

export interface Note {
  id: string;
  parentId: string | null;
  /** Pin position as a fraction of the photo's width and height; null for a general note. */
  x: number | null;
  y: number | null;
  body: string;
  shapes: Shape[] | null;
  author: string;
  mine: boolean;
  createdAt: number;
  resolvedAt: number | null;
  resolvedBy: string | null;
}
