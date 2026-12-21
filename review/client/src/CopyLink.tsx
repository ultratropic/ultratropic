import { useState } from 'react';
import { copyLink } from './ui';

/** The whole URL, visible, and one click puts it on the clipboard. */
export default function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    if (!(await copyLink(url))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <button type="button" className={`copy-link${copied ? ' copied' : ''}`} onClick={copy} title="Click to copy">
      <span className="copy-url mono">{url}</span>
      <span className="copy-hint">{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
}
