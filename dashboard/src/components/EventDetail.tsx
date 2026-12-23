import { useState, useEffect } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { StatusBadge } from './StatusBadge.tsx';
import { AttemptInspector, type DeliveryAttemptView } from './AttemptInspector.tsx';
import {
  ArrowLeftIcon,
  CheckIcon,
  CopyIcon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TrashIcon,
  XIcon,
} from './Icons.tsx';

interface EventDetailProps {
  eventId: string;
  onBack: () => void;
}

export function EventDetail({ eventId, onBack }: EventDetailProps) {
  const [event, setEvent] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [replaying, setReplaying] = useState(false);
  const [reprocessing, setReprocessing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [selectedAttemptId, setSelectedAttemptId] = useState<string | null>(null);

  const fetchDetail = async () => {
    try {
      setLoading(true);
      const data = await api.getEvent(eventId);
      setEvent(data);
      setError(null);
      const history = (data.deliveries ?? []).flatMap((del: any) => del.attempt_history ?? []) as DeliveryAttemptView[];
      setSelectedAttemptId((prev) => {
        if (prev && history.some((item) => item.id === prev)) return prev;
        return history.length > 0 ? history[history.length - 1].id : null;
      });
    } catch (err: any) {
      setError(err.message || 'Failed to load event details');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchDetail();
  }, [eventId]);

  const handleCopy = async (key: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } else {
      setFeedback({ type: 'error', message: 'Could not copy to clipboard. Please copy manually.' });
    }
  };

  const handleReplay = async () => {
    if (!window.confirm('Replay all active endpoint deliveries for this event?')) return;
    try {
      setReplaying(true);
      setFeedback(null);
      await api.replayEvent(eventId);
      setFeedback({ type: 'success', message: 'Event deliveries requeued.' });
      fetchDetail();
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Replay failed: ${err.message}` });
    } finally {
      setReplaying(false);
    }
  };

  const handleReprocessTransformFailed = async () => {
    if (!window.confirm('Reprocess Transform Failed deliveries for this event? Original timestamps are kept.')) return;
    try {
      setReprocessing(true);
      setFeedback(null);
      const res = await api.reprocessEventTransformFailed(eventId);
      setFeedback({
        type: 'success',
        message: `Requeued ${res.requeued ?? 0} parked delivery(ies). ${res.still_failed ?? 0} still failed, ${res.dropped ?? 0} dropped.`,
      });
      fetchDetail();
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Reprocess failed: ${err.message}` });
    } finally {
      setReprocessing(false);
    }
  };

  const handleDelete = async () => {
    if (!window.confirm('Delete this event permanently? This cannot be undone.')) return;
    try {
      setDeleting(true);
      await api.deleteEvent(eventId);
      onBack();
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Delete failed: ${err.message}` });
      setDeleting(false);
    }
  };

  const highlightJSON = (jsonStr: string) => {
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
  };

  if (loading) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading event details...</div>;
  }

  if (error || !event) {
    return (
      <div className="card">
        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px', alignItems: 'flex-start' }}>
          <div style={{ color: '#f87171' }}>{error || 'Event not found'}</div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
            <ArrowLeftIcon size={13} /> Back to Events
          </button>
        </div>
      </div>
    );
  }

  const prettyHeaders = (() => {
    try {
      return JSON.stringify(JSON.parse(event.headers), null, 2);
    } catch {
      return event.headers;
    }
  })();

  const prettyBody = (() => {
    try {
      return JSON.stringify(JSON.parse(event.body), null, 2);
    } catch {
      return event.body;
    }
  })();

  const receivedDate = new Date(
    typeof event.received_at === 'string' && !event.received_at.includes('T')
      ? `${event.received_at.replace(' ', 'T')}Z`
      : event.received_at,
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
      {/* Compact Action Header */}
      <div className="card" style={{ padding: '12px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
            <ArrowLeftIcon size={13} /> Back
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="code-chip" style={{ fontSize: '12px' }}>{event.id}</span>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => handleCopy('id', event.id)}
              title="Copy Event ID"
            >
              {copiedKey === 'id' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
            </button>
          </div>
          <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
            {receivedDate.toLocaleString()}
          </span>
        </div>

        <div style={{ display: 'flex', gap: '8px' }}>
          {Array.isArray(event.deliveries) && event.deliveries.some((del: any) => del.status === 'transform_failed') && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleReprocessTransformFailed}
              disabled={reprocessing}
            >
              {reprocessing ? 'Reprocessing...' : 'Reprocess Transform Failed'}
            </button>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={fetchDetail} disabled={loading}>
            <RefreshIcon size={13} />
            Refresh
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={handleReplay} disabled={replaying}>
            <RefreshIcon size={13} />
            {replaying ? 'Replaying...' : 'Replay'}
          </button>
          <button type="button" className="btn btn-danger btn-sm" onClick={handleDelete} disabled={deleting}>
            <TrashIcon size={13} />
            {deleting ? 'Deleting...' : 'Delete'}
          </button>
        </div>
      </div>

      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      <div className="split-layout">
        {/* Left: Metadata + Headers + Payload */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 }}>
          <div className="card">
            <div className="card-header">
              <h3 className="card-title">Metadata</h3>
              <span className="badge badge-neutral">{event.source_provider}</span>
            </div>
            <div className="card-body">
              <div className="form-grid-3" style={{ gap: '14px' }}>
                <div>
                  <div className="field-hint">Source</div>
                  <div style={{ fontWeight: 500, marginTop: '2px' }}>{event.source_name}</div>
                </div>
                <div>
                  <div className="field-hint">Event Type</div>
                  <div className="mono" style={{ fontSize: '12px', marginTop: '2px' }}>
                    {event.event_type || 'none'}
                  </div>
                </div>
                <div>
                  <div className="field-hint">Signature</div>
                  <div style={{ marginTop: '2px' }}>
                    {event.signature_valid === 1 ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: '#34d399', fontSize: '12px' }}>
                        <ShieldCheckIcon size={13} /> Valid
                      </span>
                    ) : event.signature_valid === 0 ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: '#f87171', fontSize: '12px' }}>
                        <ShieldAlertIcon size={13} /> Invalid
                      </span>
                    ) : (
                      <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>Unchecked</span>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h3 className="card-title">Payload Body</h3>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => handleCopy('body', prettyBody)}
              >
                {copiedKey === 'body' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                {copiedKey === 'body' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <div className="card-body">
              <pre
                className="code-block"
                style={{ maxHeight: '420px' }}
                dangerouslySetInnerHTML={{ __html: highlightJSON(event.body) }}
              />
            </div>
          </div>

          {event.query ? (
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Query Parameters</h3>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => handleCopy('query', event.query)}
                >
                  {copiedKey === 'query' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                  {copiedKey === 'query' ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className="card-body">
                <pre className="code-block" style={{ maxHeight: '160px' }}>
                  {event.query}
                </pre>
              </div>
            </div>
          ) : null}

          <div className="card">
            <div className="card-header">
              <h3 className="card-title">Request Headers</h3>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => handleCopy('headers', prettyHeaders)}
              >
                {copiedKey === 'headers' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                {copiedKey === 'headers' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <div className="card-body">
              <pre className="code-block" style={{ maxHeight: '220px' }}>
                {prettyHeaders}
              </pre>
            </div>
          </div>
        </div>

        {/* Right: Sticky Delivery Timeline */}
        <div className="card sticky-panel">
          <div className="card-header">
            <h3 className="card-title">Delivery Timeline</h3>
            <span className="badge badge-neutral mono">{event.deliveries.length}</span>
          </div>
          <div className="card-body">
            {event.deliveries.length === 0 ? (
              <div className="empty-state" style={{ padding: '20px 10px' }}>
                No matching endpoints triggered deliveries for this event.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                {event.deliveries.map((del: any) => (
                  <div
                    key={del.id}
                    style={{
                      borderLeft: '2px solid var(--border-color)',
                      paddingLeft: '14px',
                      position: 'relative',
                    }}
                  >
                    <div
                      style={{
                        position: 'absolute',
                        left: '-5px',
                        top: '5px',
                        width: '8px',
                        height: '8px',
                        borderRadius: '50%',
                        background:
                          del.status === 'success'
                            ? 'var(--success-color)'
                            : del.status === 'dead'
                              ? 'var(--dead-color)'
                              : del.status === 'failed'
                                ? 'var(--error-color)'
                                : del.status === 'retrying'
                                  ? 'var(--accent-color)'
                                  : 'var(--warning-color)',
                      }}
                    />
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', marginBottom: '6px' }}>
                      <span style={{ fontSize: '12px', fontWeight: 500, wordBreak: 'break-all' }}>
                        {del.endpoint_name?.trim() ? del.endpoint_name : del.endpoint_url}
                        {del.endpoint_name?.trim() && (
                          <span className="mono" style={{ display: 'block', fontWeight: 400, color: 'var(--text-muted)', marginTop: '2px' }}>
                            {del.endpoint_url}
                          </span>
                        )}
                      </span>
                      <StatusBadge status={del.status} />
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', fontSize: '11.5px', color: 'var(--text-secondary)' }}>
                      <span>Attempts: <strong className="mono">{del.attempts}</strong></span>
                      {del.last_status_code && (
                        <span>
                          HTTP:{' '}
                          <strong
                            className="mono"
                            style={{
                              color:
                                del.last_status_code >= 200 && del.last_status_code < 300
                                  ? '#34d399'
                                  : '#f87171',
                            }}
                          >
                            {del.last_status_code}
                          </strong>
                        </span>
                      )}
                    </div>

                    {del.last_error && (
                      <div
                        className="mono"
                        style={{
                          marginTop: '6px',
                          fontSize: '11px',
                          color: '#fca5a5',
                          background: 'var(--error-soft)',
                          border: '1px solid var(--error-border)',
                          padding: '6px 8px',
                          borderRadius: '6px',
                          wordBreak: 'break-word',
                        }}
                      >
                        {del.last_error}
                      </div>
                    )}

                    {del.first_eligible_at &&
                      (del.status === 'pending' || del.status === 'retrying') &&
                      Date.parse(del.first_eligible_at) > Date.now() && (
                      <div style={{ marginTop: '4px', fontSize: '11px', color: '#93c5fd' }}>
                        Eligible at: {new Date(del.first_eligible_at).toLocaleString()}
                      </div>
                    )}

                    {del.next_retry_at && del.status !== 'success' && del.status !== 'dead' && (
                      <div style={{ marginTop: '4px', fontSize: '11px', color: '#fbbf24' }}>
                        Next attempt: {new Date(del.next_retry_at).toLocaleString()}
                      </div>
                    )}

                    {del.completed_at && (
                      <div style={{ marginTop: '4px', fontSize: '11px', color: 'var(--text-muted)' }}>
                        Updated: {new Date(del.completed_at).toLocaleString()}
                      </div>
                    )}

                    {Array.isArray(del.attempt_history) && del.attempt_history.length > 0 ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '8px' }}>
                        {del.attempt_history.map((att: DeliveryAttemptView) => {
                          const selected = selectedAttemptId === att.id;
                          return (
                            <button
                              key={att.id}
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => setSelectedAttemptId(att.id)}
                              style={{
                                justifyContent: 'space-between',
                                width: '100%',
                                border: selected ? '1px solid var(--accent-border)' : '1px solid var(--border-color)',
                                background: selected ? 'var(--accent-soft)' : 'var(--surface-2)',
                                padding: '6px 8px',
                              }}
                            >
                              <span className="mono">#{att.attempt}</span>
                              <span style={{ color: att.status === 'success' ? '#34d399' : '#f87171' }}>
                                {att.response_status ?? att.status}
                              </span>
                              <span style={{ color: 'var(--text-muted)' }}>
                                {new Date(att.attempted_at).toLocaleTimeString()}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ) : del.attempts > 0 ? (
                      <div style={{ marginTop: '8px', fontSize: '11px', color: 'var(--text-muted)' }}>
                        Attempt snapshots are available for deliveries made after this update.
                      </div>
                    ) : (
                      <div style={{ marginTop: '8px', fontSize: '11px', color: 'var(--text-muted)' }}>
                        No HTTP attempts yet.
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {(() => {
        const selected = (event.deliveries ?? [])
          .flatMap((del: any) =>
            (del.attempt_history ?? []).map((att: DeliveryAttemptView) => ({
              att,
              label: del.endpoint_name?.trim() ? del.endpoint_name : del.endpoint_url,
            })),
          )
          .find((item: { att: DeliveryAttemptView }) => item.att.id === selectedAttemptId);
        if (!selected) return null;
        return <AttemptInspector attempt={selected.att} endpointLabel={selected.label} />;
      })()}
    </div>
  );
}
