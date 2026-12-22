import { useState, type FormEvent } from 'react';
import Sheet from './Sheet';
import type { TalentGroup } from '../../shared/names';

export interface Details { name: string; link: string; info: string; group: TalentGroup | null }

const GROUPS: Array<{ key: TalentGroup; label: string }> = [
  { key: 'men', label: 'Men' }, { key: 'women', label: 'Women' }, { key: 'kids', label: 'Kids' },
];

/** Stored as one line, "5'9\" · Size 4"; edited, as it reads in full screen, one to a line. */
const toLines = (info: string) => info.split(' · ').join('\n');
const toInfo = (lines: string) => lines.split('\n').map((l) => l.trim()).filter(Boolean).join(' · ');

/** Owner, casting: who's in a photo. Stays open, with everything typed, if saving fails. */
export default function EditDetails({ initial, boardGroup, onSave, onClose }: {
  initial: Details;
  /** What the board's name says, used when no group is chosen. */
  boardGroup: TalentGroup | null;
  onSave: (d: Details) => Promise<void>;
  onClose: () => void;
}) {
  const [d, setD] = useState(initial);
  const [lines, setLines] = useState(() => toLines(initial.info));
  const info = lines === toLines(initial.info) ? initial.info : toInfo(lines);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const auto = GROUPS.find((g) => g.key === boardGroup)?.label;
  const changed = d.name !== initial.name || d.link !== initial.link || info !== initial.info || d.group !== initial.group;
  const close = () => {
    if (!busy && (!changed || window.confirm('Close without saving your changes?'))) onClose();
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const link = d.link.trim();
    if (link && !/^https?:\/\/\S+$/i.test(link)) { setError('The portfolio link must start with http:// or https://'); return; }
    if (info.length > 300) { setError(`Measurements and features are ${info.length - 300} characters too long.`); return; }
    setBusy(true);
    setError('');
    try {
      await onSave({ ...d, link, info });
      onClose();
    } catch (err) {
      setError(`Couldn't save: ${(err as Error).message}`);
      setBusy(false);
    }
  };
  return (
    <Sheet title="Edit details" onClose={close}>
      <form className="sheet-body details-form" onSubmit={submit}>
        <label>
          <span>Name</span>
          <input type="text" value={d.name} maxLength={120} autoComplete="off" onChange={(e) => setD({ ...d, name: e.target.value })} />
        </label>
        <label>
          <span>Portfolio link</span>
          <input type="text" inputMode="url" value={d.link} maxLength={1000} placeholder="https://" autoComplete="off"
            autoCapitalize="off" onChange={(e) => setD({ ...d, link: e.target.value })} />
        </label>
        <label>
          <span>Measurements and features, one per line</span>
          <textarea rows={Math.min(10, Math.max(4, lines.split('\n').length + 1))} value={lines}
            placeholder={'5\'9"\nSize 4\nbrown hair'} onChange={(e) => setLines(e.target.value)} />
        </label>
        <fieldset>
          <legend>Group</legend>
          <div className="choices">
            {[{ key: null, label: auto ? `From board (${auto})` : 'None' }, ...GROUPS].map((g) => (
              <button type="button" key={g.label} className={d.group === g.key ? 'on' : ''} aria-pressed={d.group === g.key}
                onClick={() => setD({ ...d, group: g.key })}>{g.label}</button>
            ))}
          </div>
        </fieldset>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="form-actions">
          <button type="button" className="ghost" onClick={close} disabled={busy}>Cancel</button>
          <button type="submit" disabled={busy || !changed}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </Sheet>
  );
}
