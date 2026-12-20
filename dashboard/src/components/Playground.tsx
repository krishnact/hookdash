import React, { useState, useEffect } from 'react';
import { api } from '../api/client.ts';
import { PlayIcon, ShieldCheckIcon, XIcon } from './Icons.tsx';

interface PlaygroundProps {
  sources: any[];
  onInspectEvent: (eventId: string) => void;
  onNavigateToSources: () => void;
}

const TEMPLATES: Record<string, { eventType: string; payload: object }> = {
  generic: {
    eventType: 'order.created',
    payload: {
      event: 'order.created',
      id: 'ord_test_001',
      data: { customer_email: 'dev@example.com', total: 49.99, currency: 'USD' },
    },
  },
  stripe: {
    eventType: 'payment_intent.succeeded',
    payload: {
      id: 'evt_test_stripe_001',
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_test_123', amount: 4200, currency: 'usd', status: 'succeeded' } },
    },
  },
  github: {
    eventType: 'push',
    payload: {
      ref: 'refs/heads/main',
      repository: { full_name: 'acme/hookdash-demo' },
      pusher: { name: 'octocat' },
      commits: [{ id: 'abc1234', message: 'feat: test webhook from playground' }],
    },
  },
  twilio: {
    eventType: 'message.delivered',
    payload: {
      EventType: 'message.delivered',
      MessageSid: 'SM_test_001',
      From: '+15550001111',
      To: '+15550002222',
      MessageStatus: 'delivered',
    },
  },
  shopify: {
    eventType: 'orders/create',
    payload: {
      id: 820982911946154500,
      email: 'buyer@example.com',
      total_price: '99.00',
      currency: 'USD',
      financial_status: 'paid',
    },
  },
};

export function Playground({ sources, onInspectEvent, onNavigateToSources }: PlaygroundProps) {
  const [selectedSource, setSelectedSource] = useState<string>('');
  const [eventType, setEventType] = useState('order.created');
  const [headersStr, setHeadersStr] = useState('');
  const [payloadStr, setPayloadStr] = useState(() => JSON.stringify(TEMPLATES.generic.payload, null, 2));
  const [autoSign, setAutoSign] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<any | null>(null);

  useEffect(() => {
    if (!selectedSource && sources.length > 0) {
      const first = sources[0];
      setSelectedSource(first.name);
      const tpl = TEMPLATES[first.provider] ?? TEMPLATES.generic;
      setEventType(tpl.eventType);
      setPayloadStr(JSON.stringify(tpl.payload, null, 2));
    }
  }, [sources, selectedSource]);

  const activeSource = sources.find((s) => s.name === selectedSource);

  const applyTemplate = (provider: string) => {
    const tpl = TEMPLATES[provider] ?? TEMPLATES.generic;
    setEventType(tpl.eventType);
    setPayloadStr(JSON.stringify(tpl.payload, null, 2));
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSource) {
      setError('Select a source first.');
      return;
    }

    let headers: Record<string, string> | undefined;
    if (headersStr.trim()) {
      try {
        headers = JSON.parse(headersStr.trim());
      } catch {
        setError('Custom headers must be valid JSON.');
        return;
      }
    }

    let parsedPayload: unknown = payloadStr;
    try {
      parsedPayload = JSON.parse(payloadStr);
    } catch {
      parsedPayload = payloadStr;
    }

    try {
      setSending(true);
      setError(null);
      const res = await api.sendPlaygroundEvent({
        source: selectedSource,
        event_type: eventType.trim() || undefined,
        headers,
        payload: parsedPayload,
        auto_sign: autoSign,
      });
      setResult(res);
    } catch (err: any) {
      setError(err.message || 'Failed to send test webhook.');
    } finally {
      setSending(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
      {error && (
        <div className="banner banner-error">
          <span>{error}</span>
          <button type="button" className="banner-close" onClick={() => setError(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      <div className="split-layout">
        {/* Left: Request Builder */}
        <form onSubmit={handleSend} className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Send Test Webhook</h2>
              <p className="card-subtitle">Runs through the real ingestion, verification, transform, and delivery pipeline</p>
            </div>
            <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
              {Object.keys(TEMPLATES).map((key) => (
                <button
                  key={key}
                  type="button"
                  className="btn btn-secondary btn-xs"
                  style={{ textTransform: 'capitalize' }}
                  onClick={() => applyTemplate(key)}
                >
                  {key}
                </button>
              ))}
            </div>
          </div>

          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div className="form-grid-2">
              <div className="field">
                <label htmlFor="pg-source" className="field-label">Target Source</label>
                {sources.length === 0 ? (
                  <div style={{ fontSize: '12px', color: 'var(--text-muted)', padding: '6px 0' }}>
                    No sources configured.{' '}
                    <button
                      type="button"
                      onClick={onNavigateToSources}
                      style={{ background: 'none', border: 'none', color: '#60a5fa', cursor: 'pointer', textDecoration: 'underline', padding: 0 }}
                    >
                      Create one in Sources
                    </button>
                  </div>
                ) : (
                  <select
                    id="pg-source"
                    className="input"
                    value={selectedSource}
                    onChange={(e) => {
                      setSelectedSource(e.target.value);
                      const next = sources.find((s) => s.name === e.target.value);
                      if (next) applyTemplate(next.provider);
                    }}
                  >
                    {sources.map((s) => (
                      <option key={s.id} value={s.name}>
                        {s.name} ({s.provider})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="field">
                <label htmlFor="pg-event-type" className="field-label">Event Type (optional)</label>
                <input
                  id="pg-event-type"
                  type="text"
                  className="input mono"
                  style={{ fontSize: '12px' }}
                  placeholder="e.g. payment_intent.succeeded"
                  value={eventType}
                  onChange={(e) => setEventType(e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <label htmlFor="pg-payload" className="field-label">Payload (JSON or raw text)</label>
              <textarea
                id="pg-payload"
                className="input mono"
                rows={10}
                style={{ fontSize: '12px', resize: 'vertical', lineHeight: 1.5 }}
                value={payloadStr}
                onChange={(e) => setPayloadStr(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="pg-headers" className="field-label">Extra Headers (JSON, optional)</label>
              <textarea
                id="pg-headers"
                className="input mono"
                rows={2}
                placeholder='{ "x-request-id": "test-123" }'
                style={{ fontSize: '12px', resize: 'vertical' }}
                value={headersStr}
                onChange={(e) => setHeadersStr(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12.5px', color: 'var(--text-secondary)', cursor: 'pointer' }}>
                <input type="checkbox" checked={autoSign} onChange={(e) => setAutoSign(e.target.checked)} />
                <span>
                  Auto-sign server-side
                  {activeSource?.has_signing_secret ? ' (uses stored secret)' : ' (source has no secret)'}
                </span>
              </label>

              <button type="submit" className="btn btn-primary btn-sm" disabled={sending || sources.length === 0}>
                <PlayIcon size={12} />
                {sending ? 'Sending...' : 'Send Test Webhook'}
              </button>
            </div>
          </div>
        </form>

        {/* Right: Response Inspector */}
        <div className="card sticky-panel">
          <div className="card-header">
            <h3 className="card-title">Response</h3>
            {result && (
              <span className={`badge ${result.ok ? 'badge-success' : 'badge-failed'} mono`}>
                <span className="badge-dot" />
                HTTP {result.status_code}
              </span>
            )}
          </div>

          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {!result ? (
              <div className="empty-state" style={{ padding: '28px 12px' }}>
                <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>No request sent yet</span>
                <span style={{ fontSize: '12px' }}>Pick a source and send a test event to inspect the response.</span>
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                  <span className="badge badge-accent" style={{ textTransform: 'capitalize' }}>
                    {result.provider}
                  </span>
                  {result.signed_with_header ? (
                    <span className="badge badge-success mono">
                      <ShieldCheckIcon size={11} /> {result.signed_with_header}
                    </span>
                  ) : (
                    <span className="badge badge-neutral">Unsigned</span>
                  )}
                </div>

                {result.response?.event_id && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 12px', borderRadius: '8px', background: 'var(--surface-2)', border: '1px solid var(--border-color)' }}>
                    <div>
                      <div className="field-hint">Event ID</div>
                      <code className="mono" style={{ fontSize: '12px' }}>{result.response.event_id}</code>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() => onInspectEvent(result.response.event_id)}
                    >
                      Inspect Event
                    </button>
                  </div>
                )}

                <div>
                  <div className="field-hint" style={{ marginBottom: '6px' }}>Response Body</div>
                  <pre className="code-block" style={{ maxHeight: '220px', fontSize: '11.5px' }}>
                    {typeof result.response === 'string'
                      ? result.response
                      : JSON.stringify(result.response, null, 2)}
                  </pre>
                </div>

                <div>
                  <div className="field-hint" style={{ marginBottom: '6px' }}>Headers Sent</div>
                  <pre className="code-block" style={{ maxHeight: '180px', fontSize: '11px' }}>
                    {JSON.stringify(result.headers_sent, null, 2)}
                  </pre>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
