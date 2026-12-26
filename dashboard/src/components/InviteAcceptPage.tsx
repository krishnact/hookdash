import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';

interface InviteAcceptPageProps {
  token: string;
  onAccepted: () => void;
}

export function InviteAcceptPage({ token, onAccepted }: InviteAcceptPageProps) {
  const [loading, setLoading] = useState(true);
  const [invite, setInvite] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .getInvitationPreview(token)
      .then((res) => {
        if (!cancelled) {
          setInvite(res);
          setUsername((prev) => prev || res?.email || '');
          setLoading(false);
        }
      })
      .catch((err: any) => {
        if (!cancelled) {
          setError(err.message || 'Invitation not found.');
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSubmitting(true);
      setError(null);
      await api.acceptInvitation(
        token,
        invite?.requires_signup
          ? { username: username.trim(), display_name: displayName.trim() || undefined, password }
          : {},
      );
      window.history.replaceState({}, '', '/');
      onAccepted();
    } catch (err: any) {
      setError(err.message || 'Failed to accept invitation.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px' }}>
      <div className="card" style={{ width: '100%', maxWidth: '440px' }}>
        <div className="card-header">
          <div>
            <h1 className="card-title">Organization Invitation</h1>
            <p className="card-subtitle">HookRelay multi-organization access</p>
          </div>
        </div>
        <div className="card-body">
          {loading && <p style={{ color: 'var(--text-muted)' }}>Loading invitation...</p>}
          {error && <div className="banner banner-error"><span>{error}</span></div>}
          {!loading && invite && invite.status !== 'pending' && (
            <div className="banner banner-warning">
              <span>This invitation is <strong>{invite.status}</strong> and cannot be accepted.</span>
            </div>
          )}
          {!loading && invite && invite.status === 'pending' && (
            <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <p style={{ margin: 0, fontSize: '13.5px' }}>
                You&apos;ve been invited to join <strong>{invite.organization_name}</strong> as{' '}
                <span className="badge badge-accent">{invite.role}</span> ({invite.email}).
              </p>
              {invite.signed_in_as ? (
                <p className="field-hint">Signed in as <strong>{invite.signed_in_as}</strong>.</p>
              ) : invite.requires_signup ? (
                <>
                  <div className="field">
                    <label className="field-label">Username</label>
                    <input className="input mono" required value={username} onChange={(e) => setUsername(e.target.value)} placeholder="alice" />
                  </div>
                  <div className="field">
                    <label className="field-label">Display Name (optional)</label>
                    <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
                  </div>
                  <div className="field">
                    <label className="field-label">Password</label>
                    <input type="password" className="input" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} />
                  </div>
                </>
              ) : (
                <p className="field-hint">An account with this email already exists — sign in first to accept.</p>
              )}
              <button type="submit" className="btn btn-primary" disabled={submitting || (!invite.signed_in_as && !invite.requires_signup)}>
                {submitting ? 'Joining...' : 'Accept Invitation'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
