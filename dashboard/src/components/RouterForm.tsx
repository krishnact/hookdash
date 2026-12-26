import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import { TransformEditor } from './TransformEditor.tsx';
import { TransformFailurePolicyFields, type TransformFailurePolicy } from './TransformFailurePolicyFields.tsx';
import { ArrowLeftIcon, XIcon } from './Icons.tsx';
import { endpointLabel } from '../utils/artifact-label.ts';
import { downloadJsonFile, todayDateTag } from '../utils/download.ts';
import type { RouterItem } from './RouterList.tsx';

interface RouterFormProps {
  routerId: string | null;
  onBack: () => void;
}

const ROUTER_NAME_REGEX = /^[a-z0-9-]+$/;

type RouterFormTab = 'identity' | 'membership' | 'transform';

const ROUTER_FORM_TABS: { id: RouterFormTab; label: string }[] = [
  { id: 'identity', label: 'Identity' },
  { id: 'membership', label: 'Membership' },
  { id: 'transform', label: 'Transform' },
];

export function RouterForm({ routerId, onBack }: RouterFormProps) {
  const isEdit = Boolean(routerId);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [isDefault, setIsDefault] = useState(false);
  const [sources, setSources] = useState<any[]>([]);
  const [endpoints, setEndpoints] = useState<any[]>([]);
  const [activeTab, setActiveTab] = useState<RouterFormTab>('identity');

  const [name, setName] = useState('');
  const [notes, setNotes] = useState('');
  const [eventFilterStr, setEventFilterStr] = useState('');
  const [transformScript, setTransformScript] = useState('');
  const [transformFailurePolicy, setTransformFailurePolicy] = useState<TransformFailurePolicy>('park');
  const [reprocessing, setReprocessing] = useState(false);
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [endpointIds, setEndpointIds] = useState<string[]>([]);
  const [active, setActive] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const [sourceRows, endpointRows] = await Promise.all([
          api.getSources().catch(() => []),
          api.getEndpoints().catch(() => []),
        ]);
        if (cancelled) return;
        setSources(Array.isArray(sourceRows) ? sourceRows : []);
        setEndpoints(Array.isArray(endpointRows) ? endpointRows : []);

        if (!routerId) {
          setLoading(false);
          return;
        }

        const router: RouterItem = await api.getRouter(routerId);
        if (cancelled) return;
        setLocked(Boolean(router.is_locked));
        setIsDefault(Boolean(router.is_default));
        setName(router.name || '');
        setNotes(router.notes || '');
        setEventFilterStr(Array.isArray(router.event_filter) ? router.event_filter.join(', ') : '');
        setTransformScript(router.transform_script || '');
        setTransformFailurePolicy(router.transform_failure_policy === 'passthrough' ? 'passthrough' : 'park');
        setSourceIds(Array.isArray(router.source_ids) ? router.source_ids : []);
        setEndpointIds(Array.isArray(router.endpoint_ids) ? router.endpoint_ids : []);
        setActive(Boolean(router.active));
      } catch (err: any) {
        if (!cancelled) setLoadError(err.message || 'Failed to load router');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [routerId]);

  const toggleId = (list: string[], id: string, checked: boolean) =>
    checked ? [...new Set([...list, id])] : list.filter((item) => item !== id);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (locked) return;
    const trimmedName = name.trim().toLowerCase();
    if (!trimmedName || !ROUTER_NAME_REGEX.test(trimmedName)) {
      setActiveTab('identity');
      setFeedback({ type: 'error', message: 'Router name must be lowercase alphanumeric with hyphens.' });
      return;
    }

    const event_filter = eventFilterStr.trim()
      ? eventFilterStr.split(',').map((s) => s.trim()).filter(Boolean)
      : null;

    const payload = {
      name: trimmedName,
      notes: notes.trim() || null,
      event_filter,
      transform_script: transformScript.trim() ? transformScript : null,
      transform_failure_policy: transformFailurePolicy,
      source_ids: sourceIds,
      endpoint_ids: endpointIds,
      active,
    };

    try {
      setIsSubmitting(true);
      setFeedback(null);
      if (routerId) {
        await api.updateRouter(routerId, payload);
      } else {
        await api.createRouter(payload);
      }
      onBack();
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Failed to save router: ${err.message}` });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleReprocess = async () => {
    if (!routerId) return;
    if (!window.confirm('Reprocess payloads parked as Transform Failed for this router? Original timestamps are kept.')) return;
    try {
      setReprocessing(true);
      setFeedback(null);
      const res = await api.reprocessRouterTransformFailed(routerId);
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
    return <div style={{ color: 'var(--text-secondary)' }}>{isEdit ? 'Loading router...' : 'Loading router form...'}</div>;
  }

  if (loadError) {
    return (
      <div className="card">
        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px', alignItems: 'flex-start' }}>
          <div style={{ color: 'var(--error-text)' }}>{loadError}</div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
            <ArrowLeftIcon size={13} /> Back to Routers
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
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
          <ArrowLeftIcon size={13} /> Back to Routers
        </button>
        {isEdit && routerId && (
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            onClick={async () => {
              try {
                setFeedback(null);
                const data = await api.exportRouter(routerId);
                const filename = `hookrelay-router-${name || 'router'}-${todayDateTag()}.json`;
                downloadJsonFile(data, filename);
                setFeedback({
                  type: 'success',
                  message: `Exported this router with ${data.sources?.length ?? 0} source(s) and ${data.endpoints?.length ?? 0} endpoint(s).`,
                });
              } catch (err: any) {
                setFeedback({ type: 'error', message: `Export failed: ${err.message}` });
              }
            }}
          >
            Export
          </button>
        )}
      </div>

      {locked && (
        <div className="banner banner-error">This router is locked. An admin must temporarily unlock it before it can be edited.</div>
      )}

      {isDefault && (
        <div className="banner banner-success">
          This is the default router. New sources and endpoints join it automatically. You can edit membership, filters, and transforms like any other router. It cannot be deleted.
        </div>
      )}

      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      <div className="settings-tabs" role="tablist" aria-label="Router sections">
        {ROUTER_FORM_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`router-tab-${tab.id}`}
            aria-selected={activeTab === tab.id}
            aria-controls={`router-panel-${tab.id}`}
            className={`settings-tab ${activeTab === tab.id ? 'settings-tab-active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'identity' && (
        <section className="card" role="tabpanel" id="router-panel-identity" aria-labelledby="router-tab-identity">
          <div className="card-header">
            <div>
              <h2 className="card-title">Identity</h2>
              <p className="card-subtitle">Name, notes, and whether this router is delivering</p>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div className="field">
              <label className="field-label">Router Name</label>
              <input
                type="text"
                className="input mono"
                placeholder="orders-fanout"
                value={name}
                onChange={(e) => setName(e.target.value.toLowerCase())}
                disabled={locked}
              />
            </div>
            <div className="field">
              <label className="field-label">
                Notes <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(optional)</span>
              </label>
              <textarea
                className="input"
                rows={3}
                maxLength={4000}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                disabled={locked}
              />
            </div>
            <div className="field">
              <label className="field-label">Event Filter</label>
              <input
                type="text"
                className="input"
                placeholder="order.*, invoice.paid"
                value={eventFilterStr}
                onChange={(e) => setEventFilterStr(e.target.value)}
                disabled={locked}
              />
              <span className="field-hint">Comma-separated glob patterns. Leave blank to match every event type.</span>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--text-secondary)', cursor: locked ? 'default' : 'pointer' }}>
              <input type="checkbox" checked={active} disabled={locked} onChange={(e) => setActive(e.target.checked)} />
              Enabled (route matching events through this router)
            </label>
          </div>
        </section>
      )}

      {activeTab === 'membership' && (
        <section className="card" role="tabpanel" id="router-panel-membership" aria-labelledby="router-tab-membership">
          <div className="card-header">
            <div>
              <h2 className="card-title">Membership</h2>
              <p className="card-subtitle">Events from selected sources fan out to selected endpoints</p>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div className="split-layout-even">
              <div>
                <div className="field-label" style={{ marginBottom: '8px' }}>Sources</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '320px', overflow: 'auto' }}>
                  {sources.length === 0 ? (
                    <span className="field-hint">No sources yet.</span>
                  ) : (
                    sources.map((source) => (
                      <label key={source.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px' }}>
                        <input
                          type="checkbox"
                          checked={sourceIds.includes(source.id)}
                          disabled={locked}
                          onChange={(e) => setSourceIds((prev) => toggleId(prev, source.id, e.target.checked))}
                        />
                        <span className="mono">{source.name}</span>
                      </label>
                    ))
                  )}
                </div>
              </div>
              <div>
                <div className="field-label" style={{ marginBottom: '8px' }}>Endpoints</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '320px', overflow: 'auto' }}>
                  {endpoints.length === 0 ? (
                    <span className="field-hint">No endpoints yet.</span>
                  ) : (
                    endpoints.map((endpoint) => (
                      <label key={endpoint.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px' }}>
                        <input
                          type="checkbox"
                          checked={endpointIds.includes(endpoint.id)}
                          disabled={locked}
                          onChange={(e) => setEndpointIds((prev) => toggleId(prev, endpoint.id, e.target.checked))}
                        />
                        <span>{endpointLabel(endpoint)}</span>
                      </label>
                    ))
                  )}
                </div>
              </div>
            </div>
            <span className="field-hint">
              If the default router still includes the same source and endpoint, it will also deliver. Remove that membership when this router should own the path.
            </span>
          </div>
        </section>
      )}

      {activeTab === 'transform' && (
        <section className="card artifact-transform-card" role="tabpanel" id="router-panel-transform" aria-labelledby="router-tab-transform">
          <div className="card-header">
            <div>
              <h2 className="card-title">Transform</h2>
              <p className="card-subtitle">
                Optional JavaScript that runs once per event. Return {'{ payload, decisions }'} to drop, include/exclude endpoints, delay, defer, cap retries, or dedupe.
              </p>
            </div>
          </div>
          <div className="card-body">
            <TransformFailurePolicyFields
              value={transformFailurePolicy}
              onChange={setTransformFailurePolicy}
              disabled={locked}
              canReprocess={Boolean(routerId)}
              reprocessing={reprocessing}
              onReprocess={handleReprocess}
            />
            <TransformEditor
              value={transformScript}
              onChange={setTransformScript}
              flush
              fill
              scope="router"
              previewContext={{
                router: {
                  id: routerId,
                  name: name.trim() || 'default',
                  endpoints: (endpointIds.length > 0
                    ? endpoints.filter((ep) => endpointIds.includes(ep.id))
                    : endpoints
                  ).map((ep) => ({
                    id: ep.id,
                    name: ep.name ?? null,
                    url: ep.url,
                    dynamic: ep.dynamic === true,
                  })),
                },
                source: (() => {
                  const selected = sources.find((src) => sourceIds.includes(src.id)) ?? sources[0];
                  return selected
                    ? { id: selected.id, name: selected.name, provider: selected.provider }
                    : undefined;
                })(),
              }}
            />
          </div>
        </section>
      )}

      <div style={{ display: 'flex', gap: '8px' }}>
        <button type="submit" className="btn btn-primary" disabled={isSubmitting || locked}>
          {isSubmitting ? (isEdit ? 'Saving...' : 'Creating...') : isEdit ? 'Save Changes' : 'Add Router'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onBack} disabled={isSubmitting}>
          Cancel
        </button>
      </div>
    </form>
  );
}
