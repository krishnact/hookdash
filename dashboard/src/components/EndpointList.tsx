import React, { useState, useEffect, useRef } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { downloadJsonFile, todayDateTag } from '../utils/download.ts';
import { SideDrawer } from './SideDrawer.tsx';
import { CodeEditor } from './CodeEditor.tsx';
import { TransformEditor } from './TransformEditor.tsx';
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

interface EndpointListProps {
  sources: any[];
  onNavigateToSources?: () => void;
  isAdmin?: boolean;
}

interface RateLimiterStatus {
  backend: 'redis' | 'memory';
  redis_configured: boolean;
  redis_connected: boolean;
  key_prefix: string;
}

export function EndpointList({ sources, onNavigateToSources, isAdmin = true }: EndpointListProps) {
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

  // Form State (shared between Create and Edit inside SideDrawer)
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingEndpoint, setEditingEndpoint] = useState<any | null>(null);
  const [url, setUrl] = useState('');
  const [httpMethod, setHttpMethod] = useState<'POST' | 'GET'>('POST');
  const [sourceId, setSourceId] = useState('');
  const [eventFilterStr, setEventFilterStr] = useState('');
  const [headersStr, setHeadersStr] = useState('');
  const [timeoutMs, setTimeoutMs] = useState(30000);
  const [connectTimeoutMs, setConnectTimeoutMs] = useState(10000);
  const [allowInsecureTls, setAllowInsecureTls] = useState(false);
  const [maxRetries, setMaxRetries] = useState(8);
  const [rateLimitCountStr, setRateLimitCountStr] = useState('');
  const [rateLimitWindowStr, setRateLimitWindowStr] = useState('');
  const [maxInFlightStr, setMaxInFlightStr] = useState('');
  const [initialDelaySecStr, setInitialDelaySecStr] = useState('');
  const [drainPolicy, setDrainPolicy] = useState<'fifo' | 'lifo' | 'random'>('fifo');
  const [batchSizeStr, setBatchSizeStr] = useState('');
  const [batchWindowMsStr, setBatchWindowMsStr] = useState('');
  const [transformScript, setTransformScript] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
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

  const fetchEndpoints = async (applyDefaultsToForm = false) => {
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

    // Load secondary metadata in the background so Endpoints renders immediately
    void api.getRetrySettings()
      .then((retryState) => {
        if (retryState?.settings) {
          setDefaultTimeout(retryState.settings.default_timeout);
          setDefaultMaxRetries(retryState.settings.default_max_retries);
          setDefaultMaxInFlight(retryState.settings.default_max_in_flight ?? 5);
          if (applyDefaultsToForm) {
            setTimeoutMs(retryState.settings.default_timeout);
            setConnectTimeoutMs(Math.min(10000, retryState.settings.default_timeout));
            setMaxRetries(retryState.settings.default_max_retries);
          }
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
    fetchEndpoints(true);
  }, []);

  const resetForm = (nextTimeout = defaultTimeout, nextMaxRetries = defaultMaxRetries) => {
    setEditingEndpoint(null);
    setUrl('');
    setHttpMethod('POST');
    setSourceId('');
    setEventFilterStr('');
    setHeadersStr('');
    setTimeoutMs(nextTimeout);
    setConnectTimeoutMs(Math.min(10000, nextTimeout));
    setAllowInsecureTls(false);
    setMaxRetries(nextMaxRetries);
    setRateLimitCountStr('');
    setRateLimitWindowStr('');
    setMaxInFlightStr('');
    setInitialDelaySecStr('');
    setDrainPolicy('fifo');
    setBatchSizeStr('');
    setBatchWindowMsStr('');
    setTransformScript('');
    setDrawerOpen(false);
  };

  const openNew = () => {
    resetForm();
    setDrawerOpen(true);
    setFeedback(null);
  };

  const startEdit = (ep: any) => {
    setEditingEndpoint(ep);
    setUrl(ep.url || '');
    setHttpMethod(String(ep.http_method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST');
    setSourceId(ep.source_id || '');
    setEventFilterStr(Array.isArray(ep.event_filter) ? ep.event_filter.join(', ') : '');
    setHeadersStr(ep.headers ? JSON.stringify(ep.headers, null, 2) : '');
    setTimeoutMs(ep.timeout_ms ?? defaultTimeout);
    setConnectTimeoutMs(ep.connect_timeout_ms ?? Math.min(10000, ep.timeout_ms ?? defaultTimeout));
    setAllowInsecureTls(ep.allow_insecure_tls === true || Number(ep.allow_insecure_tls) === 1);
    setMaxRetries(ep.max_retries ?? defaultMaxRetries);
    setRateLimitCountStr(ep.rate_limit_count ? String(ep.rate_limit_count) : '');
    setRateLimitWindowStr(ep.rate_limit_window_sec ? String(ep.rate_limit_window_sec) : '');
    setMaxInFlightStr(ep.max_in_flight ? String(ep.max_in_flight) : '');
    setInitialDelaySecStr(ep.initial_delay_ms > 0 ? String(Math.round(ep.initial_delay_ms / 1000 * 1000) / 1000) : '');
    setDrainPolicy(ep.drain_policy === 'lifo' || ep.drain_policy === 'random' ? ep.drain_policy : 'fifo');
    setBatchSizeStr(ep.batch_size ? String(ep.batch_size) : '');
    setBatchWindowMsStr(ep.batch_window_ms ? String(ep.batch_window_ms) : '');
    setTransformScript(ep.transform_script || '');
    setDrawerOpen(true);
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

    let initial_delay_ms = 0;
    if (initialDelaySecStr.trim() !== '') {
      const sec = Number(initialDelaySecStr);
      if (!Number.isFinite(sec) || sec < 0 || sec > 86400) {
        setFeedback({ type: 'error', message: 'Initial Delay must be between 0 and 86400 seconds (24h).' });
        return;
      }
      initial_delay_ms = Math.round(sec * 1000);
    }

    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) {
      setFeedback({ type: 'error', message: 'Total timeout must be between 1000 and 120000 ms.' });
      return;
    }
    if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs < 100 || connectTimeoutMs > 120000) {
      setFeedback({ type: 'error', message: 'Connect timeout must be between 100 and 120000 ms.' });
      return;
    }
    if (connectTimeoutMs > timeoutMs) {
      setFeedback({ type: 'error', message: 'Connect timeout must be less than or equal to the total timeout.' });
      return;
    }

    const payload = {
      url,
      http_method: httpMethod,
      source_id: sourceId || null,
      event_filter,
      headers,
      timeout_ms: timeoutMs,
      connect_timeout_ms: connectTimeoutMs,
      allow_insecure_tls: allowInsecureTls,
      max_retries: maxRetries,
      rate_limit_count,
      rate_limit_window_sec,
      max_in_flight,
      initial_delay_ms,
      drain_policy: drainPolicy,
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
          ? `Endpoint enabled (${ep.url}).`
          : `Endpoint disabled (${ep.url}) — deliveries paused until re-enabled.`,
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
      setFeedback({ type: 'success', message: `Locked endpoint "${ep.url}". Nobody can modify or delete it until unlocked.` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to lock endpoint.' });
    }
  };

  const handleTempUnlockEndpoint = async (ep: any) => {
    const raw = window.prompt(`Temporarily unlock "${ep.url}" for how many hours? (0.25 – 168)`, '4');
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
      setFeedback({ type: 'success', message: `Temporarily unlocked "${ep.url}" until ${untilStr}.` });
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
            <button type="button" className="btn btn-primary btn-xs" onClick={openNew}>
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
                            {ep.is_locked && (
                              <span
                                className="badge badge-pending"
                                style={{ fontSize: '10px', padding: '0px 6px', gap: '3px' }}
                                title={ep.locked_by ? `Locked by ${ep.locked_by}` : 'Locked — nobody can edit or delete'}
                              >
                                <LockIcon size={9} /> Locked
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
                            aria-label={ep.active ? `Disable endpoint ${ep.url}` : `Enable endpoint ${ep.url}`}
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
                              onClick={() => startEdit(ep)}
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
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* On-Demand Create / Edit Drawer */}
        <SideDrawer
          open={drawerOpen}
          onClose={() => resetForm()}
          title={editingEndpoint ? 'Edit Endpoint' : 'New Endpoint'}
          subtitle={editingEndpoint ? editingEndpoint.url : 'Route webhooks to an HTTP target'}
          width="700px"
        >
          <form onSubmit={handleSubmit} className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px', padding: '20px 22px' }}>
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
              <label className="field-label">HTTP Method</label>
              <select
                className="input"
                value={httpMethod}
                onChange={(e) => setHttpMethod(e.target.value === 'GET' ? 'GET' : 'POST')}
              >
                <option value="POST">POST (JSON request body)</option>
                <option value="GET">GET (flatten payload into query params)</option>
              </select>
              {httpMethod === 'GET' && (
                <span className="field-hint">
                  Flattens JSON payload via dot-notation (e.g. <code className="mono">user.id=42&amp;tags.0=a</code>) and appends to URL. Transform scripts run before flattening. Max 500 params / 8 KB URL.
                </span>
              )}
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
              <CodeEditor
                value={headersStr}
                onChange={setHeadersStr}
                language="json"
                minHeight="68px"
                height="84px"
                placeholder='{ "x-source": "{{source.name}}", "x-tenant": "{{payload.tenant_id || \"default\"}}" }'
                ariaLabel="Custom endpoint headers JSON editor"
              />
              <span className="field-hint">
                Supports <code className="mono">{'{{source.name}}'}</code>, <code className="mono">{'{{endpoint.id}}'}</code>,{' '}
                <code className="mono">{'{{workspace.slug}}'}</code>, <code className="mono">{'{{event.id}}'}</code>,{' '}
                <code className="mono">{'{{request.headers.x-...}}'}</code>, <code className="mono">{'{{payload.field}}'}</code>,{' '}
                and <code className="mono">{'{{path || "fallback"}}'}</code>.
              </span>
            </div>

            <div className="form-grid-2">
              <div className="field">
                <label className="field-label">Total timeout (ms)</label>
                <input
                  type="number"
                  className="input mono"
                  value={timeoutMs}
                  onChange={(e) => setTimeoutMs(parseInt(e.target.value, 10) || defaultTimeout)}
                  min={1000}
                  max={120000}
                />
                <span className="field-hint">Aborts the HTTP request if it has not finished within this time.</span>
              </div>
              <div className="field">
                <label className="field-label">Connect timeout (ms)</label>
                <input
                  type="number"
                  className="input mono"
                  value={connectTimeoutMs}
                  onChange={(e) => setConnectTimeoutMs(parseInt(e.target.value, 10) || Math.min(10000, timeoutMs))}
                  min={100}
                  max={timeoutMs}
                />
                <span className="field-hint">Time allowed to establish the TCP/TLS connection. Must be less than or equal to the total timeout.</span>
              </div>
            </div>

            <div className="field">
              <label className="field-label" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <input
                  type="checkbox"
                  checked={allowInsecureTls}
                  onChange={(e) => setAllowInsecureTls(e.target.checked)}
                />
                Accept self-signed certificates
              </label>
              <span className="field-hint">Disables TLS verification for this endpoint only. Use this for a receiver with a private or self-signed certificate.</span>
            </div>

            <div className="form-grid-2">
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

            <div className="form-grid-2">
              <div className="field">
                <label className="field-label">Max In-Flight (Per Receiver)</label>
                <input
                  type="number"
                  className="input mono"
                  placeholder={defaultMaxInFlight > 0 ? `Default (${defaultMaxInFlight})` : 'Unlimited'}
                  value={maxInFlightStr}
                  onChange={(e) => setMaxInFlightStr(e.target.value)}
                  min={1}
                  max={500}
                />
              </div>
              <div className="field">
                <label className="field-label">Queue Drain Policy</label>
                <select
                  className="input mono"
                  value={drainPolicy}
                  onChange={(e) => setDrainPolicy(e.target.value as 'fifo' | 'lifo' | 'random')}
                >
                  <option value="fifo">FIFO (oldest first)</option>
                  <option value="lifo">LIFO (newest first)</option>
                  <option value="random">RANDOM</option>
                </select>
              </div>
            </div>
            <span className="field-hint" style={{ marginTop: '-6px' }}>
              Caps concurrent requests to this receiver and controls delivery ordering when queued. Default: <code className="mono">FIFO</code>.
            </span>

            <div className="field">
              <label className="field-label">Initial Delivery Delay (sec)</label>
              <input
                type="number"
                className="input mono"
                placeholder="0 (immediate)"
                value={initialDelaySecStr}
                onChange={(e) => setInitialDelaySecStr(e.target.value)}
                min={0}
                max={86400}
                step="any"
              />
              <span className="field-hint">
                Wait after webhook receipt time before the first delivery (0–86400 seconds). Retry backoff is separate. Replay, bulk retry, and Release Deferred send immediately. Saving a new value applies only to events ingested after the change.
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
              Leave blank to send one event per HTTP POST. Batches send <code className="mono">x-hookrelay-batch: true</code>.
            </span>

            <TransformEditor
              value={transformScript}
              onChange={setTransformScript}
              sourceName={sources.find((s) => s.id === sourceId)?.name}
            />

            <div style={{ display: 'flex', gap: '8px', paddingTop: '8px' }}>
              <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={isSubmitting}>
                {isSubmitting
                  ? editingEndpoint
                    ? 'Saving...'
                    : 'Creating...'
                  : editingEndpoint
                    ? 'Save Changes'
                    : 'Add Endpoint'}
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => resetForm()} disabled={isSubmitting}>
                Cancel
              </button>
            </div>
          </form>
        </SideDrawer>
    </div>
  );
}
