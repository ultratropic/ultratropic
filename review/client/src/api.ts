export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
    ...init,
  });
  if (!res.ok) {
    const text = await res.text();
    // The server answers {"error": "..."}: show the words, not the JSON.
    let message = text;
    try { message = (JSON.parse(text) as { error?: string }).error ?? text; } catch { /* not JSON */ }
    throw new ApiError(message || `${res.status}`, res.status);
  }
  return res.json() as Promise<T>;
}

/** Why a password didn't work: wrong, or it couldn't be checked, which is not the same thing. */
export function passwordError(err: unknown): string {
  if (err instanceof ApiError && err.status === 429) return 'Too many attempts. Wait a minute and try again.';
  if (err instanceof ApiError && err.status === 401) return 'Incorrect password.';
  return "Couldn't check the password. Check your connection and try again.";
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  preview_edge: number;
  has_password: number;
  album_count: number;
  image_count: number;
  reviewer_count: number;
  selected_count: number;
  /** Thumbnail of the chosen cover, or of the first frame; null for an empty project. */
  cover_thumb: string | null;
  /** When it was moved to Archive; null while it's on the main list. */
  archived_at: number | null;
}
