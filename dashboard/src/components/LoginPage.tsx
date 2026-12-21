import { useState } from 'react';
import { api } from '../api/client.ts';
import { AlertTriangleIcon, ShieldCheckIcon } from './Icons.tsx';

interface LoginPageProps {
  onSuccess: (user: any) => void;
}

export function LoginPage({ onSuccess }: LoginPageProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  return (
    <div
      style={{
        minHeight: '100dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px',
      }}
    >
      <div className="card" style={{ width: '100%', maxWidth: '400px' }}>
        <div className="card-header" style={{ padding: '20px 22px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span className="brand-mark" aria-hidden="true">∿</span>
            <div>
              <h1 className="card-title" style={{ fontSize: '16px' }}>Sign in to hookdash</h1>
              <p className="card-subtitle">Webhook gateway dashboard</p>
            </div>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="card-body" style={{ padding: '22px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {error && (
            <div className="banner banner-error">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangleIcon size={14} />
                <span>{error}</span>
              </span>
            </div>
          )}

          <div className="field">
            <label htmlFor="login-username" className="field-label">Username</label>
            <input
              id="login-username"
              type="text"
              className="input"
              autoComplete="username"
              autoFocus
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
  );
}
