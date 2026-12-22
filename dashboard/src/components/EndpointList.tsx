import React, { useState, useEffect, useRef } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { downloadJsonFile, todayDateTag } from '../utils/download.ts';
import {
  CheckIcon,
  CopyIcon,
  EditIcon,
  LockIcon,
  SendIcon,
  TrashIcon,
  UnlockIcon,
  XIcon,
} from './Icons.tsx';
import { endpointLabel } from '../utils/artifact-label.ts';

interface EndpointListProps {
  onCreate: () => void;
  onEdit: (id: string) => void;
  isAdmin?: boolean;
}

interface RateLimiterStatus {
  backend: 'redis' | 'memory';
  redis_configured: boolean;
  redis_connected: boolean;
  key_prefix: string;
}

export function EndpointList({ onCreate, onEdit, isAdmin = true }: EndpointListProps) {
  const [endpoints, setEndpoints] = useState<any[]>([]);
  const [rateLimiterStatus, setRateLimiterStatus] = useState<RateLimiterStatus | null>(null);
  const [defaultMaxInFlight, setDefaultMaxInFlight] = useState(5);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
    curl?: string;
    response?: string;
  } | null>(null);

  const [testingEndpointId, setTestingEndpointId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const handleExportEndpoints = async () => {
    try {
      setFeedback(null);
      const data = await api.exportEndpoints();
      const filename = `hookrelay-endpoints-${todayDateTag()}.json`;
      downloadJsonFile(data, filename);
      setFeedback({ type: 'success', message: `Exported ${data.endpoints?.length ?? 0} endpoint(s) to ${filename}.` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Export failed: ${err.message}` });
    }
  };

  const handleImportEndpointsFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      setFeedback(null);
      const parsed = JSON.parse(await file.text());
      const res = await api.importEndpoints(parsed);
      await fetchEndpoints();
      const errNote = res.errors?.length ? ` (${res.errors.length} error(s): ${res.errors.slice(0, 2).join('; ')})` : '';
      setFeedback({
        type: res.skipped > 0 && res.created === 0 && res.updated === 0 ? 'error' : 'success',
        message: `Imported endpoints: ${res.created} created, ${res.updated} updated, ${res.skipped} skipped${errNote}.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Import failed: ${err.message}` });
    }
  };

  const handleCopyUrl = async (id: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } else {
      setFeedback({ type: 'error', message: 'Could not copy URL to clipboard. Please select and copy manually.' });
    }
  };

  const fetchEndpoints = async () => {
    try {
      setLoading(true);
      const data = await api.getEndpoints();
      setEndpoints(data);
      setError(null);
    } catch (err: any) {
      setError(err.message || 'Failed to load endpoints');
    } finally {
      setLoading(false);
    }

    void api.getRetrySettings()
      .then((retryState) => {
        if (retryState?.settings) {
          setDefaultMaxInFlight(retryState.settings.default_max_in_flight ?? 5);
        }
      })
      .catch(() => null);

    void api.getHealth()
      .then((healthState) => {
        if (healthState?.rate_limiter) {
          setRateLimiterStatus(healthState.rate_limiter);
        }
      })
      .catch(() => null);
  };

  useEffect(() => {
    fetchEndpoints();
  }, []);

  const handleDelete = async (id: string) => {
    if (!window.confirm('Are you sure you want to delete this endpoint?')) return;
    try {
      setFeedback(null);
      await api.deleteEndpoint(id);
      await fetchEndpoints();
      setFeedback({ type: 'success', message: 'Endpoint deleted.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Delete failed: ${err.message}` });
    }
  };

  const handleToggleActive = async (ep: any) => {
    if (ep.is_locked) {
      setFeedback({
        type: 'error',
        message: 'This endpoint is locked. An admin must temporarily unlock it first.',
      });
      return;
    }
    const nextActive = !ep.active;
    try {
      setFeedback(null);
      await api.updateEndpoint(ep.id, { active: nextActive });
      await fetchEndpoints();
      setFeedback({
        type: 'success',
        message: nextActive
          ? `Endpoint enabled (${endpointLabel(ep)}).`
          : `Endpoint disabled (${endpointLabel(ep)}) — deliveries paused until re-enabled.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Failed to toggle status: ${err.message}` });
    }
  };

  const handleLockEndpoint = async (ep: any) => {
    try {
      setFeedback(null);
      await api.lockEndpoint(ep.id);
      await fetchEndpoints();
      setFeedback({ type: 'success', message: `Locked endpoint "${endpointLabel(ep)}". Nobody can modify or delete it until unlocked.` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to lock endpoint.' });
    }
  };

  const handleTempUnlockEndpoint = async (ep: any) => {
    const raw = window.prompt(`Temporarily unlock "${endpointLabel(ep)}" for how many hours? (0.25 – 168)`, '4');
    if (raw === null) return;
    const hours = Number(raw);
    if (!Number.isFinite(hours) || hours < 0.25 || hours > 168) {
      setFeedback({ type: 'error', message: 'Enter a number of hours between 0.25 and 168.' });
      return;
    }
    try {
      setFeedback(null);
      const updated = await api.unlockEndpoint(ep.id, { duration_hours: hours });
      await fetchEndpoints();
      const untilStr = updated.unlocked_until ? new Date(updated.unlocked_until).toLocaleString() : `${hours}h`;
      setFeedback({ type: 'success', message: `Temporarily unlocked "${endpointLabel(ep)}" until ${untilStr}.` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to unlock endpoint.' });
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

      {/* Full-width Endpoints Table */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Forwarding Endpoints</h2>
            <p className="card-subtitle">Destinations receiving verified webhook deliveries</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <input
              ref={importInputRef}
              type="file"
              accept="application/json,.json"
              style={{ display: 'none' }}
              onChange={handleImportEndpointsFile}
            />
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={handleExportEndpoints}
            >
              Export
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => importInputRef.current?.click()}
            >
              Import
            </button>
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
            <button type="button" className="btn btn-primary btn-xs" onClick={onCreate}>
              + New Endpoint
            </button>
          </div>
        </div>

          {error && (
            <div style={{ padding: '12px 18px', color: '#f87171', fontSize: '12px' }}>{error}</div>
          )}

          <div className="table-wrap">
            <table className="data-table" style={{ minWidth: '640px' }}>
              <thead>
                <tr>
                  <th>Endpoint</th>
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
                        <span style={{ fontSize: '12px' }}>Add a forwarding URL with New Endpoint.</span>
                      </div>
                    </td>
                  </tr>
                ) : (
                  endpoints.map((ep) => (
                      <tr
                        key={ep.id}
                        style={ep.active ? undefined : { opacity: 0.65 }}
                      >
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                            <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{endpointLabel(ep)}</span>
                            {ep.is_locked && (
                              <span
                                className="badge badge-pending"
                                style={{ fontSize: '10px', padding: '0 6px', gap: '3px' }}
                                title={ep.locked_by ? `Locked by ${ep.locked_by}` : 'Locked — nobody can edit or delete'}
                              >
                                <LockIcon size={9} /> Locked
                              </span>
                            )}
                          </div>
                          {ep.notes && (
                            <div
                              style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '3px', maxWidth: '460px' }}
                              title={ep.notes}
                            >
                              {ep.notes.length > 140 ? `${ep.notes.slice(0, 140)}…` : ep.notes}
                            </div>
                          )}
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '3px' }}>
                            <span className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', wordBreak: 'break-all' }}>{ep.url}</span>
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
                            <span
                              className={`badge mono ${String(ep.http_method || 'POST').toUpperCase() === 'GET' ? 'badge-accent' : 'badge-neutral'}`}
                              style={{ fontSize: '10px', padding: '0px 6px' }}
                              title="Outbound HTTP method"
                            >
                              {String(ep.http_method || 'POST').toUpperCase()}
                            </span>
                            <span>{ep.timeout_ms}ms total · {ep.connect_timeout_ms ?? Math.min(10000, ep.timeout_ms)}ms connect · {ep.max_retries} retries</span>
                            {(ep.allow_insecure_tls === true || Number(ep.allow_insecure_tls) === 1) && (
                              <span
                                className="badge badge-failed mono"
                                style={{ fontSize: '10px', padding: '0px 6px' }}
                                title="TLS certificate verification is disabled for this endpoint"
                              >
                                Insecure TLS
                              </span>
                            )}
                            <span
                              className="badge badge-neutral mono"
                              style={{ fontSize: '10px', padding: '0px 6px', textTransform: 'uppercase' }}
                              title="Queue drain policy"
                            >
                              {ep.drain_policy ?? 'fifo'}
                            </span>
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
                            {Number(ep.initial_delay_ms) > 0 && (
                              <span
                                className="badge badge-pending mono"
                                style={{ fontSize: '10px', padding: '0px 6px' }}
                                title="Initial delivery delay derived from webhook receipt time"
                              >
                                Delay {ep.initial_delay_ms >= 1000 ? `${ep.initial_delay_ms / 1000}s` : `${ep.initial_delay_ms}ms`}
                              </span>
                            )}
                            {ep.temporarily_unlocked && ep.unlocked_until && (
                              <span
                                className="badge badge-accent"
                                style={{ fontSize: '10px', padding: '0px 6px', gap: '3px' }}
                                title={`Auto-relocks at ${new Date(ep.unlocked_until).toLocaleString()}`}
                              >
                                <UnlockIcon size={9} /> Unlocked until {new Date(ep.unlocked_until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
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
                            disabled={Boolean(ep.is_locked)}
                            className={`toggle-pill ${ep.active ? 'toggle-pill-active' : ''}`}
                            title={
                              ep.is_locked
                                ? 'Locked — an admin must temporarily unlock this endpoint first'
                                : ep.active
                                  ? 'Click to disable endpoint'
                                  : 'Click to enable endpoint'
                            }
                            aria-label={ep.active ? `Disable endpoint ${endpointLabel(ep)}` : `Enable endpoint ${endpointLabel(ep)}`}
                          >
                            <span className="badge-dot" style={{ background: ep.active ? 'var(--success-color)' : '#71717a' }} />
                            {ep.active ? 'Enabled' : 'Disabled'}
                          </button>
                        </td>
                        <td>
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '4px' }}>
                            {isAdmin && (
                              ep.is_locked ? (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  onClick={() => handleTempUnlockEndpoint(ep)}
                                  title="Temporarily unlock (default 4h)"
                                >
                                  <UnlockIcon size={11} /> Unlock
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-xs"
                                  onClick={() => handleLockEndpoint(ep)}
                                  title="Lock endpoint to prevent accidental changes"
                                >
                                  <LockIcon size={12} />
                                </button>
                              )
                            )}
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => onEdit(ep.id)}
                              disabled={Boolean(ep.is_locked)}
                              title={ep.is_locked ? 'Locked — unlock first to edit' : 'Edit endpoint'}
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
                              disabled={Boolean(ep.is_locked)}
                              title={ep.is_locked ? 'Locked — unlock first to delete' : 'Delete endpoint'}
                            >
                              <TrashIcon size={12} />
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
    </div>
  );
}
