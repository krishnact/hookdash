import { useMemo, useState } from 'react';
import { copyToClipboard } from '../utils/clipboard.ts';
import { CheckIcon, CopyIcon } from './Icons.tsx';
import { formatTimestamp } from '../utils/jsonHighlight.ts';

export interface DeliveryAttemptView {
  id: string;
  delivery_id: string;
  attempt: number;
  status: 'success' | 'failed';
  request_method: string;
  request_url: string;
  request_headers: Record<string, string>;
  request_body: string | null;
  response_status: number | null;
  response_headers: Record<string, string>;
  response_body: string | null;
  error: string | null;
  duration_ms: number | null;
  attempted_at: string;
}

type Side = 'request' | 'response';
type ViewMode = 'formatted' | 'raw';

interface AttemptInspectorProps {
  attempt: DeliveryAttemptView;
  endpointLabel: string;
}

function prettyJson(value: string | null | undefined): string | null {
  if (value == null || value === '') return null;
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return null;
  }
}

function formatHeadersDump(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
}

function highlightJSON(jsonStr: string): string {
  if (!jsonStr) return '';
  try {
    const obj = JSON.parse(jsonStr);
    const pretty = JSON.stringify(obj, null, 2);
    return pretty
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(
        /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g,
        (match) => {
          let cls = 'json-number';
          if (/^"/.test(match)) {
            cls = /:$/.test(match) ? 'json-key' : 'json-string';
          } else if (/true|false/.test(match)) {
            cls = 'json-boolean';
          } else if (/null/.test(match)) {
            cls = 'json-null';
          }
          return `<span class="${cls}">${match}</span>`;
        },
      );
  } catch {
    return jsonStr.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
}

function InspectorBlock({
  title,
  formatted,
  raw,
  formattedHtml,
  copyKey,
  copiedKey,
  onCopy,
}: {
  title: string;
  formatted: string;
  raw: string;
  formattedHtml?: string;
  copyKey: string;
  copiedKey: string | null;
  onCopy: (key: string, value: string) => void;
}) {
  const [mode, setMode] = useState<ViewMode>('formatted');
  const shown = mode === 'formatted' ? formatted : raw;

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">{title}</h3>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <div className="settings-tabs" role="tablist" aria-label={`${title} view`}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'formatted'}
              className={`settings-tab ${mode === 'formatted' ? 'settings-tab-active' : ''}`}
              onClick={() => setMode('formatted')}
            >
              Formatted
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'raw'}
              className={`settings-tab ${mode === 'raw' ? 'settings-tab-active' : ''}`}
              onClick={() => setMode('raw')}
            >
              Raw
            </button>
          </div>
          <button type="button" className="btn btn-secondary btn-xs" onClick={() => onCopy(copyKey, shown)}>
            {copiedKey === copyKey ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
            {copiedKey === copyKey ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>
      <div className="card-body">
        {mode === 'formatted' && formattedHtml ? (
          <pre className="code-block" style={{ maxHeight: '320px' }} dangerouslySetInnerHTML={{ __html: formattedHtml }} />
        ) : (
          <pre className="code-block" style={{ maxHeight: '320px' }}>
            {shown || '(empty)'}
          </pre>
        )}
      </div>
    </div>
  );
}

export function AttemptInspector({ attempt, endpointLabel }: AttemptInspectorProps) {
  const [side, setSide] = useState<Side>('request');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const handleCopy = async (key: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    }
  };

  const payload = side === 'request' ? attempt.request_body : attempt.response_body;
  const headers = side === 'request' ? attempt.request_headers : attempt.response_headers;
  const prettyPayload = prettyJson(payload);
  const formattedHeaders = useMemo(() => JSON.stringify(headers ?? {}, null, 2), [headers]);
  const rawHeaders = useMemo(() => formatHeadersDump(headers ?? {}), [headers]);
  const formattedPayload = prettyPayload ?? payload ?? '';
  const rawPayload = payload ?? '';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div className="card" style={{ padding: '12px 16px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', alignItems: 'center' }}>
          <div>
            <div style={{ fontWeight: 500 }}>
              Attempt #{attempt.attempt} · {endpointLabel}
            </div>
            <div className="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px', wordBreak: 'break-all' }}>
              {attempt.request_method} {attempt.request_url}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', fontSize: '12px', color: 'var(--text-secondary)' }}>
            <span>
              Result:{' '}
              <strong style={{ color: attempt.status === 'success' ? 'var(--success-text)' : 'var(--error-text)' }}>
                {attempt.status}
              </strong>
            </span>
            {attempt.response_status != null && (
              <span>
                HTTP: <strong className="mono">{attempt.response_status}</strong>
              </span>
            )}
            {attempt.duration_ms != null && (
              <span>
                Duration: <strong className="mono">{attempt.duration_ms}ms</strong>
              </span>
            )}
            <span>{formatTimestamp(attempt.attempted_at)}</span>
          </div>
        </div>
        {attempt.error && (
          <div
            className="mono"
            style={{
              marginTop: '10px',
              fontSize: '11px',
              color: 'var(--error-text-strong)',
              background: 'var(--error-soft)',
              border: '1px solid var(--error-border)',
              padding: '6px 8px',
              borderRadius: '6px',
              wordBreak: 'break-word',
            }}
          >
            {attempt.error}
          </div>
        )}
      </div>

      <div className="settings-tabs" role="tablist" aria-label="Attempt request or response">
        <button
          type="button"
          role="tab"
          aria-selected={side === 'request'}
          className={`settings-tab ${side === 'request' ? 'settings-tab-active' : ''}`}
          onClick={() => setSide('request')}
        >
          Request
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={side === 'response'}
          className={`settings-tab ${side === 'response' ? 'settings-tab-active' : ''}`}
          onClick={() => setSide('response')}
        >
          Response
        </button>
      </div>

      <div className="split-layout-even">
        <InspectorBlock
          title={side === 'request' ? 'Request Payload' : 'Response Payload'}
          formatted={formattedPayload}
          raw={rawPayload}
          formattedHtml={prettyPayload ? highlightJSON(payload || '') : undefined}
          copyKey={`${attempt.id}-${side}-payload`}
          copiedKey={copiedKey}
          onCopy={handleCopy}
        />
        <InspectorBlock
          title={side === 'request' ? 'Request Headers' : 'Response Headers'}
          formatted={formattedHeaders}
          raw={rawHeaders}
          formattedHtml={highlightJSON(formattedHeaders)}
          copyKey={`${attempt.id}-${side}-headers`}
          copiedKey={copiedKey}
          onCopy={handleCopy}
        />
      </div>
    </div>
  );
}
