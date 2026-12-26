import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import { SideDrawer } from './SideDrawer.tsx';
import { EditIcon, KeyIcon, TrashIcon, XIcon } from './Icons.tsx';

interface LocalUser {
  id: string;
  username: string;
  display_name: string | null;
  role: 'operator' | 'admin';
  active: boolean;
  must_change_password: boolean;
  workspace_ids?: string[];
  last_login_at: string | null;
  created_at: string;
}

interface WorkspaceOption {
  id: string;
  slug: string;
  name: string;
}

export function UserManagement() {
  const [users, setUsers] = useState<LocalUser[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // Create / Edit drawer
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editing, setEditing] = useState<LocalUser | null>(null);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [role, setRole] = useState<'operator' | 'admin'>('operator');
  const [workspaceIds, setWorkspaceIds] = useState<string[]>([]);
  const [password, setPassword] = useState('');
  const [mustChange, setMustChange] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  // Reset password drawer
  const [resetTarget, setResetTarget] = useState<LocalUser | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetMustChange, setResetMustChange] = useState(true);

  const loadUsers = async () => {
    try {
      setLoading(true);
      const [res, wsList] = await Promise.all([
        api.getUsers(),
        api.getWorkspaces().catch(() => []),
      ]);
      setUsers(Array.isArray(res?.users) ? res.users : []);
      setWorkspaces(Array.isArray(wsList) ? wsList : []);
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load users.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadUsers();
  }, []);

  const openCreate = () => {
    setEditing(null);
    setUsername('');
    setDisplayName('');
    setRole('operator');
    setWorkspaceIds([]);
    setPassword('');
    setMustChange(true);
    setDrawerOpen(true);
    setFeedback(null);
  };

  const openEdit = (u: LocalUser) => {
    setEditing(u);
    setUsername(u.username);
    setDisplayName(u.display_name || '');
    setRole(u.role);
    setWorkspaceIds(Array.isArray(u.workspace_ids) ? u.workspace_ids : []);
    setPassword('');
    setMustChange(u.must_change_password);
    setDrawerOpen(true);
    setFeedback(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSubmitting(true);
      setFeedback(null);
      if (editing) {
        await api.updateUser(editing.id, {
          display_name: displayName.trim() || null,
          role,
          must_change_password: mustChange,
          workspace_ids: role === 'admin' ? [] : workspaceIds,
        });
        setFeedback({ type: 'success', message: `Updated user "${editing.username}".` });
      } else {
        await api.createUser({
          username: username.trim().toLowerCase(),
          display_name: displayName.trim() || null,
          role,
          password,
          must_change_password: mustChange,
          workspace_ids: role === 'admin' ? [] : workspaceIds,
        });
        setFeedback({ type: 'success', message: `Created user "${username.trim().toLowerCase()}".` });
      }
      setDrawerOpen(false);
      await loadUsers();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save user.' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleActive = async (u: LocalUser) => {
    try {
      await api.updateUser(u.id, { active: !u.active });
      setFeedback({
        type: 'success',
        message: `${u.active ? 'Disabled' : 'Enabled'} user "${u.username}".${u.active ? ' Active sessions revoked.' : ''}`,
      });
      await loadUsers();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to update user.' });
    }
  };

  const handleDelete = async (u: LocalUser) => {
    if (!window.confirm(`Delete user "${u.username}" and their saved filters?`)) return;
    try {
      await api.deleteUser(u.id);
      setFeedback({ type: 'success', message: `Deleted user "${u.username}".` });
      await loadUsers();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to delete user.' });
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    try {
      setSubmitting(true);
      setFeedback(null);
      await api.resetUserPassword(resetTarget.id, {
        new_password: resetPassword,
        must_change_password: resetMustChange,
      });
      setFeedback({
        type: 'success',
        message: `Reset password for "${resetTarget.username}" and revoked all active sessions.`,
      });
      setResetTarget(null);
      setResetPassword('');
      await loadUsers();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to reset password.' });
    } finally {
      setSubmitting(false);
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
            <h2 className="card-title">Local Users</h2>
            <p className="card-subtitle">
              Only the env-defined admin (<code className="mono">HOOKRELAY_USERNAME</code>) can create or manage users. Reset via CLI with <code className="mono">node scripts/reset-password.mjs</code>.
            </p>
          </div>
          <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>
            + New User
          </button>
        </div>

        <div className="table-wrap">
          {loading ? (
            <div className="empty-state">Loading users...</div>
          ) : users.length === 0 ? (
            <div className="empty-state">
              No local database users created yet. Click <strong>+ New User</strong> to add an <code className="mono">operator</code> or <code className="mono">admin</code> user.
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Username</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Last Login</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <div className="mono" style={{ fontWeight: 600 }}>{u.username}</div>
                      {u.display_name && (
                        <div className="field-hint">{u.display_name}</div>
                      )}
                    </td>
                    <td>
                      <span className={`badge ${u.role === 'admin' ? 'badge-accent' : 'badge-neutral'}`}>
                        {u.role}
                      </span>
                    </td>
                    <td>
                      <button
                        type="button"
                        className={`badge ${u.active ? 'badge-success' : 'badge-failed'}`}
                        style={{ cursor: 'pointer' }}
                        onClick={() => handleToggleActive(u)}
                        title={u.active ? 'Click to disable' : 'Click to enable'}
                      >
                        <span className="badge-dot" />
                        {u.active ? 'Active' : 'Disabled'}
                      </button>
                      {u.must_change_password && (
                        <span className="badge badge-pending" style={{ marginLeft: '6px' }}>
                          Must change pw
                        </span>
                      )}
                    </td>
                    <td style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                      {u.last_login_at ? new Date(u.last_login_at).toLocaleString() : 'Never'}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: '6px' }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => {
                            setResetTarget(u);
                            setResetPassword('');
                            setResetMustChange(true);
                          }}
                          title="Reset password"
                        >
                          <KeyIcon size={12} /> Reset PW
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs"
                          onClick={() => openEdit(u)}
                          title="Edit user"
                        >
                          <EditIcon size={12} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs"
                          onClick={() => handleDelete(u)}
                          title="Delete user"
                          style={{ color: 'var(--error-text)' }}
                        >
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

      {/* Create / Edit User Drawer */}
      <SideDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={editing ? `Edit "${editing.username}"` : 'New Local User'}
        subtitle={editing ? 'Update role or display name' : 'Create a PostgreSQL-backed account with operator or admin access'}
        width="460px"
      >
        <form onSubmit={handleSave} style={{ padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {role === 'operator' && workspaces.length > 0 && (
            <div className="field">
              <span className="field-label">Allowed Workspaces</span>
              <span className="field-hint">Leave all unchecked to allow access to every workspace.</span>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                  marginTop: '6px',
                  padding: '10px',
                  border: '1px solid var(--border-color)',
                  borderRadius: '8px',
                  maxHeight: '160px',
                  overflowY: 'auto',
                }}
              >
                {workspaces.map((ws) => {
                  const checked = workspaceIds.includes(ws.id);
                  return (
                    <label
                      key={ws.id}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', cursor: 'pointer' }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={submitting}
                        onChange={() =>
                          setWorkspaceIds((prev) =>
                            checked ? prev.filter((id) => id !== ws.id) : [...prev, ws.id],
                          )
                        }
                      />
                      <span>{ws.name}</span>
                      <code className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                        {ws.slug}
                      </code>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {!editing && (
            <div className="field">
              <label htmlFor="usr-username" className="field-label">Username</label>
              <input
                id="usr-username"
                type="text"
                className="input mono"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="alice@example.com"
                required
                disabled={submitting}
              />
              <span className="field-hint">3–200 chars: email address or lowercase letters, numbers, dot, @, +, hyphen, underscore.</span>
            </div>
          )}

          <div className="field">
            <label htmlFor="usr-display" className="field-label">Display Name</label>
            <input
              id="usr-display"
              type="text"
              className="input"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Alice Smith"
              disabled={submitting}
            />
          </div>

          <div className="field">
            <label htmlFor="usr-role" className="field-label">Role</label>
            <select
              id="usr-role"
              className="input"
              value={role}
              onChange={(e) => setRole(e.target.value as 'operator' | 'admin')}
              disabled={submitting}
            >
              <option value="operator">operator — retries, replay, edit unlocked sources &amp; endpoints</option>
              <option value="admin">admin — full access + lock/unlock (cannot manage users)</option>
            </select>
          </div>

          {role === 'operator' && workspaces.length > 0 && (
            <div className="field">
              <span className="field-label">Allowed Workspaces</span>
              <span className="field-hint">Leave all unchecked to allow access to every workspace.</span>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                  marginTop: '6px',
                  padding: '10px',
                  border: '1px solid var(--border-color)',
                  borderRadius: '8px',
                  maxHeight: '160px',
                  overflowY: 'auto',
                }}
              >
                {workspaces.map((ws) => {
                  const checked = workspaceIds.includes(ws.id);
                  return (
                    <label
                      key={ws.id}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', cursor: 'pointer' }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={submitting}
                        onChange={() =>
                          setWorkspaceIds((prev) =>
                            checked ? prev.filter((id) => id !== ws.id) : [...prev, ws.id],
                          )
                        }
                      />
                      <span>{ws.name}</span>
                      <code className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                        {ws.slug}
                      </code>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {!editing && (
            <div className="field">
              <label htmlFor="usr-password" className="field-label">Temporary Password</label>
              <input
                id="usr-password"
                type="password"
                className="input"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Minimum 8 characters"
                required
                disabled={submitting}
              />
            </div>
          )}

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={mustChange}
              onChange={(e) => setMustChange(e.target.checked)}
              disabled={submitting}
            />
            Require user to change password on next login
          </label>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '8px' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDrawerOpen(false)} disabled={submitting}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={submitting}>
              {submitting ? 'Saving...' : editing ? 'Save Changes' : 'Create User'}
            </button>
          </div>
        </form>
      </SideDrawer>

      {/* Reset Password Drawer */}
      <SideDrawer
        open={Boolean(resetTarget)}
        onClose={() => setResetTarget(null)}
        title={`Reset Password: "${resetTarget?.username ?? ''}"`}
        subtitle="Sets a new bcrypt password hash and revokes all active sessions"
        width="440px"
      >
        <form onSubmit={handleResetPassword} style={{ padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div className="field">
            <label htmlFor="usr-reset-pw" className="field-label">New Password</label>
            <input
              id="usr-reset-pw"
              type="password"
              className="input"
              value={resetPassword}
              onChange={(e) => setResetPassword(e.target.value)}
              placeholder="Minimum 8 characters"
              required
              disabled={submitting}
            />
          </div>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={resetMustChange}
              onChange={(e) => setResetMustChange(e.target.checked)}
              disabled={submitting}
            />
            Require password change on next login
          </label>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '8px' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setResetTarget(null)} disabled={submitting}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={submitting || resetPassword.length < 8}>
              {submitting ? 'Resetting...' : 'Reset Password'}
            </button>
          </div>
        </form>
      </SideDrawer>
    </div>
  );
}
