import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import { GITHUB_REPO_URL } from '../utils/project.ts';
import { AlertTriangleIcon, KeyIcon, ShieldCheckIcon } from './Icons.tsx';
import { ThemeSelector } from './ThemeSelector.tsx';

interface PublicOidcProvider {
  id: string;
  slug: string;
  name: string;
  provider_type: string;
}

interface LoginPageProps {
  onSuccess: (user: any) => void;
}

const PROVIDER_BADGE_LABELS: Record<string, string> = {
  zitadel: 'Zitadel',
  authentik: 'Authentik',
  keycloak: 'Keycloak',
  google: 'Google',
  microsoft: 'Microsoft',
  okta: 'Okta',
  auth0: 'Auth0',
  gitlab: 'GitLab',
  oidc: 'OIDC',
};

export function LoginPage({ onSuccess }: LoginPageProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [providers, setProviders] = useState<PublicOidcProvider[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const loginErr = params.get('login_error');
    if (loginErr) {
      setError(loginErr);
      params.delete('login_error');
      const nextSearch = params.toString();
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`,
      );
    }

    void api
      .getPublicOidcProviders()
      .then((res) => {
        if (Array.isArray(res?.providers)) {
          setProviders(res.providers);
        }
      })
      .catch(() => {
        // Non-fatal; local login still works
      });
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password) return;
    try {
      setSubmitting(true);
      setError(null);
      const res = await api.login(username.trim(), password);
      onSuccess(res.user);
    } catch (err: any) {
      setError(err.message || 'Invalid username or password.');
    } finally {
      setSubmitting(false);
    }
  };

  const startSso = (slug: string) => {
    const prefix = (import.meta as any).env.DEV ? 'http://localhost:9090' : '';
    window.location.href = `${prefix}/api/auth/oidc/${encodeURIComponent(slug)}/start`;
  };

  return (
    <div
      style={{
        minHeight: '100dvh',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div className="login-theme-bar">
        <ThemeSelector />
      </div>
      <div
        style={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
        }}
      >
      <div style={{ width: '100%', maxWidth: '410px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <div className="card">
        <div className="card-header" style={{ padding: '20px 22px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <img className="brand-mark" src="/logo.svg" alt="" />
            <div>
              <h1 className="card-title" style={{ fontSize: '16px' }}>Sign in to hookrelay</h1>
              <p className="card-subtitle">Webhook gateway dashboard</p>
            </div>
          </div>
        </div>

        <div className="card-body" style={{ padding: '22px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {error && (
            <div className="banner banner-error">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangleIcon size={14} />
                <span>{error}</span>
              </span>
            </div>
          )}

          {providers.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {providers.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className="btn btn-secondary"
                  style={{ width: '100%', justifyContent: 'space-between', padding: '9px 12px' }}
                  onClick={() => startSso(p.slug)}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                    <KeyIcon size={14} />
                    <span>Sign in with {p.name}</span>
                  </span>
                  <span className="badge badge-neutral" style={{ fontSize: '10px', padding: '0 6px' }}>
                    {PROVIDER_BADGE_LABELS[p.provider_type] ?? 'SSO'}
                  </span>
                </button>
              ))}

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  marginTop: '6px',
                  color: 'var(--text-muted)',
                  fontSize: '11.5px',
                }}
              >
                <span style={{ flex: 1, height: '1px', background: 'var(--border-color)' }} />
                <span>or continue with password</span>
                <span style={{ flex: 1, height: '1px', background: 'var(--border-color)' }} />
              </div>
            </div>
          )}

          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div className="field">
              <label htmlFor="login-username" className="field-label">Username</label>
              <input
                id="login-username"
                type="text"
                className="input"
                autoComplete="username"
                autoFocus={providers.length === 0}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="Enter username"
                disabled={submitting}
              />
            </div>

            <div className="field">
              <label htmlFor="login-password" className="field-label">Password</label>
              <input
                id="login-password"
                type="password"
                className="input"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter password"
                disabled={submitting}
              />
            </div>

            <button
              type="submit"
              className="btn btn-primary"
              style={{ width: '100%', justifyContent: 'center', marginTop: '4px' }}
              disabled={submitting || !username.trim() || !password}
            >
              <ShieldCheckIcon size={14} />
              {submitting ? 'Signing in...' : 'Sign in'}
            </button>
          </form>
        </div>
      </div>
      <a
        href={GITHUB_REPO_URL}
        target="_blank"
        rel="noreferrer noopener"
        style={{
          alignSelf: 'center',
          color: 'var(--text-muted)',
          fontSize: '12px',
          textDecoration: 'none',
        }}
      >
        GitHub
      </a>
      </div>
      </div>
    </div>
  );
}
