import React, { useState, useEffect } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';

export interface SourceItem {
  id: string;
  name: string;
  provider: string;
  has_signing_secret: boolean;
  active: number;
  created_at: string;
  endpoint_count: number;
  event_count: number;
  webhook_path: string;
}

interface SourceListProps {
  onSourcesChange: () => void;
}

const PROVIDERS = [
  {
    value: 'generic',
    label: 'Generic (HMAC-SHA256)',
    hint: 'Verifies X-Webhook-Signature or X-Signature header (HMAC-SHA256 hex).',
  },
  {
    value: 'stripe',
    label: 'Stripe',
    hint: 'Verifies Stripe-Signature header (HMAC-SHA256 with 5-minute timestamp tolerance).',
  },
  {
    value: 'github',
    label: 'GitHub',
    hint: 'Verifies X-Hub-Signature-256 header (sha256= HMAC-SHA256 hex).',
  },
  {
    value: 'twilio',
    label: 'Twilio',
    hint: 'Verifies X-Twilio-Signature header (HMAC-SHA1).',
  },
  {
    value: 'shopify',
    label: 'Shopify',
    hint: 'Verifies X-Shopify-Hmac-Sha256 header (HMAC-SHA256 Base64).',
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

export function SourceList({ onSourcesChange }: SourceListProps) {
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string; webhookUrl?: string } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Form State (shared between Create and Edit)
  const [editingSource, setEditingSource] = useState<SourceItem | null>(null);
  const [name, setName] = useState('');
  const [provider, setProvider] = useState('generic');
  const [signingSecret, setSigningSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [clearSecret, setClearSecret] = useState(false);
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
    setProvider('generic');
    setSigningSecret('');
    setShowSecret(false);
    setClearSecret(false);
    setActive(true);
  };

  const startEdit = (source: SourceItem) => {
    setEditingSource(source);
    setName(source.name);
    setProvider(source.provider);
    setSigningSecret('');
    setShowSecret(false);
    setClearSecret(false);
    setActive(source.active === 1);
    setFeedback(null);
  };

  const handleCopyUrl = async (id: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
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
        message: 'Source name must contain only lowercase letters, numbers, and hyphens (e.g. stripe-prod).',
      });
      return;
    }

    try {
      setIsSubmitting(true);
      setFeedback(null);

      if (editingSource) {
        const payload: {
          name: string;
          provider: string;
          signing_secret?: string | null;
          active: boolean;
        } = {
          name: trimmedName,
          provider,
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
          provider,
          signing_secret: signingSecret.length > 0 ? signingSecret : null,
          active,
        });
        resetForm();
        await fetchSources();
        onSourcesChange();
        setFeedback({
          type: 'success',
          message: `Source "${created.name}" created. It is ready to receive webhooks immediately.`,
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
    try {
      setFeedback(null);
      await api.updateSource(source.id, { active: source.active !== 1 });
      await fetchSources();
      onSourcesChange();
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Failed to update status: ${err.message}` });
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
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <span style={{ fontSize: '14px', color: feedback.type === 'success' ? 'var(--success-color)' : 'var(--error-color)' }}>
              {feedback.message}
            </span>
            {feedback.webhookUrl && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <code style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', color: 'var(--text-primary)' }}>
                  POST {feedback.webhookUrl}
                </code>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: '2px 8px', fontSize: '11px' }}
                  onClick={() => handleCopyUrl('feedback', feedback.webhookUrl!)}
                >
                  {copiedId === 'feedback' ? 'Copied!' : 'Copy URL'}
                </button>
              </div>
            )}
          </div>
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

      {/* Sources Table */}
      <div className="glass" style={{ padding: '24px', borderRadius: '12px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
          <div>
            <h2 style={{ fontSize: '18px', fontWeight: 600 }}>Webhook Sources</h2>
            <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '4px' }}>
              Create and manage ingestion sources directly in SQLite — no YAML editing or restart required.
            </p>
          </div>
          <span style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
            Total: {sources.length}
          </span>
        </div>

        {error && <div style={{ color: 'var(--error-color)', marginBottom: '16px' }}>{error}</div>}

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', minWidth: '760px' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--border-color)', color: 'var(--text-secondary)', fontSize: '13px' }}>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Source / Ingestion URL</th>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Provider</th>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Signature</th>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Usage</th>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Status</th>
                <th style={{ padding: '12px 16px', fontWeight: 500 }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {sources.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ padding: '40px 16px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    No webhook sources configured yet. Use the form below to create your first source.
                  </td>
                </tr>
              ) : (
                sources.map((src) => {
                  const fullUrl = `${webhookBaseUrl}${src.webhook_path}`;
                  return (
                    <tr key={src.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.03)', fontSize: '14px' }}>
                      <td style={{ padding: '16px' }}>
                        <div style={{ fontWeight: 600 }}>{src.name}</div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px' }}>
                          <code
                            style={{
                              fontFamily: 'var(--font-mono)',
                              fontSize: '12px',
                              color: 'var(--text-muted)',
                            }}
                          >
                            POST {src.webhook_path}
                          </code>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '2px 8px', fontSize: '11px' }}
                            onClick={() => handleCopyUrl(src.id, fullUrl)}
                          >
                            {copiedId === src.id ? 'Copied!' : 'Copy'}
                          </button>
                        </div>
                      </td>
                      <td style={{ padding: '16px' }}>
                        <span
                          style={{
                            background: 'rgba(59, 130, 246, 0.1)',
                            color: 'var(--accent-color)',
                            padding: '2px 8px',
                            borderRadius: '4px',
                            fontSize: '12px',
                            border: '1px solid rgba(59, 130, 246, 0.2)',
                            textTransform: 'capitalize',
                          }}
                        >
                          {src.provider}
                        </span>
                      </td>
                      <td style={{ padding: '16px', fontSize: '13px' }}>
                        {src.has_signing_secret ? (
                          <span style={{ color: 'var(--success-color)' }}>Protected</span>
                        ) : (
                          <span style={{ color: 'var(--text-muted)' }}>None</span>
                        )}
                      </td>
                      <td style={{ padding: '16px', fontSize: '12px', color: 'var(--text-secondary)' }}>
                        <div>{src.event_count} event{src.event_count === 1 ? '' : 's'}</div>
                        <div style={{ color: 'var(--text-muted)', marginTop: '2px' }}>
                          {src.endpoint_count} endpoint{src.endpoint_count === 1 ? '' : 's'}
                        </div>
                      </td>
                      <td style={{ padding: '16px' }}>
                        <button
                          type="button"
                          onClick={() => handleToggleActive(src)}
                          style={{
                            background: src.active ? 'rgba(16, 185, 129, 0.1)' : 'rgba(255, 255, 255, 0.05)',
                            border: '1px solid',
                            borderColor: src.active ? 'rgba(16, 185, 129, 0.2)' : 'var(--border-color)',
                            color: src.active ? 'var(--success-color)' : 'var(--text-secondary)',
                            padding: '4px 10px',
                            borderRadius: '6px',
                            cursor: 'pointer',
                            fontSize: '12px',
                          }}
                        >
                          {src.active ? 'Active' : 'Inactive'}
                        </button>
                      </td>
                      <td style={{ padding: '16px' }}>
                        <div style={{ display: 'flex', gap: '8px' }}>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: '4px 10px', fontSize: '12px' }}
                            onClick={() => startEdit(src)}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger"
                            style={{ padding: '4px 10px', fontSize: '12px' }}
                            onClick={() => handleDelete(src)}
                          >
                            Delete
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

      {/* Create / Edit Source Form */}
      <div className="glass" style={{ padding: '24px', borderRadius: '12px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
          <h3 style={{ fontSize: '16px', fontWeight: 600 }}>
            {editingSource ? `Edit Source: ${editingSource.name}` : 'Create Source'}
          </h3>
          {editingSource && (
            <button type="button" className="btn btn-secondary" style={{ padding: '4px 12px', fontSize: '12px' }} onClick={resetForm}>
              Cancel Edit
            </button>
          )}
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '16px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="source-name" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Source Name
              </label>
              <input
                id="source-name"
                type="text"
                className="input"
                placeholder="stripe-prod"
                value={name}
                onChange={(e) => setName(e.target.value.toLowerCase())}
                required
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                Lowercase letters, numbers, and hyphens only. URL:{' '}
                <code style={{ fontFamily: 'var(--font-mono)' }}>
                  {webhookBaseUrl}/webhook/{name.trim() || 'my-source'}
                </code>
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="source-provider" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Provider
              </label>
              <select
                id="source-provider"
                className="input"
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
                style={{ cursor: 'pointer' }}
              >
                {PROVIDERS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                {selectedProvider.hint}
              </span>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label htmlFor="source-secret" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
              Signing Secret <span style={{ color: 'var(--text-muted)' }}>(optional)</span>
            </label>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <input
                id="source-secret"
                type={showSecret ? 'text' : 'password'}
                className="input"
                placeholder={
                  editingSource?.has_signing_secret
                    ? 'Leave blank to keep existing secret'
                    : 'Enter provider signing secret or generate one'
                }
                value={signingSecret}
                onChange={(e) => {
                  setSigningSecret(e.target.value);
                  if (clearSecret) setClearSecret(false);
                }}
                disabled={clearSecret}
                autoComplete="new-password"
                style={{ flex: 1, minWidth: '240px', fontFamily: 'var(--font-mono)', fontSize: '13px', opacity: clearSecret ? 0.5 : 1 }}
              />
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowSecret((v) => !v)}
                disabled={clearSecret}
                style={{ fontSize: '12px' }}
              >
                {showSecret ? 'Hide' : 'Show'}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setSigningSecret(generateSecret());
                  setShowSecret(true);
                  setClearSecret(false);
                }}
                disabled={clearSecret}
                style={{ fontSize: '12px' }}
              >
                Generate
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => handleCopyUrl('form-secret', signingSecret)}
                disabled={clearSecret || !signingSecret}
                style={{ fontSize: '12px', opacity: clearSecret || !signingSecret ? 0.5 : 1 }}
              >
                {copiedId === 'form-secret' ? 'Copied!' : 'Copy'}
              </button>
            </div>
            {editingSource?.has_signing_secret && (
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={clearSecret}
                  onChange={(e) => {
                    setClearSecret(e.target.checked);
                    if (e.target.checked) setSigningSecret('');
                  }}
                />
                Remove existing signing secret (disable signature verification)
              </label>
            )}
            <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
              Stored in SQLite and never returned by the API. Leave blank to accept unsigned webhooks.
            </span>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--text-secondary)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={active}
              onChange={(e) => setActive(e.target.checked)}
            />
            Active (accept incoming webhooks on this source)
          </label>

          <div style={{ display: 'flex', gap: '10px', marginTop: '8px' }}>
            <button type="submit" className="btn btn-primary" disabled={isSubmitting}>
              {isSubmitting
                ? editingSource
                  ? 'Saving...'
                  : 'Creating...'
                : editingSource
                  ? 'Save Changes'
                  : 'Create Source'}
            </button>
            {editingSource && (
              <button type="button" className="btn btn-secondary" onClick={resetForm} disabled={isSubmitting}>
                Cancel
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
