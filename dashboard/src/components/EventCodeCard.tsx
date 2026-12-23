import { useState } from 'react';
import { copyToClipboard } from '../utils/clipboard.ts';
import { highlightJSON, prettyJson } from '../utils/jsonHighlight.ts';
import { CheckIcon, CopyIcon } from './Icons.tsx';

interface EventCodeCardProps {
  title: string;
  value: string | null | undefined;
  maxHeight?: string;
  emptyLabel?: string;
}

export function EventCodeCard({
  title,
  value,
  maxHeight = '320px',
  emptyLabel = '(empty)',
}: EventCodeCardProps) {
  const [copied, setCopied] = useState(false);
  const pretty = prettyJson(value);
  const shown = pretty || emptyLabel;
  const canHighlight = Boolean(value && pretty !== value) || Boolean(value && pretty.startsWith('{')) || Boolean(value && pretty.startsWith('['));

  const handleCopy = async () => {
    const ok = await copyToClipboard(pretty || value || '');
    if (!ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">{title}</h3>
        <button type="button" className="btn btn-secondary btn-xs" onClick={() => void handleCopy()}>
          {copied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <div className="card-body">
        {canHighlight ? (
          <pre
            className="code-block"
            style={{ maxHeight }}
            dangerouslySetInnerHTML={{ __html: highlightJSON(value || '') }}
          />
        ) : (
          <pre className="code-block" style={{ maxHeight }}>
            {shown}
          </pre>
        )}
      </div>
    </div>
  );
}
