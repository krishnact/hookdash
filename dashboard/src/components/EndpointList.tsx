import React, { useState, useEffect } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import {
  CheckIcon,
  CopyIcon,
  EditIcon,
  SendIcon,
  TrashIcon,
  XIcon,
} from './Icons.tsx';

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
  const [defaultMaxInFlight, setDefaultMaxInFlight] = useState(5);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
    curl?: string;
    response?: string;
  } | null>(null);

  // Form State
  const [editingEndpoint, setEditingEndpoint] = useState<any | null>(null);
  const [url, setUrl] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [eventFilterStr, setEventFilterStr] = useState('');
  const [headersStr, setHeadersStr] = useState('');
  const [timeoutMs, setTimeoutMs] = useState(30000);
  const [maxRetries, setMaxRetries] = useState(8);
  const [rateLimitCountStr, setRateLimitCountStr] = useState('');
  const [rateLimitWindowStr, setRateLimitWindowStr] = useState('');
  const [maxInFlightStr, setMaxInFlightStr] = useState('');
  const [batchSizeStr, setBatchSizeStr] = useState('');
  const [batchWindowMsStr, setBatchWindowMsStr] = useState('');
  const [transformScript, setTransformScript] = useState('');
  const [samplePayloadStr, setSamplePayloadStr] = useState('{\n  "event": "order.created",\n  "data": { "id": 123, "amount": 4900 }\n}');
  const [previewResult, setPreviewResult] = useState<{ ok: boolean; output: string } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [testingEndpointId, setTestingEndpointId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleCopyUrl = async (id: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } else {
      setFeedback({ type: 'error', message: 'Could not copy URL to clipboard. Please select and copy manually.' });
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
        setDefaultMaxInFlight(retryState.settings.default_max_in_flight ?? 5);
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
    setMaxInFlightStr('');
    setBatchSizeStr('');
    setBatchWindowMsStr('');
    setTransformScript('');
    setPreviewResult(null);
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
    setMaxInFlightStr(ep.max_in_flight ? String(ep.max_in_flight) : '');
    setBatchSizeStr(ep.batch_size ? String(ep.batch_size) : '');
    setBatchWindowMsStr(ep.batch_window_ms ? String(ep.batch_window_ms) : '');
    setTransformScript(ep.transform_script || '');
    setPreviewResult(null);
    setFeedback(null);
  };

  const handlePreviewTransform = async () => {
    if (!transformScript.trim()) {
      setPreviewResult({ ok: false, output: 'Enter a transform script to preview.' });
      return;
    }
    let parsedPayload: unknown = samplePayloadStr;
    try {
      parsedPayload = JSON.parse(samplePayloadStr);
    } catch {
      parsedPayload = samplePayloadStr;
    }
    try {
      setPreviewing(true);
      const res = await api.previewTransform({
        script: transformScript,
        payload: parsedPayload,
      });
      if (res.dropped) {
        setPreviewResult({
          ok: true,
          output: `DROPPED (would not be forwarded)${res.drop_reason ? `\nReason: ${res.drop_reason}` : ''}\n\n// Completed in ${res.duration_ms}ms`,
        });
        return;
      }
      let formatted = res.body;
      try {
        formatted = JSON.stringify(JSON.parse(res.body), null, 2);
      } catch {
        // Keep raw output
      }
      setPreviewResult({ ok: true, output: `${formatted}\n\n// Completed in ${res.duration_ms}ms` });
    } catch (err: any) {
      setPreviewResult({ ok: false, output: err.message || 'Transform preview failed' });
    } finally {
      setPreviewing(false);
    }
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
        message: 'Set both Max Messages and Window (sec), or leave both blank.',
      });
      return;
    }

    let rate_limit_count: number | null = null;
    let rate_limit_window_sec: number | null = null;
    if (hasCount && hasWindow) {
      rate_limit_count = parseInt(rateLimitCountStr, 10);
      rate_limit_window_sec = parseInt(rateLimitWindowStr, 10);
      if (Number.isNaN(rate_limit_count) || rate_limit_count < 1 || rate_limit_count > 100000) {
        setFeedback({ type: 'error', message: 'Max Messages must be between 1 and 100000.' });
        return;
      }
      if (Number.isNaN(rate_limit_window_sec) || rate_limit_window_sec < 1 || rate_limit_window_sec > 86400) {
        setFeedback({ type: 'error', message: 'Window (sec) must be between 1 and 86400.' });
        return;
      }
    }

    const hasBatchSize = batchSizeStr.trim() !== '';
    const hasBatchWindow = batchWindowMsStr.trim() !== '';
    if (hasBatchSize !== hasBatchWindow) {
      setFeedback({
        type: 'error',
        message: 'Set both Batch Size and Batch Window (ms), or leave both blank.',
      });
      return;
    }

    let batch_size: number | null = null;
    let batch_window_ms: number | null = null;
    if (hasBatchSize && hasBatchWindow) {
      batch_size = parseInt(batchSizeStr, 10);
      batch_window_ms = parseInt(batchWindowMsStr, 10);
      if (Number.isNaN(batch_size) || batch_size < 2 || batch_size > 500) {
        setFeedback({ type: 'error', message: 'Batch Size must be between 2 and 500.' });
        return;
      }
      if (Number.isNaN(batch_window_ms) || batch_window_ms < 100 || batch_window_ms > 300000) {
        setFeedback({ type: 'error', message: 'Batch Window (ms) must be between 100 and 300000.' });
        return;
      }
    }

    let max_in_flight: number | null = null;
    if (maxInFlightStr.trim() !== '') {
      max_in_flight = parseInt(maxInFlightStr, 10);
      if (Number.isNaN(max_in_flight) || max_in_flight < 1 || max_in_flight > 500) {
        setFeedback({ type: 'error', message: 'Max In-Flight must be between 1 and 500.' });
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
      max_in_flight,
      batch_size,
      batch_window_ms,
      transform_script: transformScript.trim() ? transformScript : null,
    };

    try {
      setIsSubmitting(true);
      setFeedback(null);

      if (editingEndpoint) {
        await api.updateEndpoint(editingEndpoint.id, payload);
        resetForm();
        await fetchEndpoints();
        setFeedback({ type: 'success', message: 'Endpoint updated.' });
      } else {
        await api.createEndpoint(payload);
        resetForm();
        await fetchEndpoints();
        setFeedback({ type: 'success', message: 'Endpoint created.' });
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
    const nextActive = !ep.active;
    try {
      setFeedback(null);
      await api.updateEndpoint(ep.id, { active: nextActive });
      await fetchEndpoints();
      setFeedback({
        type: 'success',
        message: nextActive
          ? `Endpoint enabled (${ep.url}).`
          : `Endpoint disabled (${ep.url}) — deliveries paused until re-enabled.`,
      });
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
        setFeedback({ type: 'success', message: `Test succeeded (HTTP ${res.status_code}).` });
      } else {
        setFeedback({
          type: 'error',
          message: `Test failed: ${res.error || `HTTP ${res.status_code}`}`,
          curl: res.curl,
          response: res.response,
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
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
      {feedback && (
        <div
          className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}
          style={{ flexDirection: 'column', alignItems: 'stretch', gap: '10px' }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px' }}>
            <span>{feedback.message}</span>
            <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
              <XIcon size={14} />
            </button>
          </div>

          {feedback.response && feedback.response.trim().length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <span style={{ fontSize: '11px', opacity: 0.85 }}>Response body</span>
              <pre className="code-block" style={{ fontSize: '11px', maxHeight: '140px', borderColor: 'var(--error-border)' }}>
                {feedback.response}
              </pre>
            </div>
          )}

          {feedback.curl && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '11px', opacity: 0.85 }}>Equivalent curl command</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => handleCopyUrl('test-curl', feedback.curl!)}
                >
                  {copiedId === 'test-curl' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                  {copiedId === 'test-curl' ? 'Copied curl' : 'Copy curl'}
                </button>
              </div>
              <pre className="code-block" style={{ fontSize: '11px', maxHeight: '160px', borderColor: 'var(--error-border)' }}>
                {feedback.curl}
              </pre>
            </div>
          )}
        </div>
      )}

      <div className="split-layout">
        {/* Left: Endpoints Table */}
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Forwarding Endpoints</h2>
              <p className="card-subtitle">Destinations receiving verified webhook deliveries</p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {rateLimiterStatus && (
                <span
                  className={`badge ${
                    rateLimiterStatus.backend === 'redis'
                      ? 'badge-success'
                      : rateLimiterStatus.redis_configured
                        ? 'badge-pending'
                        : 'badge-neutral'
                  }`}
                >
                  <span className="badge-dot" />
                  {rateLimiterStatus.backend === 'redis'
                    ? 'Redis RL'
                    : rateLimiterStatus.redis_configured
                      ? 'Redis offline · Memory'
                      : 'Memory RL'}
                </span>
              )}
              <span className="badge badge-neutral mono">{endpoints.length}</span>
            </div>
          </div>

          {error && (
            <div style={{ padding: '12px 18px', color: '#f87171', fontSize: '12px' }}>{error}</div>
          )}

          <div className="table-wrap">
            <table className="data-table" style={{ minWidth: '640px' }}>
              <thead>
                <tr>
                  <th>Target URL</th>
                  <th>Source</th>
                  <th>Rate Limit</th>
                  <th>Circuit</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {endpoints.length === 0 ? (
                  <tr>
                    <td colSpan={6}>
                      <div className="empty-state">
                        <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>No endpoints yet</span>
                        <span style={{ fontSize: '12px' }}>Add a forwarding URL using the panel on the right.</span>
                      </div>
                    </td>
                  </tr>
                ) : (
                  endpoints.map((ep) => {
                    const isEditing = editingEndpoint?.id === ep.id;
                    return (
                      <tr
                        key={ep.id}
                        className={isEditing ? 'row-editing' : undefined}
                        style={ep.active ? undefined : { opacity: 0.65 }}
                      >
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <span style={{ fontWeight: 500, wordBreak: 'break-all' }}>{ep.url}</span>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => handleCopyUrl(ep.id, ep.url)}
                              title="Copy URL"
                            >
                              {copiedId === ep.id ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                            </button>
                          </div>
                          <div className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                            <span>{ep.timeout_ms}ms timeout · {ep.max_retries} retries</span>
                            <span
                              className="badge badge-neutral mono"
                              style={{ fontSize: '10px', padding: '0px 6px' }}
                              title="Max concurrent in-flight requests to this receiver"
                            >
                              In-flight cap: {ep.max_in_flight ?? (defaultMaxInFlight > 0 ? `${defaultMaxInFlight} def` : '∞')}
                            </span>
                            {ep.transform_script && (
                              <span className="badge badge-retrying" style={{ fontSize: '10px', padding: '0px 6px' }}>
                                Transform
                              </span>
                            )}
                            {ep.batch_size && ep.batch_window_ms && (
                              <span className="badge badge-accent mono" style={{ fontSize: '10px', padding: '0px 6px' }}>
                                Batch {ep.batch_size}/{ep.batch_window_ms >= 1000 ? `${ep.batch_window_ms / 1000}s` : `${ep.batch_window_ms}ms`}
                              </span>
                            )}
                          </div>
                          {ep.event_filter && ep.event_filter.length > 0 && (
                            <div style={{ marginTop: '4px', display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                              {ep.event_filter.map((filter: string, idx: number) => (
                                <span key={idx} className="badge badge-accent mono" style={{ fontSize: '10px', padding: '1px 6px' }}>
                                  {filter}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td>
                          {ep.source_name ? (
                            <span className="badge badge-neutral">{ep.source_name}</span>
                          ) : (
                            <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>Any</span>
                          )}
                        </td>
                        <td>
                          {ep.rate_limit_count && ep.rate_limit_window_sec ? (
                            <span className="badge badge-accent mono">
                              {ep.rate_limit_count}/{ep.rate_limit_window_sec}s
                            </span>
                          ) : (
                            <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>Unlimited</span>
                          )}
                        </td>
                        <td>
                          <span
                            className={`badge ${
                              ep.circuit_state === 'closed'
                                ? 'badge-success'
                                : ep.circuit_state === 'open'
                                  ? 'badge-failed'
                                  : 'badge-pending'
                            }`}
                            style={{ textTransform: 'capitalize' }}
                          >
                            <span className="badge-dot" />
                            {ep.circuit_state}
                          </span>
                        </td>
                        <td>
                          <button
                            type="button"
                            onClick={() => handleToggleActive(ep)}
                            className={`toggle-pill ${ep.active ? 'toggle-pill-active' : ''}`}
                            title={ep.active ? 'Click to disable endpoint' : 'Click to enable endpoint'}
                            aria-label={ep.active ? `Disable endpoint ${ep.url}` : `Enable endpoint ${ep.url}`}
                          >
                            <span className="badge-dot" style={{ background: ep.active ? 'var(--success-color)' : '#71717a' }} />
                            {ep.active ? 'Enabled' : 'Disabled'}
                          </button>
                        </td>
                        <td>
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '4px' }}>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => startEdit(ep)}
                              title="Edit endpoint"
                            >
                              <EditIcon size={12} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => handleTestEndpoint(ep.id)}
                              disabled={testingEndpointId === ep.id}
                              title="Send test webhook"
                            >
                              <SendIcon size={12} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              style={{ color: '#f87171' }}
                              onClick={() => handleDelete(ep.id)}
                              title="Delete endpoint"
                            >
                              <TrashIcon size={12} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Right: Sticky Create / Edit Form */}
        <div className="card sticky-panel">
          <div className="card-header">
            <div>
              <h3 className="card-title">{editingEndpoint ? 'Edit Endpoint' : 'New Endpoint'}</h3>
              <p className="card-subtitle">
                {editingEndpoint ? editingEndpoint.url : 'Route webhooks to an HTTP target'}
              </p>
            </div>
            {editingEndpoint && (
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => resetForm()}>
                <XIcon size={12} /> Cancel
              </button>
            )}
          </div>

          <form onSubmit={handleSubmit} className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div className="field">
              <label className="field-label">Target URL</label>
              <input
                type="url"
                className="input"
                placeholder="https://my-app.com/api/webhooks"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label className="field-label">Bound Source</label>
              <select className="input" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
                <option value="">Universal (any source)</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.provider})
                  </option>
                ))}
              </select>
              {sources.length === 0 && onNavigateToSources && (
                <span className="field-hint">
                  No sources yet.{' '}
                  <button
                    type="button"
                    onClick={onNavigateToSources}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: '#60a5fa',
                      cursor: 'pointer',
                      fontSize: '11px',
                      textDecoration: 'underline',
                    }}
                  >
                    Create one in Sources
                  </button>
                </span>
              )}
            </div>

            <div className="field">
              <label className="field-label">Event Filters (comma separated)</label>
              <input
                type="text"
                className="input mono"
                style={{ fontSize: '12px' }}
                placeholder="payment.*, invoice.created"
                value={eventFilterStr}
                onChange={(e) => setEventFilterStr(e.target.value)}
              />
            </div>

            <div className="field">
              <label className="field-label">Custom Headers (JSON)</label>
              <textarea
                className="input mono"
                placeholder='{ "x-custom-key": "value" }'
                value={headersStr}
                onChange={(e) => setHeadersStr(e.target.value)}
                rows={2}
                style={{ fontSize: '12px', resize: 'vertical' }}
              />
            </div>

            <div className="form-grid-2">
              <div className="field">
                <label className="field-label">Timeout (ms)</label>
                <input
                  type="number"
                  className="input mono"
                  value={timeoutMs}
                  onChange={(e) => setTimeoutMs(parseInt(e.target.value, 10) || defaultTimeout)}
                  min={1000}
                  max={120000}
                />
              </div>
              <div className="field">
                <label className="field-label">Max Retries</label>
                <input
                  type="number"
                  className="input mono"
                  value={maxRetries}
                  onChange={(e) => {
                    const v = parseInt(e.target.value, 10);
                    setMaxRetries(Number.isNaN(v) ? defaultMaxRetries : v);
                  }}
                  min={0}
                  max={50}
                />
              </div>
            </div>

            <div className="form-grid-2">
              <div className="field">
                <label className="field-label">Rate Limit Count</label>
                <input
                  type="number"
                  className="input mono"
                  placeholder="e.g. 5"
                  value={rateLimitCountStr}
                  onChange={(e) => setRateLimitCountStr(e.target.value)}
                  min={1}
                  max={100000}
                />
              </div>
              <div className="field">
                <label className="field-label">Window (sec)</label>
                <input
                  type="number"
                  className="input mono"
                  placeholder="e.g. 60"
                  value={rateLimitWindowStr}
                  onChange={(e) => setRateLimitWindowStr(e.target.value)}
                  min={1}
                  max={86400}
                />
              </div>
            </div>
            <span className="field-hint" style={{ marginTop: '-6px' }}>
              Leave both blank for unlimited. Deferred deliveries don't consume retries.
            </span>

            <div className="field">
              <label className="field-label">Max In-Flight Requests (Per Receiver)</label>
              <input
                type="number"
                className="input mono"
                placeholder={defaultMaxInFlight > 0 ? `Default (${defaultMaxInFlight})` : 'Unlimited'}
                value={maxInFlightStr}
                onChange={(e) => setMaxInFlightStr(e.target.value)}
                min={1}
                max={500}
              />
              <span className="field-hint">
                Caps concurrent requests to this receiver so a slow endpoint cannot choke other receivers. Leave blank to inherit the global default.
              </span>
            </div>

            <div className="form-grid-2">
              <div className="field">
                <label className="field-label">Batch Size</label>
                <input
                  type="number"
                  className="input mono"
                  placeholder="e.g. 10"
                  value={batchSizeStr}
                  onChange={(e) => setBatchSizeStr(e.target.value)}
                  min={2}
                  max={500}
                />
              </div>
              <div className="field">
                <label className="field-label">Batch Window (ms)</label>
                <input
                  type="number"
                  className="input mono"
                  placeholder="e.g. 5000"
                  value={batchWindowMsStr}
                  onChange={(e) => setBatchWindowMsStr(e.target.value)}
                  min={100}
                  max={300000}
                />
              </div>
            </div>
            <span className="field-hint" style={{ marginTop: '-6px' }}>
              Leave blank to send one event per HTTP POST. Batches send <code className="mono">x-hookdash-batch: true</code>.
            </span>

            <div className="field" style={{ borderTop: '1px solid var(--border-color)', paddingTop: '12px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <label className="field-label">Payload Transform & Filter (JS, optional)</label>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => {
                      setTransformScript(
                        "if (!matchField('data.amount', 'gte', 1000)) {\n  return { drop: true, reason: 'amount below 1000' };\n}\nreturn {\n  ...payload,\n  forwarded_by: 'hookdash',\n};",
                      );
                      setPreviewResult(null);
                    }}
                  >
                    Filter example
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    onClick={handlePreviewTransform}
                    disabled={previewing || !transformScript.trim()}
                  >
                    {previewing ? 'Running...' : 'Preview'}
                  </button>
                </div>
              </div>
              <textarea
                className="input mono"
                placeholder={"if (matchField('data.currency', 'neq', 'usd')) {\n  return { drop: true, reason: 'non-USD event' };\n}\nreturn {\n  ...payload,\n  forwarded_by: 'hookdash',\n};"}
                value={transformScript}
                onChange={(e) => {
                  setTransformScript(e.target.value);
                  setPreviewResult(null);
                }}
                rows={4}
                style={{ fontSize: '11.5px', resize: 'vertical' }}
              />
              <span className="field-hint">
                Available: <code className="mono">payload</code>, <code className="mono">headers</code>, <code className="mono">event_type</code>, <code className="mono">source_name</code>, <code className="mono">getField(path, fallback)</code>, <code className="mono">matchField(path, op, val)</code>. Return <code className="mono">{'{ drop: true, reason }'}</code> to skip forwarding.
              </span>
              {transformScript.trim() && (
                <textarea
                  className="input mono"
                  value={samplePayloadStr}
                  onChange={(e) => setSamplePayloadStr(e.target.value)}
                  rows={3}
                  style={{ fontSize: '11px', resize: 'vertical', marginTop: '4px' }}
                  aria-label="Sample payload for transform preview"
                />
              )}
              {previewResult && (
                <pre
                  className="code-block"
                  style={{
                    fontSize: '11px',
                    maxHeight: '160px',
                    marginTop: '4px',
                    borderColor: previewResult.ok ? 'var(--success-border)' : 'var(--error-border)',
                    color: previewResult.ok ? '#a7f3d0' : '#fca5a5',
                  }}
                >
                  {previewResult.output}
                </pre>
              )}
            </div>

            <div style={{ display: 'flex', gap: '8px', paddingTop: '4px' }}>
              <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={isSubmitting}>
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
    </div>
  );
}
