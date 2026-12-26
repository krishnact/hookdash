import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import { CodeEditor } from './CodeEditor.tsx';
import { TransformEditor } from './TransformEditor.tsx';
import { TransformFailurePolicyFields, type TransformFailurePolicy } from './TransformFailurePolicyFields.tsx';
import { ArrowLeftIcon, XIcon } from './Icons.tsx';

interface EndpointFormProps {
  endpointId: string | null;
  onBack: () => void;
}

type EndpointFormTab = 'destination' | 'delivery' | 'headers' | 'transform';

const ENDPOINT_FORM_TABS: { id: EndpointFormTab; label: string }[] = [
  { id: 'destination', label: 'Destination' },
  { id: 'delivery', label: 'Delivery' },
  { id: 'headers', label: 'Headers' },
  { id: 'transform', label: 'Transform' },
];

export function EndpointForm({ endpointId, onBack }: EndpointFormProps) {
  const isEdit = Boolean(endpointId);
  const [loading, setLoading] = useState(isEdit);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [domainProfilesError, setDomainProfilesError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [defaultTimeout, setDefaultTimeout] = useState(30000);
  const [defaultMaxRetries, setDefaultMaxRetries] = useState(8);
  const [defaultMaxInFlight, setDefaultMaxInFlight] = useState(5);
  const [activeTab, setActiveTab] = useState<EndpointFormTab>('destination');

  const [url, setUrl] = useState('');
  const [dynamic, setDynamic] = useState(false);
  const [domainId, setDomainId] = useState('');
  const [domainProfiles, setDomainProfiles] = useState<Array<{ display_name: string | null; domain_id: string }>>([]);
  const [eventType, setEventType] = useState('');
  const [name, setName] = useState('');
  const [notes, setNotes] = useState('');
  const [httpMethod, setHttpMethod] = useState<'POST' | 'GET'>('POST');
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
  const [kafkaReplyTopic, setKafkaReplyTopic] = useState('');
  const [transformScript, setTransformScript] = useState('');
  const [transformFailurePolicy, setTransformFailurePolicy] = useState<TransformFailurePolicy>('park');
  const [reprocessing, setReprocessing] = useState(false);
  const [active, setActive] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      let timeout = 30000;
      let retries = 8;
      try {
        const retryState = await api.getRetrySettings();
        if (retryState?.settings) {
          timeout = retryState.settings.default_timeout;
          retries = retryState.settings.default_max_retries;
          if (!cancelled) {
            setDefaultTimeout(timeout);
            setDefaultMaxRetries(retries);
            setDefaultMaxInFlight(retryState.settings.default_max_in_flight ?? 5);
          }
        }
      } catch {
        // Keep built-in defaults when settings are unavailable.
      }
      try {
        const profileResponse = await api.getDomainProfiles();
        if (!cancelled) {
          setDomainProfiles(Array.isArray(profileResponse?.profiles) ? profileResponse.profiles : []);
        }
      } catch (err: any) {
        if (!cancelled) setDomainProfilesError(err.message || 'Failed to load domain profiles.');
      }

      if (!endpointId) {
        if (!cancelled) {
          setTimeoutMs(timeout);
          setConnectTimeoutMs(Math.min(10000, timeout));
          setMaxRetries(retries);
          setLoading(false);
        }
        return;
      }

      try {
        const endpoints = await api.getEndpoints();
        const ep = (Array.isArray(endpoints) ? endpoints : []).find((row: any) => row.id === endpointId);
        if (cancelled) return;
        if (!ep) {
          setLoadError('Endpoint not found.');
          setLoading(false);
          return;
        }
        setLocked(Boolean(ep.is_locked));
        setUrl(ep.url || '');
        setDynamic(ep.dynamic === true);
        setDomainId(ep.domain_id || '');
        setEventType(ep.event_type || '');
        setName(ep.name || '');
        setNotes(ep.notes || '');
        setHttpMethod(ep.http_method === 'GET' ? 'GET' : 'POST');
        setEventFilterStr(Array.isArray(ep.event_filter) ? ep.event_filter.join(', ') : '');
        setHeadersStr(ep.headers ? JSON.stringify(ep.headers, null, 2) : '');
        setTimeoutMs(ep.timeout_ms);
        setConnectTimeoutMs(ep.connect_timeout_ms);
        setAllowInsecureTls(ep.allow_insecure_tls === true);
        setMaxRetries(ep.max_retries);
        setRateLimitCountStr(ep.rate_limit_count ? String(ep.rate_limit_count) : '');
        setRateLimitWindowStr(ep.rate_limit_window_sec ? String(ep.rate_limit_window_sec) : '');
        setMaxInFlightStr(ep.max_in_flight ? String(ep.max_in_flight) : '');
        setInitialDelaySecStr(ep.initial_delay_ms > 0 ? String(Math.round(ep.initial_delay_ms / 1000 * 1000) / 1000) : '');
        setDrainPolicy(ep.drain_policy);
        setBatchSizeStr(ep.batch_size ? String(ep.batch_size) : '');
        setBatchWindowMsStr(ep.batch_window_ms ? String(ep.batch_window_ms) : '');
        setKafkaReplyTopic(ep.kafka_reply_topic || '');
        setTransformScript(ep.transform_script || '');
        setTransformFailurePolicy(ep.transform_failure_policy === 'passthrough' ? 'passthrough' : 'park');
        setActive(ep.active === true || Number(ep.active) === 1);
      } catch (err: any) {
        if (!cancelled) setLoadError(err.message || 'Failed to load endpoint');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [endpointId]);

  const showError = (tab: EndpointFormTab, message: string) => {
    setActiveTab(tab);
    setFeedback({ type: 'error', message });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (locked) return;
    if (!url) {
      showError('destination', 'Target URL is required.');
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
        showError('headers', 'Custom Headers must be valid JSON.');
        return;
      }
    }

    const hasCount = rateLimitCountStr.trim() !== '';
    const hasWindow = rateLimitWindowStr.trim() !== '';
    if (hasCount !== hasWindow) {
      showError('delivery', 'Set both Max Messages and Window (sec), or leave both blank.');
      return;
    }

    let rate_limit_count: number | null = null;
    let rate_limit_window_sec: number | null = null;
    if (hasCount && hasWindow) {
      rate_limit_count = parseInt(rateLimitCountStr, 10);
      rate_limit_window_sec = parseInt(rateLimitWindowStr, 10);
      if (Number.isNaN(rate_limit_count) || rate_limit_count < 1 || rate_limit_count > 100000) {
        showError('delivery', 'Max Messages must be between 1 and 100000.');
        return;
      }
      if (Number.isNaN(rate_limit_window_sec) || rate_limit_window_sec < 1 || rate_limit_window_sec > 86400) {
        showError('delivery', 'Window (sec) must be between 1 and 86400.');
        return;
      }
    }

    const hasBatchSize = batchSizeStr.trim() !== '';
    const hasBatchWindow = batchWindowMsStr.trim() !== '';
    if (hasBatchSize !== hasBatchWindow) {
      showError('delivery', 'Set both Batch Size and Batch Window (ms), or leave both blank.');
      return;
    }

    let batch_size: number | null = null;
    let batch_window_ms: number | null = null;
    if (hasBatchSize && hasBatchWindow) {
      batch_size = parseInt(batchSizeStr, 10);
      batch_window_ms = parseInt(batchWindowMsStr, 10);
      if (Number.isNaN(batch_size) || batch_size < 2 || batch_size > 500) {
        showError('delivery', 'Batch Size must be between 2 and 500.');
        return;
      }
      if (Number.isNaN(batch_window_ms) || batch_window_ms < 100 || batch_window_ms > 300000) {
        showError('delivery', 'Batch Window (ms) must be between 100 and 300000.');
        return;
      }
    }

    let max_in_flight: number | null = null;
    if (maxInFlightStr.trim() !== '') {
      max_in_flight = parseInt(maxInFlightStr, 10);
      if (Number.isNaN(max_in_flight) || max_in_flight < 1 || max_in_flight > 500) {
        showError('delivery', 'Max In-Flight must be between 1 and 500.');
        return;
      }
    }

    let initial_delay_ms = 0;
    if (initialDelaySecStr.trim() !== '') {
      const sec = Number(initialDelaySecStr);
      if (!Number.isFinite(sec) || sec < 0 || sec > 86400) {
        showError('delivery', 'Initial Delay must be between 0 and 86400 seconds (24h).');
        return;
      }
      initial_delay_ms = Math.round(sec * 1000);
    }

    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) {
      showError('delivery', 'Total timeout must be between 1000 and 120000 ms.');
      return;
    }
    if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs < 100 || connectTimeoutMs > 120000) {
      showError('delivery', 'Connect timeout must be between 100 and 120000 ms.');
      return;
    }
    if (connectTimeoutMs > timeoutMs) {
      showError('delivery', 'Connect timeout must be less than or equal to the total timeout.');
      return;
    }

    const payload = {
      url,
      dynamic,
      domain_id: domainId || null,
      event_type: eventType.trim() || null,
      name: name.trim() || null,
      notes: notes.trim() || null,
      http_method: httpMethod,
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
      kafka_reply_topic: kafkaReplyTopic.trim() || null,
      transform_script: transformScript.trim() ? transformScript : null,
      transform_failure_policy: transformFailurePolicy,
      active,
    };

    try {
      setIsSubmitting(true);
      setFeedback(null);
      if (endpointId) {
        await api.updateEndpoint(endpointId, payload);
      } else {
        await api.createEndpoint(payload);
      }
      onBack();
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Failed to save endpoint: ${err.message}` });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleReprocess = async () => {
    if (!endpointId) return;
    if (!window.confirm('Reprocess payloads parked as Transform Failed for this endpoint? Original timestamps are kept.')) return;
    try {
      setReprocessing(true);
      setFeedback(null);
      const res = await api.reprocessEndpointTransformFailed(endpointId);
      setFeedback({
        type: 'success',
        message: `Requeued ${res.requeued ?? 0} parked delivery(ies). ${res.still_failed ?? 0} still failed, ${res.dropped ?? 0} dropped.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to reprocess parked payloads.' });
    } finally {
      setReprocessing(false);
    }
  };

  if (loading) {
    return <div style={{ color: 'var(--text-secondary)' }}>{isEdit ? 'Loading endpoint...' : 'Loading endpoint form...'}</div>;
  }

  if (loadError) {
    return (
      <div className="card">
        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px', alignItems: 'flex-start' }}>
          <div style={{ color: 'var(--error-text)' }}>{loadError}</div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
            <ArrowLeftIcon size={13} /> Back to Endpoints
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className={`animate-fade-in artifact-form${activeTab === 'transform' ? ' artifact-form-fill' : ''}`}
    >
      <div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
          <ArrowLeftIcon size={13} /> Back to Endpoints
        </button>
      </div>

      {locked && (
        <div className="banner banner-error">This endpoint is locked. An admin must temporarily unlock it before it can be edited.</div>
      )}

      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      <div className="settings-tabs" role="tablist" aria-label="Endpoint sections">
        {ENDPOINT_FORM_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`endpoint-tab-${tab.id}`}
            aria-selected={activeTab === tab.id}
            aria-controls={`endpoint-panel-${tab.id}`}
            className={`settings-tab ${activeTab === tab.id ? 'settings-tab-active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'destination' && (
        <section className="card" role="tabpanel" id="endpoint-panel-destination" aria-labelledby="endpoint-tab-destination">
          <div className="card-header">
            <div>
              <h2 className="card-title">Destination</h2>
              <p className="card-subtitle">Where matching webhooks are sent</p>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div className="field">
              <label className="field-label">
                Name <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(optional)</span>
              </label>
              <input
                type="text"
                className="input"
                placeholder="Orders API"
                maxLength={120}
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={locked}
              />
              <span className="field-hint">Shown in lists so this endpoint is easier to recognize than the URL alone.</span>
            </div>
            <div className="field">
              <label className="field-label">
                Notes <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(optional)</span>
              </label>
              <textarea
                className="input"
                rows={3}
                maxLength={4000}
                placeholder="Owner, environment, or anything the team should know."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                disabled={locked}
              />
            </div>
            <div className="field">
              <label className="field-label">Target URL</label>
              <input
                type="url"
                className="input"
                placeholder="https://my-app.com/api/webhooks"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                required
                disabled={locked}
              />
            </div>
            <div className="field">
              <label className="field-label">Domain profile (optional)</label>
              <select
                className="input"
                value={domainId}
                onChange={(e) => setDomainId(e.target.value)}
                disabled={locked}
              >
                <option value="">No domain profile</option>
                {domainId && !domainProfiles.some((profile) => profile.domain_id === domainId) && (
                  <option value={domainId}>{domainId} (current)</option>
                )}
                {domainProfiles.map((profile) => (
                  <option key={profile.domain_id} value={profile.domain_id}>
                    {profile.display_name || profile.domain_id} ({profile.domain_id})
                  </option>
                ))}
              </select>
              <span className="field-hint">
                Used with Event Type to route requests containing a matching <code className="mono">domain_id</code> query parameter.
              </span>
              {domainProfilesError && (
                <span className="field-hint" style={{ color: 'var(--error-text)' }}>{domainProfilesError}</span>
              )}
            </div>
            <div className="field">
              <label className="field-label">Event Type (optional)</label>
              <input
                type="text"
                className="input mono"
                maxLength={200}
                placeholder="order.created"
                value={eventType}
                onChange={(e) => setEventType(e.target.value)}
                disabled={locked}
              />
              <span className="field-hint">When both profile and event type are set, this endpoint is registered for that pair.</span>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--text-secondary)', cursor: locked ? 'default' : 'pointer' }}>
              <input
                type="checkbox"
                checked={dynamic}
                disabled={locked}
                onChange={(e) => setDynamic(e.target.checked)}
              />
              Allow transform to set the destination URL
            </label>
            <span className="field-hint">
              Dynamic URLs are honored only when the source authenticated with a valid token or signature. A transform sets one with <code className="mono">decisions.endpoint_urls</code>.
            </span>
            <div className="field">
              <label className="field-label">HTTP Method</label>
              <select
                className="input"
                value={httpMethod}
                onChange={(e) => setHttpMethod(e.target.value === 'GET' ? 'GET' : 'POST')}
                disabled={locked}
              >
                <option value="POST">POST (JSON request body)</option>
                <option value="GET">GET (forward query string, no body)</option>
              </select>
              {httpMethod === 'GET' && (
                <span className="field-hint">
                  Sends HTTP GET with the forwarded query string on the URL. The payload is not sent as a body. Transform scripts can still change <code className="mono">query</code> / <code className="mono">query_string</code>. Max 8 KB URL.
                </span>
              )}
            </div>
            <div className="field">
              <label className="field-label">
                Kafka reply topic <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(optional)</span>
              </label>
              <input
                type="text"
                className="input mono"
                placeholder="orders.replies"
                maxLength={249}
                value={kafkaReplyTopic}
                onChange={(e) => setKafkaReplyTopic(e.target.value)}
                disabled={locked}
              />
              <span className="field-hint">
                After the final HTTP attempt, publish the destination response to this topic. Configure the Kafka connection in Settings → Kafka reply. Several endpoints may share one topic. This is separate from the Kafka bridge.
              </span>
            </div>
            <span className="field-hint">
              Routing is configured on Routers. New endpoints join the default router automatically.
            </span>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--text-secondary)', cursor: locked ? 'default' : 'pointer' }}>
              <input
                type="checkbox"
                checked={active}
                disabled={locked}
                onChange={(e) => setActive(e.target.checked)}
              />
              Enabled (deliver matching webhooks to this endpoint)
            </label>
            <div className="field">
              <label className="field-label">Event Filters (comma separated)</label>
              <input
                type="text"
                className="input mono"
                style={{ fontSize: '12px' }}
                placeholder="payment.*, invoice.created"
                value={eventFilterStr}
                onChange={(e) => setEventFilterStr(e.target.value)}
                disabled={locked}
              />
            </div>
          </div>
        </section>
      )}

      {activeTab === 'delivery' && (
        <div role="tabpanel" id="endpoint-panel-delivery" aria-labelledby="endpoint-tab-delivery" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div className="split-layout-even">
            <section className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title">HTTP client</h2>
                  <p className="card-subtitle">Timeouts, TLS, and retries for this receiver</p>
                </div>
              </div>
              <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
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
                      disabled={locked}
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
                      disabled={locked}
                    />
                    <span className="field-hint">Time allowed to establish the TCP/TLS connection.</span>
                  </div>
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
                    disabled={locked}
                  />
                </div>
                <div className="field">
                  <label className="field-label" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <input
                      type="checkbox"
                      checked={allowInsecureTls}
                      onChange={(e) => setAllowInsecureTls(e.target.checked)}
                      disabled={locked}
                    />
                    Accept self-signed certificates
                  </label>
                  <span className="field-hint">Disables TLS verification for this endpoint only.</span>
                </div>
              </div>
            </section>

            <section className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title">Throughput</h2>
                  <p className="card-subtitle">How fast this receiver is allowed to be called</p>
                </div>
              </div>
              <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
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
                      disabled={locked}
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
                      disabled={locked}
                    />
                  </div>
                </div>
                <span className="field-hint">Leave both blank for unlimited. Deferred deliveries don&apos;t consume retries.</span>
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
                    disabled={locked}
                  />
                </div>
              </div>
            </section>
          </div>

          <section className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Queue</h2>
                <p className="card-subtitle">Ordering, first-delivery delay, and batching</p>
              </div>
            </div>
            <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div className="field">
                <label className="field-label">Queue Drain Policy</label>
                <select
                  className="input mono"
                  value={drainPolicy}
                  onChange={(e) => setDrainPolicy(e.target.value as 'fifo' | 'lifo' | 'random')}
                  disabled={locked}
                >
                  <option value="fifo">FIFO (oldest first)</option>
                  <option value="lifo">LIFO (newest first)</option>
                  <option value="random">RANDOM</option>
                </select>
              </div>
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
                  disabled={locked}
                />
                <span className="field-hint">
                  Wait after webhook receipt time before the first delivery. Saving a new value applies only to events ingested after the change.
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
                    disabled={locked}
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
                    disabled={locked}
                  />
                </div>
              </div>
              <span className="field-hint">Leave blank to send one event per request.</span>
            </div>
          </section>
        </div>
      )}

      {activeTab === 'headers' && (
        <section className="card" role="tabpanel" id="endpoint-panel-headers" aria-labelledby="endpoint-tab-headers">
          <div className="card-header">
            <div>
              <h2 className="card-title">Headers</h2>
              <p className="card-subtitle">Extra headers sent with every delivery</p>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <CodeEditor
              value={headersStr}
              onChange={setHeadersStr}
              language="json"
              minHeight="88px"
              height="120px"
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
        </section>
      )}

      {activeTab === 'transform' && (
        <section className="card artifact-transform-card" role="tabpanel" id="endpoint-panel-transform" aria-labelledby="endpoint-tab-transform">
          <div className="card-header">
            <div>
              <h2 className="card-title">Transform</h2>
              <p className="card-subtitle">
                Optional JavaScript that runs for each delivery. Return {'{ payload, headers?, decisions? }'} to reshape the payload, set headers, or drop the event.
              </p>
            </div>
          </div>
          <div className="card-body">
            <TransformFailurePolicyFields
              value={transformFailurePolicy}
              onChange={setTransformFailurePolicy}
              disabled={locked}
              canReprocess={Boolean(endpointId)}
              reprocessing={reprocessing}
              onReprocess={handleReprocess}
            />
            <TransformEditor
              value={transformScript}
              onChange={setTransformScript}
              flush
              fill
              scope="endpoint"
              previewContext={{
                endpoint: {
                  id: endpointId ?? '',
                  url,
                  dynamic,
                  drain_policy: drainPolicy,
                  batch_size: batchSizeStr.trim() ? Number(batchSizeStr) : null,
                  batch_window_ms: batchWindowMsStr.trim() ? Number(batchWindowMsStr) : null,
                },
              }}
            />
          </div>
        </section>
      )}

      <div style={{ display: 'flex', gap: '8px' }}>
        <button type="submit" className="btn btn-primary" disabled={isSubmitting || locked}>
          {isSubmitting ? (isEdit ? 'Saving...' : 'Creating...') : isEdit ? 'Save Changes' : 'Add Endpoint'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onBack} disabled={isSubmitting}>
          Cancel
        </button>
      </div>
    </form>
  );
}
