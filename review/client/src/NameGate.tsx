import { useState } from 'react';
import { api, ApiError } from './api';
import Sheet from './Sheet';

/**
 * The whole account system: a name and an email, asked for the first time a
 * guest hearts, notes or downloads. The email is the identity within this
 * project, so returning with the same address brings back your selections.
 */
export default function NameGate({ base, why, onDone, onCancel }: {
  base: string;
  /** What they were doing, e.g. "to heart photos". */
  why: string;
  onDone: () => Promise<void> | void;
  onCancel: () => void;
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const cancel = () => { if (!busy) onCancel(); };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await api(`${base}/join`, { method: 'POST', body: JSON.stringify({ name, email }) });
      await onDone();
    } catch (error) {
      const text = (error as Error).message;
      setErr(error instanceof ApiError && error.status === 429 ? 'Too many attempts. Wait a minute and try again.'
        : text.includes('email') ? 'Please enter a valid email address.'
          : text.includes('too long') ? 'That name is too long.'
            : "Couldn't save that. Check your connection and try again.");
      setBusy(false);
    }
  }

  return (
    <Sheet title="Who's reviewing?" sub={`Add your name and email ${why}.`} onClose={cancel}>
      <form className="sheet-body details-form" onSubmit={submit}>
        <label>
          <span>Name</span>
          <input type="text" value={name} autoFocus autoComplete="name" maxLength={80} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          <span>Email</span>
          <input type="text" inputMode="email" value={email} autoComplete="email" maxLength={254} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <p className="meta" style={{ margin: '14px 0 0' }}>No account needed. Your email just keeps your selects with you.</p>
        {err && <p className="form-error" role="alert">{err}</p>}
        <div className="form-actions">
          <button type="button" className="ghost" disabled={busy} onClick={cancel}>Cancel</button>
          <button type="submit" disabled={busy || !name.trim() || !email.trim()}>{busy ? 'Saving…' : 'Continue'}</button>
        </div>
      </form>
    </Sheet>
  );
}
