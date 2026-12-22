import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { ArrowLeftIcon, CheckIcon, CopyIcon, XIcon } from './Icons.tsx';
import type { SourceItem } from './SourceList.tsx';

interface SourceFormProps {
  sourceId: string | null;
  onBack: () => void;
  onSaved: () => void;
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

export function SourceForm({ sourceId, onBack, onSaved }: SourceFormProps) {
  const isEdit = Boolean(sourceId);
  const [loading, setLoading] = useState(isEdit);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editingSource, setEditingSource] = useState<SourceItem | null>(null);
  const [locked, setLocked] = useState(false);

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
  const [copied, setCopied] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const webhookBaseUrl = getWebhookBaseUrl();
  const selectedProvider = PROVIDERS.find((p) => p.value === provider) ?? PROVIDERS[0];

  useEffect(() => {
    let cancelled = false;
    if (!sourceId) {
      setLoading(false);
      return;
    }

    const load = async () => {
      try {
        const sources = await api.getSources();
        const source = (Array.isArray(sources) ? sources : []).find((row: SourceItem) => row.id === sourceId);
        if (cancelled) return;
        if (!source) {
          setLoadError('Source not found.');
          setLoading(false);
          return;
        }
        setEditingSource(source);
        setLocked(Boolean(source.is_locked));
        setName(source.name);
        setNotes(source.notes || '');
        setProvider(source.provider);
        setRateLimitCountStr(source.rate_limit_count ? String(source.rate_limit_count) : '');
        setRateLimitWindowStr(source.rate_limit_window_sec ? String(source.rate_limit_window_sec) : '');
        setAllowGet(Boolean(source.allow_get));
        setActive(source.active === 1);
      } catch (err: any) {
        if (!cancelled) setLoadError(err.message || 'Failed to load source');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [sourceId]);

  const handleCopySecret = async () => {
    const ok = await copyToClipboard(signingSecret);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } else {
      setFeedback({ type: 'error', message: 'Could not copy to clipboard. Please select and copy manually.' });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (locked) return;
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

        await api.updateSource(editingSource.id, payload);
      } else {
        await api.createSource({
          name: trimmedName,
          notes: notes.trim() || null,
          provider,
          signing_secret: signingSecret.length > 0 ? signingSecret : null,
          rate_limit_count,
          rate_limit_window_sec,
          allow_get: allowGet,
          active,
        });
      }
      onSaved();
      onBack();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save source.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  if (loading) {
    return <div style={{ color: 'var(--text-secondary)' }}>{isEdit ? 'Loading source...' : 'Loading source form...'}</div>;
  }

  if (loadError) {
    return (
      <div className="card">
        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px', alignItems: 'flex-start' }}>
          <div style={{ color: '#f87171' }}>{loadError}</div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
            <ArrowLeftIcon size={13} /> Back to Sources
          </button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
          <ArrowLeftIcon size={13} /> Back to Sources
        </button>
      </div>

      {locked && (
        <div className="banner banner-error">This source is locked. An admin must temporarily unlock it before it can be edited.</div>
      )}

      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      <div className="split-layout-even">
        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Identity</h2>
              <p className="card-subtitle">Name, notes, and the webhook URL this source receives</p>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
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
                disabled={locked}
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
                disabled={locked}
              />
            </div>

            <div className="field">
              <label htmlFor="source-provider" className="field-label">Provider</label>
              <select
                id="source-provider"
                className="input"
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
                disabled={locked}
              >
                {PROVIDERS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              <span className="field-hint">{selectedProvider.hint}</span>
            </div>
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Security and limits</h2>
              <p className="card-subtitle">Signing, ingestion rate, and request method</p>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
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
                disabled={locked || clearSecret}
                autoComplete="new-password"
              />
              <div style={{ display: 'flex', gap: '6px', marginTop: '2px' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => setShowSecret((v) => !v)}
                  disabled={locked || clearSecret}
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
                  disabled={locked || clearSecret}
                >
                  Generate
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => void handleCopySecret()}
                  disabled={locked || clearSecret || !signingSecret}
                >
                  {copied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
              {editingSource?.has_signing_secret && (
                <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px', cursor: locked ? 'default' : 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={clearSecret}
                    disabled={locked}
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
                  disabled={locked}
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
                  disabled={locked}
                />
              </div>
            </div>
            <span className="field-hint">
              Ingestion cap per source (returns HTTP 429 with <code className="mono">Retry-After</code>). Leave blank for unlimited.
            </span>

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--text-secondary)', cursor: locked ? 'default' : 'pointer' }}>
              <input
                type="checkbox"
                checked={allowGet}
                disabled={locked}
                onChange={(e) => setAllowGet(e.target.checked)}
              />
              Accept <code className="mono">GET</code> requests (construct JSON payload from query params)
            </label>
            <span className="field-hint">
              Example: <code className="mono">GET /webhook/{name || 'source'}?event=ping&amp;user.id=42</code> becomes{' '}
              <code className="mono">{'{"event":"ping","user":{"id":"42"}}'}</code>.
            </span>

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--text-secondary)', cursor: locked ? 'default' : 'pointer' }}>
              <input
                type="checkbox"
                checked={active}
                disabled={locked}
                onChange={(e) => setActive(e.target.checked)}
              />
              Enabled (accept incoming webhooks)
            </label>
          </div>
        </section>
      </div>

      <div style={{ display: 'flex', gap: '8px' }}>
        <button type="submit" className="btn btn-primary" disabled={isSubmitting || locked}>
          {isSubmitting ? (isEdit ? 'Saving...' : 'Creating...') : isEdit ? 'Save Changes' : 'Create Source'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onBack} disabled={isSubmitting}>
          Cancel
        </button>
      </div>
    </form>
  );
}
