import React, { useState, useEffect, useRef } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { downloadJsonFile, todayDateTag } from '../utils/download.ts';
import {
  CheckIcon,
  CopyIcon,
  EditIcon,
  LockIcon,
  ShieldCheckIcon,
  TrashIcon,
  UnlockIcon,
  XIcon,
} from './Icons.tsx';
import { formatTimestamp, formatTimestampTime } from '../utils/jsonHighlight.ts';

export interface SourceItem {
  id: string;
  name: string;
  notes?: string | null;
  provider: string;
  has_signing_secret: boolean;
  rate_limit_count: number | null;
  rate_limit_window_sec: number | null;
  allow_get?: boolean;
  active: number;
  locked?: boolean;
  is_locked?: boolean;
  temporarily_unlocked?: boolean;
  unlocked_until?: string | null;
  locked_by?: string | null;
  locked_at?: string | null;
  created_at: string;
  endpoint_count: number;
  event_count: number;
  auth_token_count?: number;
  webhook_path: string;
}

interface SourceListProps {
  onSourcesChange: () => void;
  onCreate: () => void;
  onEdit: (id: string) => void;
  isAdmin?: boolean;
}

function getWebhookBaseUrl(): string {
  return (import.meta as any).env.DEV ? 'http://localhost:9090' : window.location.origin;
}

export function SourceList({ onSourcesChange, onCreate, onEdit, isAdmin = true }: SourceListProps) {
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string; webhookUrl?: string } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const handleExportSources = async () => {
    try {
      setFeedback(null);
      const data = await api.exportSources(false);
      const filename = `hookrelay-sources-${todayDateTag()}.json`;
      downloadJsonFile(data, filename);
      setFeedback({ type: 'success', message: `Exported ${data.sources?.length ?? 0} source(s) to ${filename} (signing secrets omitted).` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Export failed: ${err.message}` });
    }
  };

  const handleImportSourcesFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      setFeedback(null);
      const parsed = JSON.parse(await file.text());
      const res = await api.importSources(parsed);
      await fetchSources();
      onSourcesChange();
      const errNote = res.errors?.length ? ` (${res.errors.length} error(s): ${res.errors.slice(0, 2).join('; ')})` : '';
      setFeedback({
        type: res.skipped > 0 && res.created === 0 && res.updated === 0 ? 'error' : 'success',
        message: `Imported sources: ${res.created} created, ${res.updated} updated, ${res.skipped} skipped${errNote}.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Import failed: ${err.message}` });
    }
  };

  const [isSubmitting, setIsSubmitting] = useState(false);

  const webhookBaseUrl = getWebhookBaseUrl();

  const fetchSources = async () => {
    try {
      setLoading(true);
      const data = await api.getSources();
      setSources(data);
      setError(null);
    } catch (err: any) {
      setError(err.message || 'Failed to load sources');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchSources();
  }, []);

  const handleCopyUrl = async (id: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } else {
      setFeedback({ type: 'error', message: 'Could not copy to clipboard. Please select and copy manually.' });
    }
  };

  const handleToggleActive = async (source: SourceItem) => {
    if (source.is_locked) {
      setFeedback({
        type: 'error',
        message: `Source "${source.name}" is locked. An admin must temporarily unlock it first.`,
      });
      return;
    }
    const nextActive = source.active !== 1;
    try {
      setFeedback(null);
      await api.updateSource(source.id, { active: nextActive });
      await fetchSources();
      onSourcesChange();
      setFeedback({
        type: 'success',
        message: nextActive
          ? `Source "${source.name}" enabled (accepting incoming webhooks).`
          : `Source "${source.name}" disabled (incoming webhooks will be rejected).`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Failed to update status: ${err.message}` });
    }
  };

  const handleLock = async (source: SourceItem) => {
    try {
      setFeedback(null);
      await api.lockSource(source.id);
      await fetchSources();
      onSourcesChange();
      setFeedback({ type: 'success', message: `Locked source "${source.name}". Nobody can modify or delete it until unlocked.` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to lock source.' });
    }
  };

  const handleTempUnlock = async (source: SourceItem) => {
    const raw = window.prompt(`Temporarily unlock "${source.name}" for how many hours? (0.25 – 168)`, '4');
    if (raw === null) return;
    const hours = Number(raw);
    if (!Number.isFinite(hours) || hours < 0.25 || hours > 168) {
      setFeedback({ type: 'error', message: 'Enter a number of hours between 0.25 and 168.' });
      return;
    }
    try {
      setFeedback(null);
      const updated = await api.unlockSource(source.id, { duration_hours: hours });
      await fetchSources();
      onSourcesChange();
      const untilStr = updated.unlocked_until ? formatTimestamp(updated.unlocked_until) : `${hours}h`;
      setFeedback({ type: 'success', message: `Temporarily unlocked "${source.name}" until ${untilStr}.` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to unlock source.' });
    }
  };

  const handleLoadExamples = async () => {
    try {
      setIsSubmitting(true);
      setFeedback(null);

      const orders = await api.createSource({
        name: 'example-orders',
        provider: 'generic',
        rate_limit_count: 60,
        rate_limit_window_sec: 60,
        active: true,
      });
      const ordersEndpoint = await api.createEndpoint({
        url: 'http://localhost:3001/webhooks/orders',
        event_filter: ['order.*'],
        headers: { 'X-Example-Route': 'orders' },
        transform_script:
          "if (matchField('status', 'cancelled')) {\n  return { payload, decisions: { drop: true, reason: 'Cancelled order skipped' } };\n}\nreturn {\n  payload: {\n    ...payload,\n    forwarded_from: source_name,\n    order_total: getField('total', 0),\n  },\n};",
        active: true,
      });

      const payments = await api.createSource({
        name: 'example-payments',
        provider: 'stripe',
        active: true,
      });
      const paymentsEndpoint = await api.createEndpoint({
        url: 'http://localhost:3001/webhooks/payments',
        event_filter: ['payment_intent.*', 'charge.*'],
        rate_limit_count: 10,
        rate_limit_window_sec: 60,
        headers: { 'X-Example-Route': 'payments' },
        active: true,
      });

      const routers = await api.getRouters();
      const defaultRouter = (Array.isArray(routers) ? routers : []).find((router: any) => router.is_default);
      await api.createRouter({
        name: 'example-orders',
        source_ids: [orders.id],
        endpoint_ids: [ordersEndpoint.id],
        event_filter: ['order.*'],
        active: true,
      });
      await api.createRouter({
        name: 'example-payments',
        source_ids: [payments.id],
        endpoint_ids: [paymentsEndpoint.id],
        event_filter: ['payment_intent.*', 'charge.*'],
        active: true,
      });
      if (defaultRouter) {
        await api.updateRouter(defaultRouter.id, {
          source_ids: (defaultRouter.source_ids ?? []).filter((id: string) => id !== orders.id && id !== payments.id),
          endpoint_ids: (defaultRouter.endpoint_ids ?? []).filter((id: string) => id !== ordersEndpoint.id && id !== paymentsEndpoint.id),
        });
      }

      await fetchSources();
      onSourcesChange();
      setFeedback({
        type: 'success',
        message:
          'Created "example-orders" and "example-payments" with matching destinations on http://localhost:3001. Run `node examples/receiver.mjs` and test from Playground!',
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load example sources.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async (source: SourceItem) => {
    const endpointNote =
      source.endpoint_count > 0
        ? `\n${source.endpoint_count} endpoint(s) currently receive events from this source through routers.`
        : '';
    if (!window.confirm(`Delete source "${source.name}"?${endpointNote}`)) return;

    try {
      setFeedback(null);
      await api.deleteSource(source.id);
      await fetchSources();
      onSourcesChange();
      setFeedback({ type: 'success', message: `Source "${source.name}" deleted.` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to delete source.' });
    }
  };

  if (loading) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading sources...</div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <span>{feedback.message}</span>
            {feedback.webhookUrl && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <code className="code-chip">POST {feedback.webhookUrl}</code>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => handleCopyUrl('feedback', feedback.webhookUrl!)}
                >
                  {copiedId === 'feedback' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                  {copiedId === 'feedback' ? 'Copied' : 'Copy URL'}
                </button>
              </div>
            )}
          </div>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      {/* Full-width Sources Table */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Configured Sources</h2>
            <p className="card-subtitle">Managed live in PostgreSQL 19 — no YAML editing or restart needed</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <input
              ref={importInputRef}
              type="file"
              accept="application/json,.json"
              style={{ display: 'none' }}
              onChange={handleImportSourcesFile}
            />
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={handleExportSources}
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
            {sources.every((s) => s.name !== 'example-orders' && s.name !== 'example-payments') && (
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={handleLoadExamples}
                disabled={isSubmitting}
              >
                Load 2 Examples
              </button>
            )}
            <span className="badge badge-neutral mono">{sources.length} total</span>
            <button type="button" className="btn btn-primary btn-xs" onClick={onCreate}>
              + New Source
            </button>
          </div>
        </div>

          {error && (
            <div style={{ padding: '12px 18px', color: 'var(--error-text)', fontSize: '12px' }}>{error}</div>
          )}

          <div className="table-wrap">
            <table className="data-table" style={{ minWidth: '580px' }}>
              <thead>
                <tr>
                  <th>Source / URL</th>
                  <th>Provider</th>
                  <th>Auth</th>
                  <th>Rate Limit</th>
                  <th>Usage</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {sources.length === 0 ? (
                  <tr>
                    <td colSpan={7}>
                      <div className="empty-state">
                        <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>No sources yet</span>
                        <span style={{ fontSize: '12px' }}>Add an ingestion source with New Source.</span>
                      </div>
                    </td>
                  </tr>
                ) : (
                  sources.map((src) => {
                    const fullUrl = `${webhookBaseUrl}${src.webhook_path}`;
                    return (
                      <tr
                        key={src.id}
                        style={src.active === 1 ? undefined : { opacity: 0.65 }}
                      >
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                            <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{src.name}</span>
                            {src.is_locked && (
                              <span
                                className="badge badge-pending"
                                style={{ fontSize: '10px', padding: '0 6px', gap: '3px' }}
                                title={src.locked_by ? `Locked by ${src.locked_by}` : 'Locked — nobody can edit or delete'}
                              >
                                <LockIcon size={9} /> Locked
                              </span>
                            )}
                            {src.temporarily_unlocked && src.unlocked_until && (
                              <span
                                className="badge badge-accent"
                                style={{ fontSize: '10px', padding: '0 6px', gap: '3px' }}
                                title={`Auto-relocks at ${formatTimestamp(src.unlocked_until)}`}
                              >
                                <UnlockIcon size={9} /> Unlocked until {formatTimestampTime(src.unlocked_until)}
                              </span>
                            )}
                          </div>
                          {src.notes && (
                            <div
                              style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '3px', maxWidth: '420px' }}
                              title={src.notes}
                            >
                              {src.notes.length > 140 ? `${src.notes.slice(0, 140)}…` : src.notes}
                            </div>
                          )}
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '3px' }}>
                            <code className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                              {src.webhook_path}
                            </code>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => handleCopyUrl(src.id, fullUrl)}
                              title={`Copy ${fullUrl}`}
                            >
                              {copiedId === src.id ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                            </button>
                          </div>
                        </td>
                        <td>
                          <span className="badge badge-accent" style={{ textTransform: 'capitalize' }}>
                            {src.provider}
                          </span>
                        </td>
                        <td>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                            {src.has_signing_secret ? (
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: 'var(--success-text)', fontSize: '12px' }}>
                                <ShieldCheckIcon size={13} /> Signed
                              </span>
                            ) : (
                              <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>
                                {(src.auth_token_count ?? 0) > 0 ? 'Token-only' : 'Open'}
                              </span>
                            )}
                            {(src.auth_token_count ?? 0) > 0 && (
                              <span className="badge badge-accent mono" style={{ fontSize: '10px', padding: '0 6px', width: 'fit-content' }}>
                                {src.auth_token_count} token{src.auth_token_count === 1 ? '' : 's'}
                              </span>
                            )}
                          </div>
                        </td>
                        <td>
                          {src.rate_limit_count && src.rate_limit_window_sec ? (
                            <span className="badge badge-accent mono">
                              {src.rate_limit_count}/{src.rate_limit_window_sec}s
                            </span>
                          ) : (
                            <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>Unlimited</span>
                          )}
                        </td>
                        <td className="mono" style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
                          <div>{src.event_count} ev</div>
                          <div style={{ color: 'var(--text-muted)' }}>{src.endpoint_count} ep</div>
                        </td>
                        <td>
                          <button
                            type="button"
                            onClick={() => handleToggleActive(src)}
                            disabled={Boolean(src.is_locked)}
                            className={`toggle-pill ${src.active ? 'toggle-pill-active' : ''}`}
                            title={
                              src.is_locked
                                ? 'Locked — an admin must temporarily unlock this source first'
                                : src.active
                                  ? 'Click to disable source'
                                  : 'Click to enable source'
                            }
                            aria-label={src.active ? `Disable source ${src.name}` : `Enable source ${src.name}`}
                          >
                            <span className="badge-dot" style={{ background: src.active ? 'var(--success-color)' : 'var(--text-muted)' }} />
                            {src.active ? 'Enabled' : 'Disabled'}
                          </button>
                        </td>
                        <td>
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '4px' }}>
                            {isAdmin && (
                              src.is_locked ? (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-xs"
                                  onClick={() => handleTempUnlock(src)}
                                  title="Temporarily unlock (default 4h)"
                                >
                                  <UnlockIcon size={11} /> Unlock
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-xs"
                                  onClick={() => handleLock(src)}
                                  title="Lock source to prevent accidental changes"
                                >
                                  <LockIcon size={12} />
                                </button>
                              )
                            )}
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => onEdit(src.id)}
                              disabled={Boolean(src.is_locked)}
                              title={src.is_locked ? 'Locked — unlock first to edit' : 'Edit source'}
                            >
                              <EditIcon size={12} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              style={{ color: 'var(--error-text)' }}
                              onClick={() => handleDelete(src)}
                              disabled={Boolean(src.is_locked)}
                              title={src.is_locked ? 'Locked — unlock first to delete' : 'Delete source'}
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
    </div>
  );
}

