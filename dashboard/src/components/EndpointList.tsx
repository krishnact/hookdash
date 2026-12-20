import React, { useState, useEffect } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';

interface EndpointListProps {
  sources: any[];
  onNavigateToSources?: () => void;
}

interface RateLimiterStatus {
  backend: 'redis' | 'memory';
  redis_configured: boolean;
  redis_connected: boolean;
  key_prefix: string;
}

export function EndpointList({ sources, onNavigateToSources }: EndpointListProps) {
  const [endpoints, setEndpoints] = useState<any[]>([]);
  const [rateLimiterStatus, setRateLimiterStatus] = useState<RateLimiterStatus | null>(null);
  const [defaultTimeout, setDefaultTimeout] = useState(30000);
  const [defaultMaxRetries, setDefaultMaxRetries] = useState(8);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Form State (shared between Create and Edit)
  const [editingEndpoint, setEditingEndpoint] = useState<any | null>(null);
  const [url, setUrl] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [eventFilterStr, setEventFilterStr] = useState('');
  const [headersStr, setHeadersStr] = useState('');
  const [timeoutMs, setTimeoutMs] = useState(30000);
  const [maxRetries, setMaxRetries] = useState(8);
  const [rateLimitCountStr, setRateLimitCountStr] = useState('');
  const [rateLimitWindowStr, setRateLimitWindowStr] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [testingEndpointId, setTestingEndpointId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleCopyUrl = async (id: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    } else {
      setFeedback({ type: 'error', message: 'Could not copy URL to clipboard. Please select and copy it manually.' });
    }
  };

  const fetchEndpoints = async (applyDefaultsToForm = false) => {
    try {
      setLoading(true);
      const [data, retryState, healthState] = await Promise.all([
        api.getEndpoints(),
        api.getRetrySettings().catch(() => null),
        api.getHealth().catch(() => null),
      ]);
      setEndpoints(data);
      if (healthState?.rate_limiter) {
        setRateLimiterStatus(healthState.rate_limiter);
      }
      if (retryState?.settings) {
        setDefaultTimeout(retryState.settings.default_timeout);
        setDefaultMaxRetries(retryState.settings.default_max_retries);
        if (applyDefaultsToForm) {
          setTimeoutMs(retryState.settings.default_timeout);
          setMaxRetries(retryState.settings.default_max_retries);
        }
      }
      setError(null);
    } catch (err: any) {
      setError(err.message || 'Failed to load endpoints');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchEndpoints(true);
  }, []);

  const resetForm = (nextTimeout = defaultTimeout, nextMaxRetries = defaultMaxRetries) => {
    setEditingEndpoint(null);
    setUrl('');
    setSourceId('');
    setEventFilterStr('');
    setHeadersStr('');
    setTimeoutMs(nextTimeout);
    setMaxRetries(nextMaxRetries);
    setRateLimitCountStr('');
    setRateLimitWindowStr('');
  };

  const startEdit = (ep: any) => {
    setEditingEndpoint(ep);
    setUrl(ep.url || '');
    setSourceId(ep.source_id || '');
    setEventFilterStr(Array.isArray(ep.event_filter) ? ep.event_filter.join(', ') : '');
    setHeadersStr(ep.headers ? JSON.stringify(ep.headers, null, 2) : '');
    setTimeoutMs(ep.timeout_ms ?? defaultTimeout);
    setMaxRetries(ep.max_retries ?? defaultMaxRetries);
    setRateLimitCountStr(ep.rate_limit_count ? String(ep.rate_limit_count) : '');
    setRateLimitWindowStr(ep.rate_limit_window_sec ? String(ep.rate_limit_window_sec) : '');
    setFeedback(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!url) {
      setFeedback({ type: 'error', message: 'Target URL is required.' });
      return;
    }

    let event_filter: string[] | null = null;
    if (eventFilterStr.trim()) {
      event_filter = eventFilterStr.split(',').map((s) => s.trim()).filter(Boolean);
    }

    let headers: Record<string, string> | null = null;
    if (headersStr.trim()) {
      try {
        headers = JSON.parse(headersStr.trim());
      } catch {
        setFeedback({ type: 'error', message: 'Custom Headers must be valid JSON.' });
        return;
      }
    }

    const hasCount = rateLimitCountStr.trim() !== '';
    const hasWindow = rateLimitWindowStr.trim() !== '';
    if (hasCount !== hasWindow) {
      setFeedback({
        type: 'error',
        message: 'Set both Max Messages and Window (seconds) to enable rate limiting, or leave both blank.',
      });
      return;
    }

    let rate_limit_count: number | null = null;
    let rate_limit_window_sec: number | null = null;
    if (hasCount && hasWindow) {
      rate_limit_count = parseInt(rateLimitCountStr, 10);
      rate_limit_window_sec = parseInt(rateLimitWindowStr, 10);
      if (Number.isNaN(rate_limit_count) || rate_limit_count < 1 || rate_limit_count > 100000) {
        setFeedback({ type: 'error', message: 'Max Messages must be an integer between 1 and 100000.' });
        return;
      }
      if (Number.isNaN(rate_limit_window_sec) || rate_limit_window_sec < 1 || rate_limit_window_sec > 86400) {
        setFeedback({ type: 'error', message: 'Window (seconds) must be an integer between 1 and 86400.' });
        return;
      }
    }

    const payload = {
      url,
      source_id: sourceId || null,
      event_filter,
      headers,
      timeout_ms: timeoutMs,
      max_retries: maxRetries,
      rate_limit_count,
      rate_limit_window_sec,
    };

    try {
      setIsSubmitting(true);
      setFeedback(null);

      if (editingEndpoint) {
        await api.updateEndpoint(editingEndpoint.id, payload);
        resetForm();
        await fetchEndpoints();
        setFeedback({ type: 'success', message: 'Endpoint updated successfully.' });
      } else {
        await api.createEndpoint(payload);
        resetForm();
        await fetchEndpoints();
        setFeedback({ type: 'success', message: 'Endpoint created successfully.' });
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Failed to save endpoint: ${err.message}` });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm('Are you sure you want to delete this endpoint?')) return;
    try {
      setFeedback(null);
      await api.deleteEndpoint(id);
      if (editingEndpoint?.id === id) {
        resetForm();
      }
      await fetchEndpoints();
      setFeedback({ type: 'success', message: 'Endpoint deleted.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Delete failed: ${err.message}` });
    }
  };

  const handleToggleActive = async (ep: any) => {
    try {
      setFeedback(null);
      await api.updateEndpoint(ep.id, { active: !ep.active });
      await fetchEndpoints();
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Failed to toggle status: ${err.message}` });
    }
  };

  const handleTestEndpoint = async (id: string) => {
    try {
      setTestingEndpointId(id);
      setFeedback(null);
      const res = await api.testEndpoint(id);
      if (res.success) {
        setFeedback({
          type: 'success',
          message: `Test succeeded (HTTP ${res.status_code}).`,
        });
      } else {
        setFeedback({
          type: 'error',
          message: `Test failed: ${res.error || `HTTP ${res.status_code}`}`,
        });
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Test request failed: ${err.message}` });
    } finally {
      setTestingEndpointId(null);
    }
  };

  if (loading) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading endpoints...</div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '32px' }} className="animate-fade-in">
      {feedback && (
        <div
          className="glass"
          style={{
            padding: '14px 18px',
            borderRadius: '10px',
            borderColor: feedback.type === 'success' ? 'rgba(16, 185, 129, 0.35)' : 'rgba(239, 68, 68, 0.35)',
            background: feedback.type === 'success' ? 'rgba(16, 185, 129, 0.08)' : 'rgba(239, 68, 68, 0.08)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '12px',
          }}
        >
          <span style={{ fontSize: '14px', color: feedback.type === 'success' ? 'var(--success-color)' : 'var(--error-color)' }}>
            {feedback.message}
          </span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--text-secondary)',
              cursor: 'pointer',
              fontSize: '16px',
              padding: '0 4px',
            }}
            aria-label="Dismiss message"
          >
            ×
          </button>
        </div>
      )}

      {/* List Endpoints */}
      <div className="glass" style={{ padding: '24px', borderRadius: '12px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px', flexWrap: 'wrap', gap: '12px' }}>
          <h2 style={{ fontSize: '18px', fontWeight: 600 }}>Configured Endpoints</h2>
          {rateLimiterStatus && (
            <span
              style={{
                fontSize: '12px',
                padding: '3px 10px',
                borderRadius: '9999px',
                background:
                  rateLimiterStatus.backend === 'redis'
                    ? 'rgba(16, 185, 129, 0.1)'
                    : rateLimiterStatus.redis_configured
                      ? 'rgba(245, 158, 11, 0.1)'
                      : 'rgba(255, 255, 255, 0.05)',
                color:
                  rateLimiterStatus.backend === 'redis'
                    ? 'var(--success-color)'
                    : rateLimiterStatus.redis_configured
                      ? 'var(--warning-color)'
                      : 'var(--text-secondary)',
                border: `1px solid ${
                  rateLimiterStatus.backend === 'redis'
                    ? 'rgba(16, 185, 129, 0.25)'
                    : rateLimiterStatus.redis_configured
                      ? 'rgba(245, 158, 11, 0.25)'
                      : 'var(--border-color)'
                }`,
              }}
            >
              {rateLimiterStatus.backend === 'redis'
                ? 'Rate Limiter: Redis'
                : rateLimiterStatus.redis_configured
                  ? 'Rate Limiter: Redis offline (In-Memory fallback)'
                  : 'Rate Limiter: In-Memory'}
            </span>
          )}
        </div>

        {error && <div style={{ color: 'var(--error-color)', marginBottom: '16px' }}>{error}</div>}

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', minWidth: '820px' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--border-color)', color: 'var(--text-secondary)', fontSize: '13px' }}>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Target URL</th>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Bound Source</th>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Rate Limit</th>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Circuit State</th>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Status</th>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {endpoints.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ padding: '40px 16px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    No forwarding endpoints configured yet.
                  </td>
                </tr>
              ) : (
                endpoints.map((ep) => (
                  <tr key={ep.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.03)', fontSize: '14px' }}>
                    <td style={{ padding: '16px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 500 }}>{ep.url}</span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ padding: '2px 8px', fontSize: '11px' }}
                          onClick={() => handleCopyUrl(ep.id, ep.url)}
                        >
                          {copiedId === ep.id ? 'Copied!' : 'Copy'}
                        </button>
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '2px', display: 'flex', gap: '12px' }}>
                        <span>Timeout: {ep.timeout_ms}ms</span>
                        <span>Max Retries: {ep.max_retries}</span>
                      </div>
                      {ep.event_filter && (
                        <div style={{ marginTop: '6px', display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                          {ep.event_filter.map((filter: string, idx: number) => (
                            <span key={idx} style={{ fontSize: '10px', background: 'rgba(59,130,246,0.1)', color: 'var(--accent-color)', padding: '1px 6px', borderRadius: '4px', border: '1px solid rgba(59,130,246,0.2)' }}>
                              {filter}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td style={{ padding: '16px' }}>
                      {ep.source_name ? (
                        <span style={{ background: 'rgba(255,255,255,0.05)', padding: '2px 8px', borderRadius: '4px', fontSize: '12px', border: '1px solid var(--border-color)' }}>
                          {ep.source_name}
                        </span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)', fontSize: '13px' }}>Universal (Any)</span>
                      )}
                    </td>
                    <td style={{ padding: '16px' }}>
                      {ep.rate_limit_count && ep.rate_limit_window_sec ? (
                        <span
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: '12px',
                            background: 'rgba(59, 130, 246, 0.1)',
                            color: 'var(--accent-color)',
                            padding: '2px 8px',
                            borderRadius: '4px',
                            border: '1px solid rgba(59, 130, 246, 0.2)',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {ep.rate_limit_count} / {ep.rate_limit_window_sec}s
                        </span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)', fontSize: '13px' }}>Unlimited</span>
                      )}
                    </td>
                    <td style={{ padding: '16px' }}>
                      <span
                        style={{
                          textTransform: 'capitalize',
                          color: ep.circuit_state === 'closed' ? 'var(--success-color)' : ep.circuit_state === 'open' ? 'var(--error-color)' : 'var(--warning-color)',
                          fontWeight: 500,
                        }}
                      >
                        {ep.circuit_state}
                      </span>
                    </td>
                    <td style={{ padding: '16px' }}>
                      <button
                        type="button"
                        onClick={() => handleToggleActive(ep)}
                        style={{
                          background: ep.active ? 'rgba(16, 185, 129, 0.1)' : 'rgba(255, 255, 255, 0.05)',
                          border: '1px solid',
                          borderColor: ep.active ? 'rgba(16, 185, 129, 0.2)' : 'var(--border-color)',
                          color: ep.active ? 'var(--success-color)' : 'var(--text-secondary)',
                          padding: '4px 10px',
                          borderRadius: '6px',
                          cursor: 'pointer',
                          fontSize: '12px',
                        }}
                      >
                        {ep.active ? 'Active' : 'Inactive'}
                      </button>
                    </td>
                    <td style={{ padding: '16px' }}>
                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ padding: '4px 10px', fontSize: '12px' }}
                          onClick={() => startEdit(ep)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ padding: '4px 10px', fontSize: '12px' }}
                          onClick={() => handleTestEndpoint(ep.id)}
                          disabled={testingEndpointId === ep.id}
                        >
                          {testingEndpointId === ep.id ? 'Testing...' : 'Test'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger"
                          style={{ padding: '4px 10px', fontSize: '12px' }}
                          onClick={() => handleDelete(ep.id)}
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add / Edit Endpoint Form */}
      <div className="glass" style={{ padding: '24px', borderRadius: '12px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
          <h3 style={{ fontSize: '16px', fontWeight: 600 }}>
            {editingEndpoint ? `Edit Endpoint: ${editingEndpoint.url}` : 'Add Target Endpoint'}
          </h3>
          {editingEndpoint && (
            <button
              type="button"
              className="btn btn-secondary"
              style={{ padding: '4px 12px', fontSize: '12px' }}
              onClick={() => resetForm()}
            >
              Cancel Edit
            </button>
          )}
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '16px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>Target URL</label>
              <input
                type="url"
                className="input"
                placeholder="https://my-app.com/api/webhooks"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                required
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>Bound Source</label>
              <select
                className="input"
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
              >
                <option value="">Universal (Deliver any webhook source)</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>{s.name} ({s.provider})</option>
                ))}
              </select>
              {sources.length === 0 && onNavigateToSources && (
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  No sources yet.{' '}
                  <button
                    type="button"
                    onClick={onNavigateToSources}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: 'var(--accent-color)',
                      cursor: 'pointer',
                      fontSize: '11px',
                      textDecoration: 'underline',
                    }}
                  >
                    Create one in Sources
                  </button>
                  .
                </span>
              )}
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '16px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>Event Filters (comma separated)</label>
              <input
                type="text"
                className="input"
                placeholder="payment.*, invoice.created"
                value={eventFilterStr}
                onChange={(e) => setEventFilterStr(e.target.value)}
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>Optional. Restricts webhook forwarding. Globs are supported.</span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>Custom Headers (JSON)</label>
              <textarea
                className="input"
                placeholder='{ "x-custom-key": "my-secret-val" }'
                value={headersStr}
                onChange={(e) => setHeadersStr(e.target.value)}
                rows={2}
                style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', resize: 'vertical' }}
              />
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '16px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>Timeout (ms)</label>
              <input
                type="number"
                className="input"
                value={timeoutMs}
                onChange={(e) => setTimeoutMs(parseInt(e.target.value, 10) || defaultTimeout)}
                min={1000}
                max={120000}
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>Max Retries</label>
              <input
                type="number"
                className="input"
                value={maxRetries}
                onChange={(e) => {
                  const v = parseInt(e.target.value, 10);
                  setMaxRetries(Number.isNaN(v) ? defaultMaxRetries : v);
                }}
                min={0}
                max={50}
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Rate Limit: Max Messages <span style={{ color: 'var(--text-muted)' }}>(optional)</span>
              </label>
              <input
                type="number"
                className="input"
                placeholder="e.g. 5"
                value={rateLimitCountStr}
                onChange={(e) => setRateLimitCountStr(e.target.value)}
                min={1}
                max={100000}
              />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Rate Limit: Window (sec) <span style={{ color: 'var(--text-muted)' }}>(optional)</span>
              </label>
              <input
                type="number"
                className="input"
                placeholder="e.g. 60"
                value={rateLimitWindowStr}
                onChange={(e) => setRateLimitWindowStr(e.target.value)}
                min={1}
                max={86400}
              />
            </div>
          </div>

          <span style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '-8px' }}>
            Example: <strong>5</strong> messages per <strong>60</strong> seconds. Excess deliveries stay queued and are deferred without consuming retries or opening the circuit breaker. Leave both blank for unlimited.
          </span>

          <div style={{ display: 'flex', gap: '10px', marginTop: '8px' }}>
            <button type="submit" className="btn btn-primary" disabled={isSubmitting}>
              {isSubmitting
                ? editingEndpoint
                  ? 'Saving...'
                  : 'Creating...'
                : editingEndpoint
                  ? 'Save Changes'
                  : 'Add Endpoint'}
            </button>
            {editingEndpoint && (
              <button type="button" className="btn btn-secondary" onClick={() => resetForm()} disabled={isSubmitting}>
                Cancel
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
