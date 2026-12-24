import React, { useState, useEffect } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { HelpTooltip } from './HelpTooltip.tsx';
import { SideDrawer } from './SideDrawer.tsx';
import {
  CheckIcon,
  CopyIcon,
  EditIcon,
  KeyIcon,
  RefreshIcon,
  TrashIcon,
  XIcon,
} from './Icons.tsx';

interface AuthTokenSource {
  id: string;
  name: string;
}

interface AuthTokenItem {
  id: string;
  name: string;
  token_prefix: string;
  active: boolean;
  expired: boolean;
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  sources: AuthTokenSource[];
}

interface AuthTokensProps {
  sources: any[];
  onChanged?: () => void;
}

function formatAge(iso: string | null): string {
  if (!iso) return 'Never';
  const diff = Date.now() - Date.parse(iso);
  if (Number.isNaN(diff)) return iso;
  if (diff < 1000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(iso).toLocaleDateString();
}

function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function AuthTokens({ sources, onChanged }: AuthTokensProps) {
  const [tokens, setTokens] = useState<AuthTokenItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<{ name: string; token: string; sampleSource: string } | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Create / Edit Form State (inside SideDrawer)
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingToken, setEditingToken] = useState<AuthTokenItem | null>(null);
  const [name, setName] = useState('');
  const [customToken, setCustomToken] = useState('');
  const [expiresLocal, setExpiresLocal] = useState('');
  const [selectedSourceIds, setSelectedSourceIds] = useState<Set<string>>(() => new Set());
  const [active, setActive] = useState(true);

  const loadTokens = async () => {
    try {
      setLoading(true);
      setTokens(await api.getAuthTokens());
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load auth tokens.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadTokens();
  }, []);

  const resetForm = () => {
    setEditingToken(null);
    setName('');
    setCustomToken('');
    setExpiresLocal('');
    setSelectedSourceIds(new Set());
    setActive(true);
    setDrawerOpen(false);
  };

  const openNew = () => {
    resetForm();
    setDrawerOpen(true);
    setFeedback(null);
  };

  const startEdit = (tok: AuthTokenItem) => {
    setEditingToken(tok);
    setName(tok.name);
    setCustomToken('');
    setExpiresLocal(toLocalInput(tok.expires_at));
    setSelectedSourceIds(new Set(tok.sources.map((s) => s.id)));
    setActive(tok.active);
    setDrawerOpen(true);
    setFeedback(null);
  };

  const toggleSource = (sourceId: string) => {
    setSelectedSourceIds((prev) => {
      const next = new Set(prev);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  };

  const handleCopy = async (key: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } else {
      setFeedback({ type: 'error', message: 'Failed to copy to clipboard.' });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setFeedback({ type: 'error', message: 'Token name is required.' });
      return;
    }

    const expiresAt = expiresLocal ? new Date(expiresLocal).toISOString() : null;
    const sourceIds = [...selectedSourceIds];

    try {
      setSaving(true);
      setFeedback(null);

      if (editingToken) {
        await api.updateAuthToken(editingToken.id, {
          name: name.trim(),
          source_ids: sourceIds,
          expires_at: expiresAt,
          active,
        });
        resetForm();
        await loadTokens();
        onChanged?.();
        setFeedback({ type: 'success', message: 'Auth token updated.' });
      } else {
        const created = await api.createAuthToken({
          name: name.trim(),
          ...(customToken.trim() ? { token: customToken.trim() } : {}),
          source_ids: sourceIds,
          expires_at: expiresAt,
          active,
        });
        const sampleSource = created.sources?.[0]?.name || 'my-source';
        setRevealed({ name: created.name, token: created.token, sampleSource });
        resetForm();
        await loadTokens();
        onChanged?.();
        setFeedback({
          type: 'success',
          message: `Token "${created.name}" created. Copy it now — it will not be shown again.`,
        });
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save auth token.' });
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (tok: AuthTokenItem) => {
    try {
      setFeedback(null);
      await api.updateAuthToken(tok.id, { active: !tok.active });
      await loadTokens();
      onChanged?.();
      setFeedback({
        type: 'success',
        message: !tok.active
          ? `Token "${tok.name}" enabled.`
          : `Token "${tok.name}" disabled (requests using it will return 401).`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to update token status.' });
    }
  };

  const handleRotate = async (tok: AuthTokenItem) => {
    if (!window.confirm(`Rotate "${tok.name}"? The previous secret will immediately stop working.`)) {
      return;
    }
    try {
      setFeedback(null);
      const res = await api.rotateAuthToken(tok.id);
      const sampleSource = res.sources?.[0]?.name || 'my-source';
      setRevealed({ name: res.name, token: res.token, sampleSource });
      await loadTokens();
      onChanged?.();
      setFeedback({
        type: 'success',
        message: `Token "${res.name}" rotated. Copy the new value below now.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to rotate token.' });
    }
  };

  const handleDelete = async (tok: AuthTokenItem) => {
    if (!window.confirm(`Delete token "${tok.name}"? Linked sources will no longer accept it.`)) {
      return;
    }
    try {
      setFeedback(null);
      await api.deleteAuthToken(tok.id);
      if (editingToken?.id === tok.id) resetForm();
      await loadTokens();
      onChanged?.();
      setFeedback({ type: 'success', message: `Deleted token "${tok.name}".` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to delete token.' });
    }
  };

  const sampleUrl = `${(import.meta as any).env.DEV ? 'http://localhost:9090' : window.location.origin}/webhook/${revealed?.sampleSource ?? 'my-source'}`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
      {revealed && (
        <div
          className="banner banner-success"
          style={{ flexDirection: 'column', alignItems: 'stretch', gap: '10px' }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
              <KeyIcon size={14} />
              <strong>Copy token &ldquo;{revealed.name}&rdquo; now</strong> — stored as SHA-256 hash, never shown again.
            </span>
            <button type="button" className="banner-close" onClick={() => setRevealed(null)} aria-label="Dismiss">
              <XIcon size={14} />
            </button>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <code className="code-chip" style={{ fontSize: '12px', padding: '5px 10px', userSelect: 'all' }}>
              {revealed.token}
            </code>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => handleCopy('revealed-tok', revealed.token)}
            >
              {copiedKey === 'revealed-tok' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
              {copiedKey === 'revealed-tok' ? 'Copied' : 'Copy token'}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() =>
                handleCopy(
                  'revealed-curl',
                  `curl -X POST "${sampleUrl}" -H "Authorization: Bearer ${revealed.token}" -H "Content-Type: application/json" -d '{"event":"test"}'`,
                )
              }
            >
              {copiedKey === 'revealed-curl' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
              {copiedKey === 'revealed-curl' ? 'Copied curl' : 'Copy curl'}
            </button>
          </div>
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

      {/* Full-width Tokens Table */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              Source Auth Tokens
              <HelpTooltip
                label="Source Auth Tokens"
                text="Link multiple named tokens to a source (for per-client keys or zero-downtime rotation), or share one token across multiple sources. Pass via Authorization: Bearer <token>, X-API-Key, or X-HookRelay-Token."
              />
            </h2>
            <p className="card-subtitle">
              Sources with 1+ assigned tokens require a valid token (HTTP 401 otherwise)
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="badge badge-neutral mono">{tokens.length} total</span>
            <button type="button" className="btn btn-primary btn-xs" onClick={openNew}>
              + New Token
            </button>
          </div>
        </div>

          <div className="table-wrap">
            <table className="data-table" style={{ minWidth: '640px' }}>
              <thead>
                <tr>
                  <th>Name / Prefix</th>
                  <th>Assigned Sources</th>
                  <th>Status</th>
                  <th>Last Used</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={5}>
                      <div className="empty-state">Loading tokens...</div>
                    </td>
                  </tr>
                ) : tokens.length === 0 ? (
                  <tr>
                    <td colSpan={5}>
                      <div className="empty-state">
                        <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>No auth tokens yet</span>
                        <span style={{ fontSize: '12px' }}>
                          Create a named token on the right and assign it to one or more sources.
                        </span>
                      </div>
                    </td>
                  </tr>
                ) : (
                  tokens.map((tok) => {
                    const isEditing = editingToken?.id === tok.id;
                    const dimmed = !tok.active || tok.expired;
                    return (
                      <tr
                        key={tok.id}
                        className={isEditing ? 'row-editing' : undefined}
                        style={dimmed ? { opacity: 0.65 } : undefined}
                      >
                        <td>
                          <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{tok.name}</div>
                          <div className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
                            {tok.token_prefix}…
                            {tok.expires_at && (
                              <span style={{ marginLeft: '6px', color: tok.expired ? 'var(--error-text)' : 'var(--text-muted)' }}>
                                · {tok.expired ? 'Expired' : `Exp ${new Date(tok.expires_at).toLocaleDateString()}`}
                              </span>
                            )}
                          </div>
                        </td>
                        <td>
                          {tok.sources.length === 0 ? (
                            <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>Unassigned</span>
                          ) : (
                            <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                              {tok.sources.map((s) => (
                                <span key={s.id} className="badge badge-accent mono" style={{ fontSize: '10.5px', padding: '1px 6px' }}>
                                  {s.name}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td>
                          {tok.expired ? (
                            <span className="badge badge-failed">
                              <span className="badge-dot" />
                              Expired
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => handleToggleActive(tok)}
                              className={`toggle-pill ${tok.active ? 'toggle-pill-active' : ''}`}
                              title={tok.active ? 'Click to disable token' : 'Click to enable token'}
                            >
                              <span
                                className="badge-dot"
                                style={{ background: tok.active ? 'var(--success-color)' : 'var(--text-muted)' }}
                              />
                              {tok.active ? 'Enabled' : 'Disabled'}
                            </button>
                          )}
                        </td>
                        <td className="mono" style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
                          {formatAge(tok.last_used_at)}
                        </td>
                        <td>
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '4px' }}>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => startEdit(tok)}
                              title="Edit name & assigned sources"
                            >
                              <EditIcon size={12} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => handleRotate(tok)}
                              title="Rotate secret"
                            >
                              <RefreshIcon size={12} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              style={{ color: 'var(--error-text)' }}
                              onClick={() => handleDelete(tok)}
                              title="Delete token"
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
        title={editingToken ? `Edit "${editingToken.name}"` : 'New Auth Token'}
        subtitle={editingToken ? 'Update source assignments or status' : 'Assign to one or multiple sources'}
        width="540px"
      >
        <form onSubmit={handleSubmit} className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px', padding: '20px 22px' }}>
            <div className="field">
              <label htmlFor="tok-name" className="field-label">Token Name</label>
              <input
                id="tok-name"
                type="text"
                className="input"
                placeholder="e.g. mobile-app-prod"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>

            {!editingToken && (
              <div className="field">
                <label htmlFor="tok-custom" className="field-label">
                  Custom Secret <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(optional)</span>
                </label>
                <input
                  id="tok-custom"
                  type="password"
                  className="input mono"
                  style={{ fontSize: '12px' }}
                  placeholder="Leave blank to auto-generate (hdt_...)"
                  value={customToken}
                  onChange={(e) => setCustomToken(e.target.value)}
                  minLength={16}
                  autoComplete="new-password"
                />
                <span className="field-hint">Min 16 characters. Stored only as SHA-256 hash.</span>
              </div>
            )}

            <div className="field">
              <label htmlFor="tok-expires" className="field-label">
                Expires At <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(optional)</span>
              </label>
              <input
                id="tok-expires"
                type="datetime-local"
                className="input mono"
                style={{ fontSize: '11.5px' }}
                value={expiresLocal}
                onChange={(e) => setExpiresLocal(e.target.value)}
              />
            </div>

            <div className="field">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label className="field-label">
                  Assigned Sources ({selectedSourceIds.size})
                </label>
                {sources.length > 0 && (
                  <div style={{ display: 'flex', gap: '4px' }}>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      onClick={() => setSelectedSourceIds(new Set(sources.map((s) => s.id)))}
                    >
                      All
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      onClick={() => setSelectedSourceIds(new Set())}
                    >
                      None
                    </button>
                  </div>
                )}
              </div>

              {sources.length === 0 ? (
                <span className="field-hint">Create a source first to assign this token.</span>
              ) : (
                <div
                  style={{
                    maxHeight: '180px',
                    overflowY: 'auto',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                    padding: '8px 10px',
                    background: 'var(--surface-2)',
                    border: '1px solid var(--border-color)',
                    borderRadius: 'var(--radius-sm)',
                  }}
                >
                  {sources.map((src) => (
                    <label
                      key={src.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        fontSize: '12.5px',
                        cursor: 'pointer',
                        padding: '2px 0',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={selectedSourceIds.has(src.id)}
                        onChange={() => toggleSource(src.id)}
                      />
                      <span className="mono" style={{ fontSize: '12px' }}>{src.name}</span>
                      <span style={{ fontSize: '11px', color: 'var(--text-muted)', marginLeft: 'auto' }}>
                        {src.provider}
                      </span>
                    </label>
                  ))}
                </div>
              )}
              <span className="field-hint">
                Select multiple sources to share this token across them.
              </span>
            </div>

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={active}
                onChange={(e) => setActive(e.target.checked)}
              />
              Enabled (accept requests that present this token)
            </label>

            <div style={{ display: 'flex', gap: '8px', paddingTop: '8px' }}>
              <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={saving}>
                {saving ? 'Saving...' : editingToken ? 'Save Changes' : 'Create Token'}
              </button>
              <button type="button" className="btn btn-secondary" onClick={resetForm} disabled={saving}>
                Cancel
              </button>
            </div>
          </form>
      </SideDrawer>
    </div>
  );
}
