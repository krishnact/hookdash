import React, { useState, useEffect, useRef } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { downloadJsonFile, todayDateTag } from '../utils/download.ts';
import { SideDrawer } from './SideDrawer.tsx';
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
  isAdmin?: boolean;
}

const PROVIDERS = [
  {
    value: 'generic',
    label: 'Generic (HMAC-SHA256)',
    hint: 'Verifies X-Webhook-Signature or X-Signature (HMAC-SHA256 hex).',
  },
  {
    value: 'stripe',
    label: 'Stripe',
    hint: 'Verifies Stripe-Signature (HMAC-SHA256, 5m timestamp tolerance).',
  },
  {
    value: 'github',
    label: 'GitHub',
    hint: 'Verifies X-Hub-Signature-256 (sha256= HMAC-SHA256 hex).',
  },
  {
    value: 'twilio',
    label: 'Twilio',
    hint: 'Verifies X-Twilio-Signature (HMAC-SHA1).',
  },
  {
    value: 'shopify',
    label: 'Shopify',
    hint: 'Verifies X-Shopify-Hmac-Sha256 (HMAC-SHA256 Base64).',
  },
] as const;

const SOURCE_NAME_REGEX = /^[a-z0-9-]+$/;

function getWebhookBaseUrl(): string {
  return (import.meta as any).env.DEV ? 'http://localhost:9090' : window.location.origin;
}

function generateSecret(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function SourceList({ onSourcesChange, isAdmin = true }: SourceListProps) {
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

  // Form State (shared between Create and Edit inside SideDrawer)
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingSource, setEditingSource] = useState<SourceItem | null>(null);
  const [name, setName] = useState('');
  const [notes, setNotes] = useState('');
  const [provider, setProvider] = useState('generic');
  const [signingSecret, setSigningSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [clearSecret, setClearSecret] = useState(false);
  const [rateLimitCountStr, setRateLimitCountStr] = useState('');
  const [rateLimitWindowStr, setRateLimitWindowStr] = useState('');
  const [allowGet, setAllowGet] = useState(false);
  const [active, setActive] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const webhookBaseUrl = getWebhookBaseUrl();
  const selectedProvider = PROVIDERS.find((p) => p.value === provider) ?? PROVIDERS[0];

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

  const resetForm = () => {
    setEditingSource(null);
    setName('');
    setNotes('');
    setProvider('generic');
    setSigningSecret('');
    setShowSecret(false);
    setClearSecret(false);
    setRateLimitCountStr('');
    setRateLimitWindowStr('');
    setAllowGet(false);
    setActive(true);
    setDrawerOpen(false);
  };

  const openNew = () => {
    resetForm();
    setDrawerOpen(true);
    setFeedback(null);
  };

  const startEdit = (source: SourceItem) => {
    setEditingSource(source);
    setName(source.name);
    setNotes(source.notes || '');
    setProvider(source.provider);
    setSigningSecret('');
    setShowSecret(false);
    setClearSecret(false);
    setRateLimitCountStr(source.rate_limit_count ? String(source.rate_limit_count) : '');
    setRateLimitWindowStr(source.rate_limit_window_sec ? String(source.rate_limit_window_sec) : '');
    setAllowGet(Boolean(source.allow_get));
    setActive(source.active === 1);
    setDrawerOpen(true);
    setFeedback(null);
  };

  const handleCopyUrl = async (id: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } else {
      setFeedback({ type: 'error', message: 'Could not copy to clipboard. Please select and copy manually.' });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();

    if (!trimmedName) {
      setFeedback({ type: 'error', message: 'Source name is required.' });
      return;
    }

    if (!SOURCE_NAME_REGEX.test(trimmedName)) {
      setFeedback({
        type: 'error',
        message: 'Source name must contain only lowercase letters, numbers, and hyphens.',
      });
      return;
    }

    const hasCount = rateLimitCountStr.trim() !== '';
    const hasWindow = rateLimitWindowStr.trim() !== '';
    if (hasCount !== hasWindow) {
      setFeedback({
        type: 'error',
        message: 'Set both Rate Limit Count and Window (sec), or leave both blank.',
      });
      return;
    }

    let rate_limit_count: number | null = null;
    let rate_limit_window_sec: number | null = null;
    if (hasCount && hasWindow) {
      rate_limit_count = parseInt(rateLimitCountStr, 10);
      rate_limit_window_sec = parseInt(rateLimitWindowStr, 10);
      if (Number.isNaN(rate_limit_count) || rate_limit_count < 1 || rate_limit_count > 100000) {
        setFeedback({ type: 'error', message: 'Rate Limit Count must be between 1 and 100000.' });
        return;
      }
      if (Number.isNaN(rate_limit_window_sec) || rate_limit_window_sec < 1 || rate_limit_window_sec > 86400) {
        setFeedback({ type: 'error', message: 'Window (sec) must be between 1 and 86400.' });
        return;
      }
    }

    try {
      setIsSubmitting(true);
      setFeedback(null);

      if (editingSource) {
        const payload: {
          name: string;
          notes: string | null;
          provider: string;
          signing_secret?: string | null;
          rate_limit_count: number | null;
          rate_limit_window_sec: number | null;
          allow_get: boolean;
          active: boolean;
        } = {
          name: trimmedName,
          notes: notes.trim() || null,
          provider,
          rate_limit_count,
          rate_limit_window_sec,
          allow_get: allowGet,
          active,
        };

        if (clearSecret) {
          payload.signing_secret = null;
        } else if (signingSecret.length > 0) {
          payload.signing_secret = signingSecret;
        }

        const updated = await api.updateSource(editingSource.id, payload);
        resetForm();
        await fetchSources();
        onSourcesChange();
        setFeedback({
          type: 'success',
          message: `Source "${updated.name}" updated.`,
          webhookUrl: `${webhookBaseUrl}${updated.webhook_path}`,
        });
      } else {
        const created = await api.createSource({
          name: trimmedName,
          notes: notes.trim() || null,
          provider,
          signing_secret: signingSecret.length > 0 ? signingSecret : null,
          rate_limit_count,
          rate_limit_window_sec,
          allow_get: allowGet,
          active,
        });
        resetForm();
        await fetchSources();
        onSourcesChange();
        setFeedback({
          type: 'success',
          message: `Source "${created.name}" created and ready to ingest webhooks.`,
          webhookUrl: `${webhookBaseUrl}${created.webhook_path}`,
        });
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save source.' });
    } finally {
      setIsSubmitting(false);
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
      const untilStr = updated.unlocked_until ? new Date(updated.unlocked_until).toLocaleString() : `${hours}h`;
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
      await api.createEndpoint({
        url: 'http://localhost:3001/webhooks/orders',
        source_id: orders.id,
        event_filter: ['order.*'],
        headers: { 'X-Example-Route': 'orders' },
        transform_script:
          "if (matchField('status', 'cancelled')) {\n  return { drop: true, reason: 'Cancelled order skipped' };\n}\nreturn {\n  ...payload,\n  forwarded_from: source_name,\n  order_total: getField('total', 0),\n};",
        active: true,
      });

      const payments = await api.createSource({
        name: 'example-payments',
        provider: 'stripe',
        active: true,
      });
      await api.createEndpoint({
        url: 'http://localhost:3001/webhooks/payments',
        source_id: payments.id,
        event_filter: ['payment_intent.*', 'charge.*'],
        rate_limit_count: 10,
        rate_limit_window_sec: 60,
        headers: { 'X-Example-Route': 'payments' },
        active: true,
      });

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
        ? `\n${source.endpoint_count} linked endpoint(s) will become universal.`
        : '';
    if (!window.confirm(`Delete source "${source.name}"?${endpointNote}`)) return;

    try {
      setFeedback(null);
      await api.deleteSource(source.id);
      if (editingSource?.id === source.id) {
        resetForm();
      }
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
            <button type="button" className="btn btn-primary btn-xs" onClick={openNew}>
              + New Source
            </button>
          </div>
        </div>

          {error && (
            <div style={{ padding: '12px 18px', color: '#f87171', fontSize: '12px' }}>{error}</div>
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
                        <span style={{ fontSize: '12px' }}>Use the panel on the right to create your first webhook source.</span>
                      </div>
                    </td>
                  </tr>
                ) : (
                  sources.map((src) => {
                    const fullUrl = `${webhookBaseUrl}${src.webhook_path}`;
                    const isEditing = editingSource?.id === src.id;
                    return (
                      <tr
                        key={src.id}
                        className={isEditing ? 'row-editing' : undefined}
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
                                title={`Auto-relocks at ${new Date(src.unlocked_until).toLocaleString()}`}
                              >
                                <UnlockIcon size={9} /> Unlocked until {new Date(src.unlocked_until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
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
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: '#34d399', fontSize: '12px' }}>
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
                            <span className="badge-dot" style={{ background: src.active ? 'var(--success-color)' : '#71717a' }} />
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
                              onClick={() => startEdit(src)}
                              disabled={Boolean(src.is_locked)}
                              title={src.is_locked ? 'Locked — unlock first to edit' : 'Edit source'}
                            >
                              <EditIcon size={12} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              style={{ color: '#f87171' }}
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

        {/* On-Demand Create / Edit Drawer */}
        <SideDrawer
          open={drawerOpen}
          onClose={resetForm}
          title={editingSource ? `Edit "${editingSource.name}"` : 'New Source'}
          subtitle={editingSource ? 'Changes take effect immediately' : 'Create an ingestion endpoint'}
          width="540px"
        >
          <form onSubmit={handleSubmit} className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px', padding: '20px 22px' }}>
            <div className="field">
              <label htmlFor="source-name" className="field-label">Source Name</label>
              <input
                id="source-name"
                type="text"
                className="input mono"
                placeholder="stripe-prod"
                value={name}
                onChange={(e) => setName(e.target.value.toLowerCase())}
                required
              />
              <span className="field-hint">
                Lowercase letters, numbers, and hyphens.
                <br />
                <code className="mono" style={{ color: 'var(--text-secondary)' }}>
                  POST {webhookBaseUrl}/webhook/{name.trim() || 'my-source'}
                </code>
              </span>
            </div>

            <div className="field">
              <label htmlFor="source-notes" className="field-label">
                Notes <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(optional)</span>
              </label>
              <textarea
                id="source-notes"
                className="input"
                rows={3}
                maxLength={4000}
                placeholder="What this source is for, who owns it, or anything the team should know."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="source-provider" className="field-label">Provider</label>
              <select
                id="source-provider"
                className="input"
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
              >
                {PROVIDERS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              <span className="field-hint">{selectedProvider.hint}</span>
            </div>

            <div className="field">
              <label htmlFor="source-secret" className="field-label">
                Signing Secret <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(optional)</span>
              </label>
              <input
                id="source-secret"
                type={showSecret ? 'text' : 'password'}
                className="input mono"
                style={{ fontSize: '12px' }}
                placeholder={
                  editingSource?.has_signing_secret
                    ? 'Leave blank to keep current'
                    : 'Paste secret or generate one'
                }
                value={signingSecret}
                onChange={(e) => {
                  setSigningSecret(e.target.value);
                  if (clearSecret) setClearSecret(false);
                }}
                disabled={clearSecret}
                autoComplete="new-password"
              />
              <div style={{ display: 'flex', gap: '6px', marginTop: '2px' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => setShowSecret((v) => !v)}
                  disabled={clearSecret}
                >
                  {showSecret ? 'Hide' : 'Show'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => {
                    setSigningSecret(generateSecret());
                    setShowSecret(true);
                    setClearSecret(false);
                  }}
                  disabled={clearSecret}
                >
                  Generate
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => handleCopyUrl('form-secret', signingSecret)}
                  disabled={clearSecret || !signingSecret}
                >
                  {copiedId === 'form-secret' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                  {copiedId === 'form-secret' ? 'Copied' : 'Copy'}
                </button>
              </div>
              {editingSource?.has_signing_secret && (
                <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={clearSecret}
                    onChange={(e) => {
                      setClearSecret(e.target.checked);
                      if (e.target.checked) setSigningSecret('');
                    }}
                  />
                  Remove existing secret
                </label>
              )}
              <span className="field-hint">Never returned by the API after saving.</span>
            </div>

            <div className="form-grid-2">
              <div className="field">
                <label htmlFor="source-rl-count" className="field-label">Rate Limit Count</label>
                <input
                  id="source-rl-count"
                  type="number"
                  className="input mono"
                  placeholder="e.g. 100"
                  value={rateLimitCountStr}
                  onChange={(e) => setRateLimitCountStr(e.target.value)}
                  min={1}
                  max={100000}
                />
              </div>
              <div className="field">
                <label htmlFor="source-rl-window" className="field-label">Window (sec)</label>
                <input
                  id="source-rl-window"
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
            <span className="field-hint" style={{ marginTop: '-8px' }}>
              Ingestion cap per source (returns HTTP 429 with <code className="mono">Retry-After</code>). Leave blank for unlimited.
            </span>

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--text-secondary)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={allowGet}
                onChange={(e) => setAllowGet(e.target.checked)}
              />
              Accept <code className="mono">GET</code> requests (construct JSON payload from query params)
            </label>
            <span className="field-hint" style={{ marginTop: '-8px' }}>
              Example: <code className="mono">GET /webhook/{name || 'source'}?event=ping&amp;user.id=42</code> becomes{' '}
              <code className="mono">{'{"event":"ping","user":{"id":"42"}}'}</code>.
            </span>

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--text-secondary)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={active}
                onChange={(e) => setActive(e.target.checked)}
              />
              Active (accept incoming webhooks)
            </label>

            <div style={{ display: 'flex', gap: '8px', paddingTop: '8px' }}>
              <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={isSubmitting}>
                {isSubmitting
                  ? editingSource
                    ? 'Saving...'
                    : 'Creating...'
                  : editingSource
                    ? 'Save Changes'
                    : 'Create Source'}
              </button>
              <button type="button" className="btn btn-secondary" onClick={resetForm} disabled={isSubmitting}>
                Cancel
              </button>
            </div>
          </form>
        </SideDrawer>
    </div>
  );
}
