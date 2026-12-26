import { useState } from 'react';
import { api } from '../api/client.ts';
import { KeyIcon, XIcon } from './Icons.tsx';

export interface OrganizationMembershipInfo {
  organization_id: string;
  organization_slug: string;
  organization_name: string;
  organization_domain_id: string;
  is_site_admin: boolean;
  status: 'active' | 'suspended';
  role: 'super_admin' | 'admin' | 'support' | 'operator';
}

export interface ImpersonationBannerInfo {
  active: true;
  actor_user_id: string;
  actor_username: string;
  actor_role: 'super_admin' | 'admin' | 'support';
  target_organization_id: string;
  target_organization_slug: string;
  target_organization_name: string;
  target_organization_domain_id: string;
  target_role: 'admin' | 'operator';
  started_at: string;
  expires_at: string;
  reason: string | null;
}

export interface AuthUserInfo {
  id: string;
  username: string;
  email?: string | null;
  domain_id?: string | null;
  display_name: string | null;
  role: 'operator' | 'admin';
  is_env_admin: boolean;
  must_change_password: boolean;
  has_local_password?: boolean;
  organization_id?: string;
  organization_slug?: string;
  organization_name?: string;
  organization_domain_id?: string;
  organization_status?: 'active' | 'suspended';
  is_site_admin_org?: boolean;
  org_role?: 'super_admin' | 'admin' | 'support' | 'operator';
  memberships?: OrganizationMembershipInfo[];
  impersonation?: ImpersonationBannerInfo | null;
}

interface AccountSettingsProps {
  user: AuthUserInfo | null;
  onPasswordChanged?: () => void;
}

export function AccountSettings({ user, onPasswordChanged }: AccountSettingsProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const isSsoAccount = Boolean(user && !user.is_env_admin && user.id !== 'anon' && user.has_local_password === false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 8) {
      setFeedback({ type: 'error', message: 'New password must be at least 8 characters long.' });
      return;
    }
    if (newPassword !== confirmPassword) {
      setFeedback({ type: 'error', message: 'New passwords do not match.' });
      return;
    }

    try {
      setSaving(true);
      setFeedback(null);
      await api.changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setFeedback({
        type: 'success',
        message: 'Password updated successfully. All other active sessions have been signed out.',
      });
      onPasswordChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to update password.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '640px' }}>
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Your Account</h2>
            <p className="card-subtitle">Profile and active permissions</p>
          </div>
          {user && (
            <span className={`badge ${user.role === 'admin' ? 'badge-accent' : 'badge-neutral'}`}>
              {user.is_env_admin ? 'env admin' : user.role}
            </span>
          )}
        </div>
        <div className="card-body" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '14px' }}>
          <div>
            <div className="field-hint">Username</div>
            <div className="mono" style={{ fontSize: '13.5px', fontWeight: 600, marginTop: '2px' }}>
              {user?.username ?? 'local'}
            </div>
          </div>
          <div>
            <div className="field-hint">Display Name</div>
            <div style={{ fontSize: '13.5px', marginTop: '2px' }}>
              {user?.display_name || '—'}
            </div>
          </div>
          {user && !user.is_env_admin && user.id !== 'anon' && (
            <div style={{ gridColumn: '1 / -1' }}>
              <div className="field-hint">Active Organization &amp; Domain ID</div>
              <div className="mono" style={{ fontSize: '13px', marginTop: '2px' }}>
                {user.organization_name || 'Default Organization'} ({user.organization_domain_id || user.domain_id || '—'})
              </div>
              <div className="field-hint" style={{ marginTop: '2px' }}>
                Domain IDs belong to the organization and are managed by Site Admin (read-only).
              </div>
            </div>
          )}
          <div style={{ gridColumn: '1 / -1' }}>
            <div className="field-hint">Saved Filters Scope</div>
            <div style={{ fontSize: '12.5px', color: 'var(--text-secondary)', marginTop: '2px' }}>
              Your Event Log saved filters are private to your account across browsers and devices.
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <KeyIcon size={15} style={{ color: 'var(--text-secondary)' }} />
            <div>
              <h2 className="card-title">{isSsoAccount ? 'Password' : 'Change Password'}</h2>
              <p className="card-subtitle">
                {user?.is_env_admin
                  ? 'Environment admin credentials are managed in your .env file'
                  : isSsoAccount
                    ? 'This account signs in with SSO'
                    : 'Updating your password revokes all other active sessions'}
              </p>
            </div>
          </div>
        </div>

        {user?.is_env_admin ? (
          <div className="card-body">
            <div className="banner banner-warning">
              <span>
                Update <code className="mono">HOOKRELAY_PASSWORD</code> in <code className="mono">.env</code> and restart the container to change the env admin password.
              </span>
            </div>
          </div>
        ) : isSsoAccount ? (
          <div className="card-body">
            <div className="banner banner-warning">
              <span>
                Password changes for this account are managed in your identity provider, such as Zitadel.
              </span>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {feedback && (
              <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
                <span>{feedback.message}</span>
                <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
                  <XIcon size={14} />
                </button>
              </div>
            )}

            {user?.must_change_password && (
              <div className="banner banner-warning">
                <span>An administrator requested that you change your password.</span>
              </div>
            )}

            <div className="field">
              <label htmlFor="acct-current-pw" className="field-label">Current Password</label>
              <input
                id="acct-current-pw"
                type="password"
                className="input"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                disabled={saving}
              />
            </div>

            <div className="field">
              <label htmlFor="acct-new-pw" className="field-label">New Password</label>
              <input
                id="acct-new-pw"
                type="password"
                className="input"
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Minimum 8 characters"
                disabled={saving}
              />
            </div>

            <div className="field">
              <label htmlFor="acct-confirm-pw" className="field-label">Confirm New Password</label>
              <input
                id="acct-confirm-pw"
                type="password"
                className="input"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                disabled={saving}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={saving || !currentPassword || !newPassword || !confirmPassword}
              >
                {saving ? 'Updating...' : 'Update Password'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
