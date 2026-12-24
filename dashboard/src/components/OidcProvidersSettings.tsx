import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { SideDrawer } from './SideDrawer.tsx';
import { CheckIcon, CopyIcon, EditIcon, SendIcon, TrashIcon, XIcon } from './Icons.tsx';

interface OidcProvider {
  id: string;
  slug: string;
  name: string;
  provider_type: string;
  issuer_url: string;
  client_id: string;
  has_client_secret: boolean;
  scopes: string;
  default_role: 'operator' | 'admin';
  admin_claim: string | null;
  admin_claim_value: string | null;
  auto_create_users: boolean;
  enabled: boolean;
  callback_url: string;
}

const PRESETS: {
  id: string;
  label: string;
  defaultSlug: string;
  defaultName: string;
  issuerPlaceholder: string;
  scopes: string;
  adminClaim: string;
  adminClaimPlaceholder: string;
  note: string;
}[] = [
  {
    id: 'zitadel',
    label: 'Zitadel',
    defaultSlug: 'zitadel',
    defaultName: 'Zitadel',
    issuerPlaceholder: 'https://auth.example.com',
    scopes: 'openid profile email urn:zitadel:iam:org:project:roles',
    adminClaim: 'urn:zitadel:iam:org:project:roles',
    adminClaimPlaceholder: 'hookrelay-admin',
    note: 'Supports both Confidential (Client Secret) and Public PKCE apps. Role map claim works automatically.',
  },
  {
    id: 'authentik',
    label: 'Authentik',
    defaultSlug: 'authentik',
    defaultName: 'Authentik',
    issuerPlaceholder: 'https://authentik.example.com/application/o/hookrelay/',
    scopes: 'openid profile email',
    adminClaim: 'groups',
    adminClaimPlaceholder: 'hookrelay-admins',
    note: 'Use the OpenID Provider Issuer URL shown in Authentik.',
  },
  {
    id: 'keycloak',
    label: 'Keycloak',
    defaultSlug: 'keycloak',
    defaultName: 'Keycloak',
    issuerPlaceholder: 'https://keycloak.example.com/realms/main',
    scopes: 'openid profile email',
    adminClaim: 'realm_access.roles',
    adminClaimPlaceholder: 'hookrelay-admin',
    note: 'Supports nested role paths like realm_access.roles.',
  },
  {
    id: 'google',
    label: 'Google',
    defaultSlug: 'google',
    defaultName: 'Google',
    issuerPlaceholder: 'https://accounts.google.com',
    scopes: 'openid profile email',
    adminClaim: 'hd',
    adminClaimPlaceholder: 'example.com',
    note: 'Create an OAuth 2.0 Web Client in Google Cloud Console and add the redirect URI below.',
  },
  {
    id: 'microsoft',
    label: 'Microsoft Entra ID',
    defaultSlug: 'microsoft',
    defaultName: 'Microsoft',
    issuerPlaceholder: 'https://login.microsoftonline.com/<TENANT_ID>/v2.0',
    scopes: 'openid profile email',
    adminClaim: 'roles',
    adminClaimPlaceholder: 'hookrelay.admin',
    note: 'Replace <TENANT_ID> with your Entra directory tenant ID.',
  },
  {
    id: 'okta',
    label: 'Okta',
    defaultSlug: 'okta',
    defaultName: 'Okta',
    issuerPlaceholder: 'https://your-org.okta.com/oauth2/default',
    scopes: 'openid profile email',
    adminClaim: 'groups',
    adminClaimPlaceholder: 'hookrelay-admin',
    note: 'Standard Okta OIDC authorization server.',
  },
  {
    id: 'auth0',
    label: 'Auth0',
    defaultSlug: 'auth0',
    defaultName: 'Auth0',
    issuerPlaceholder: 'https://your-tenant.us.auth0.com/',
    scopes: 'openid profile email',
    adminClaim: 'https://hookrelay.example.com/roles',
    adminClaimPlaceholder: 'admin',
    note: 'Add a custom Action in Auth0 if mapping admin roles.',
  },
  {
    id: 'gitlab',
    label: 'GitLab',
    defaultSlug: 'gitlab',
    defaultName: 'GitLab',
    issuerPlaceholder: 'https://gitlab.com',
    scopes: 'openid profile email',
    adminClaim: 'groups',
    adminClaimPlaceholder: 'your-org/admins',
    note: 'Create an OAuth application with openid, profile, and email scopes.',
  },
  {
    id: 'oidc',
    label: 'Generic OIDC',
    defaultSlug: 'sso',
    defaultName: 'SSO',
    issuerPlaceholder: 'https://idp.example.com',
    scopes: 'openid profile email',
    adminClaim: 'groups',
    adminClaimPlaceholder: 'admin',
    note: 'Works with Authelia, Pocket ID, KanIDM, Casdoor, AWS Cognito, and any OpenID Connect provider.',
  },
];

export function OidcProvidersSettings() {
  const [providers, setProviders] = useState<OidcProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);

  // Drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editing, setEditing] = useState<OidcProvider | null>(null);
  const [providerType, setProviderType] = useState('zitadel');
  const [slug, setSlug] = useState('zitadel');
  const [name, setName] = useState('Zitadel');
  const [issuerUrl, setIssuerUrl] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [clearSecret, setClearSecret] = useState(false);
  const [scopes, setScopes] = useState('openid profile email urn:zitadel:iam:org:project:roles');
  const [defaultRole, setDefaultRole] = useState<'operator' | 'admin'>('operator');
  const [adminClaim, setAdminClaim] = useState('urn:zitadel:iam:org:project:roles');
  const [adminClaimValue, setAdminClaimValue] = useState('');
  const [autoCreateUsers, setAutoCreateUsers] = useState(true);
  const [enabled, setEnabled] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const load = async () => {
    try {
      setLoading(true);
      const res = await api.getOidcProviders();
      setProviders(Array.isArray(res?.providers) ? res.providers : []);
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load SSO providers.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const applyPreset = (id: string) => {
    const preset = PRESETS.find((p) => p.id === id) ?? PRESETS[0];
    setProviderType(preset.id);
    if (!editing) {
      setSlug(preset.defaultSlug);
      setName(preset.defaultName);
      setScopes(preset.scopes);
      setAdminClaim(preset.adminClaim);
      if (id === 'google') setIssuerUrl('https://accounts.google.com');
      else if (id === 'gitlab') setIssuerUrl('https://gitlab.com');
      else setIssuerUrl('');
    }
  };

  const openCreate = () => {
    setEditing(null);
    applyPreset('zitadel');
    setClientId('');
    setClientSecret('');
    setClearSecret(false);
    setDefaultRole('operator');
    setAdminClaimValue('');
    setAutoCreateUsers(true);
    setEnabled(true);
    setDrawerOpen(true);
    setFeedback(null);
  };

  const openEdit = (p: OidcProvider) => {
    setEditing(p);
    setProviderType(p.provider_type);
    setSlug(p.slug);
    setName(p.name);
    setIssuerUrl(p.issuer_url);
    setClientId(p.client_id);
    setClientSecret('');
    setClearSecret(false);
    setScopes(p.scopes);
    setDefaultRole(p.default_role);
    setAdminClaim(p.admin_claim || '');
    setAdminClaimValue(p.admin_claim_value || '');
    setAutoCreateUsers(p.auto_create_users);
    setEnabled(p.enabled);
    setDrawerOpen(true);
    setFeedback(null);
  };

  const activePreset = PRESETS.find((p) => p.id === providerType) ?? PRESETS[0];
  const previewCallbackUrl = `${window.location.origin}/api/auth/oidc/${encodeURIComponent(slug || 'sso')}/callback`;

  const handleCopy = async (id: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSubmitting(true);
      setFeedback(null);
      const payload: Record<string, any> = {
        name: name.trim(),
        provider_type: providerType,
        issuer_url: issuerUrl.trim(),
        client_id: clientId.trim(),
        scopes: scopes.trim() || 'openid profile email',
        default_role: defaultRole,
        admin_claim: adminClaim.trim() || null,
        admin_claim_value: adminClaimValue.trim() || null,
        auto_create_users: autoCreateUsers,
        enabled,
      };
      if (editing) {
        if (clearSecret) payload.client_secret = null;
        else if (clientSecret.trim()) payload.client_secret = clientSecret.trim();
        await api.updateOidcProvider(editing.id, payload);
        setFeedback({ type: 'success', message: `Updated SSO provider "${name.trim()}".` });
      } else {
        payload.slug = slug.trim().toLowerCase();
        payload.client_secret = clientSecret.trim() || null;
        await api.createOidcProvider(payload);
        setFeedback({ type: 'success', message: `Added SSO provider "${name.trim()}".` });
      }
      setDrawerOpen(false);
      await load();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save SSO provider.' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleEnabled = async (p: OidcProvider) => {
    try {
      await api.updateOidcProvider(p.id, { enabled: !p.enabled });
      await load();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to update provider.' });
    }
  };

  const handleTest = async (p: OidcProvider) => {
    try {
      setTestingId(p.id);
      setFeedback(null);
      const res = await api.testOidcProvider(p.id);
      setFeedback({
        type: 'success',
        message: `Discovery OK for "${p.name}" (${res.latency_ms}ms) — issuer: ${res.issuer}`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Discovery failed for "${p.name}": ${err.message}` });
    } finally {
      setTestingId(null);
    }
  };

  const handleDelete = async (p: OidcProvider) => {
    if (!window.confirm(`Delete SSO provider "${p.name}"? Linked users will lose SSO sign-in via this provider.`)) {
      return;
    }
    try {
      await api.deleteOidcProvider(p.id);
      setFeedback({ type: 'success', message: `Deleted SSO provider "${p.name}".` });
      await load();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to delete provider.' });
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">SSO / OpenID Connect Providers</h2>
            <p className="card-subtitle">
              Standard <code className="mono">openid-client</code> (PKCE S256) login supporting Zitadel, Authentik, Keycloak, Google, Microsoft Entra ID, Okta, Auth0, GitLab, and generic OIDC.
            </p>
          </div>
          <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>
            + Add Provider
          </button>
        </div>

        <div className="table-wrap">
          {loading ? (
            <div className="empty-state">Loading SSO providers...</div>
          ) : providers.length === 0 ? (
            <div className="empty-state">
              No SSO providers configured yet. Click <strong>+ Add Provider</strong> to connect Zitadel or any OpenID Connect provider.
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Issuer &amp; Callback URI</th>
                  <th>Role Mapping</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {providers.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{p.name}</div>
                      <div className="field-hint mono">{p.provider_type} · /{p.slug}</div>
                    </td>
                    <td>
                      <div className="mono" style={{ fontSize: '12px', wordBreak: 'break-all' }}>{p.issuer_url}</div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '4px' }}>
                        <code className="field-hint mono" style={{ fontSize: '11px', wordBreak: 'break-all' }}>{p.callback_url}</code>
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs"
                          onClick={() => handleCopy(p.id, p.callback_url)}
                          title="Copy callback URI"
                        >
                          {copiedId === p.id ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                        </button>
                      </div>
                    </td>
                    <td style={{ fontSize: '12px' }}>
                      <div>Default: <span className="badge badge-neutral">{p.default_role}</span></div>
                      {p.admin_claim && p.admin_claim_value && (
                        <div className="field-hint mono" style={{ marginTop: '3px' }}>
                          {p.admin_claim} = {p.admin_claim_value} → admin
                        </div>
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        className={`badge ${p.enabled ? 'badge-success' : 'badge-failed'}`}
                        style={{ cursor: 'pointer' }}
                        onClick={() => handleToggleEnabled(p)}
                      >
                        <span className="badge-dot" />
                        {p.enabled ? 'Enabled' : 'Disabled'}
                      </button>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: '6px' }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => handleTest(p)}
                          disabled={testingId === p.id}
                          title="Test OIDC Discovery"
                        >
                          <SendIcon size={11} /> {testingId === p.id ? 'Testing...' : 'Test'}
                        </button>
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => openEdit(p)} title="Edit">
                          <EditIcon size={12} />
                        </button>
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleDelete(p)} title="Delete" style={{ color: 'var(--error-text)' }}>
                          <TrashIcon size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <SideDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={editing ? `Edit "${editing.name}"` : 'Add SSO / OIDC Provider'}
        subtitle="Uses OpenID Connect Authorization Code + PKCE (S256)"
        width="560px"
      >
        <form onSubmit={handleSave} style={{ padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: '15px' }}>
          <div className="field">
            <label htmlFor="oidc-type" className="field-label">Provider Preset</label>
            <select
              id="oidc-type"
              className="input"
              value={providerType}
              onChange={(e) => applyPreset(e.target.value)}
              disabled={submitting}
            >
              {PRESETS.map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </select>
            <span className="field-hint">{activePreset.note}</span>
          </div>

          <div className="form-grid-2" style={{ gap: '12px' }}>
            <div className="field">
              <label htmlFor="oidc-name" className="field-label">Button Display Name</label>
              <input
                id="oidc-name"
                type="text"
                className="input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                disabled={submitting}
              />
            </div>

            <div className="field">
              <label htmlFor="oidc-slug" className="field-label">URL Slug</label>
              <input
                id="oidc-slug"
                type="text"
                className="input mono"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                required
                disabled={Boolean(editing) || submitting}
              />
            </div>
          </div>

          <div className="field">
            <span className="field-label">Redirect / Callback URI (register this in your IdP)</span>
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <input type="text" className="input mono" style={{ fontSize: '12px' }} value={previewCallbackUrl} readOnly />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleCopy('drawer-cb', previewCallbackUrl)}
              >
                {copiedId === 'drawer-cb' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
              </button>
            </div>
          </div>

          <div className="field">
            <label htmlFor="oidc-issuer" className="field-label">Issuer URL</label>
            <input
              id="oidc-issuer"
              type="url"
              className="input mono"
              value={issuerUrl}
              onChange={(e) => setIssuerUrl(e.target.value)}
              placeholder={activePreset.issuerPlaceholder}
              required
              disabled={submitting}
            />
          </div>

          <div className="form-grid-2" style={{ gap: '12px' }}>
            <div className="field">
              <label htmlFor="oidc-client-id" className="field-label">Client ID</label>
              <input
                id="oidc-client-id"
                type="text"
                className="input mono"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                required
                disabled={submitting}
              />
            </div>
            <div className="field">
              <label htmlFor="oidc-secret" className="field-label">Client Secret (optional for PKCE)</label>
              <input
                id="oidc-secret"
                type="password"
                className="input mono"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder={editing?.has_client_secret ? '•••• (leave blank to keep)' : 'Leave blank for public PKCE'}
                disabled={submitting || clearSecret}
              />
              {editing?.has_client_secret && (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', marginTop: '4px' }}>
                  <input type="checkbox" checked={clearSecret} onChange={(e) => setClearSecret(e.target.checked)} />
                  Remove stored secret (switch to public PKCE)
                </label>
              )}
            </div>
          </div>

          <div className="field">
            <label htmlFor="oidc-scopes" className="field-label">Scopes</label>
            <input
              id="oidc-scopes"
              type="text"
              className="input mono"
              value={scopes}
              onChange={(e) => setScopes(e.target.value)}
              required
              disabled={submitting}
            />
          </div>

          <div className="form-grid-2" style={{ gap: '12px' }}>
            <div className="field">
              <label htmlFor="oidc-default-role" className="field-label">Default Role</label>
              <select
                id="oidc-default-role"
                className="input"
                value={defaultRole}
                onChange={(e) => setDefaultRole(e.target.value as 'operator' | 'admin')}
                disabled={submitting}
              >
                <option value="operator">operator (recommended)</option>
                <option value="admin">admin</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="oidc-admin-claim" className="field-label">Admin Claim Name (optional)</label>
              <input
                id="oidc-admin-claim"
                type="text"
                className="input mono"
                value={adminClaim}
                onChange={(e) => setAdminClaim(e.target.value)}
                placeholder={activePreset.adminClaim}
                disabled={submitting}
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor="oidc-admin-value" className="field-label">Admin Claim Value (optional)</label>
            <input
              id="oidc-admin-value"
              type="text"
              className="input mono"
              value={adminClaimValue}
              onChange={(e) => setAdminClaimValue(e.target.value)}
              placeholder={activePreset.adminClaimPlaceholder}
              disabled={submitting}
            />
            <span className="field-hint">Users matching this claim value receive the <code className="mono">admin</code> role (otherwise Default Role).</span>
          </div>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
            <input type="checkbox" checked={autoCreateUsers} onChange={(e) => setAutoCreateUsers(e.target.checked)} disabled={submitting} />
            Auto-create local user accounts on first SSO login
          </label>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} disabled={submitting} />
            Enabled (show on Sign In page)
          </label>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '6px' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDrawerOpen(false)} disabled={submitting}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={submitting}>
              {submitting ? 'Saving...' : editing ? 'Save Changes' : 'Add Provider'}
            </button>
          </div>
        </form>
      </SideDrawer>
    </div>
  );
}
