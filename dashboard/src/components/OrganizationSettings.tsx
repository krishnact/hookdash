import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import type { AuthUserInfo } from './AccountSettings.tsx';
import { XIcon } from './Icons.tsx';

interface OrganizationSettingsProps {
  user: AuthUserInfo | null;
  onChanged?: () => void;
}

type OrgSubTab = 'general' | 'members' | 'invitations' | 'pool' | 'audit';

export function OrganizationSettings({ user, onChanged }: OrganizationSettingsProps) {
  const orgId = user?.organization_id || '';
  const isSiteAdmin = Boolean(user?.is_site_admin_org);
  const canManage = isSiteAdmin ? user?.org_role === 'super_admin' : user?.org_role === 'admin';
  const roleOptions = isSiteAdmin ? ['super_admin', 'admin', 'support'] : ['admin', 'operator'];

  const [tab, setTab] = useState<OrgSubTab>('general');
  const [org, setOrg] = useState<any>(null);
  const [orgName, setOrgName] = useState('');
  const [members, setMembers] = useState<any[]>([]);
  const [invitations, setInvitations] = useState<any[]>([]);
  const [poolSubs, setPoolSubs] = useState<any[]>([]);
  const [poolSources, setPoolSources] = useState<any[]>([]);
  const [endpoints, setEndpoints] = useState<any[]>([]);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [impersonationVisible, setImpersonationVisible] = useState(false);

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState(isSiteAdmin ? 'support' : 'operator');
  const [latestInviteLink, setLatestInviteLink] = useState<{ url: string; emailSent: boolean; emailError?: string } | null>(null);

  const [subSourceId, setSubSourceId] = useState('');
  const [subEventType, setSubEventType] = useState('');
  const [subEndpointId, setSubEndpointId] = useState('');

  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const loadAll = async () => {
    if (!orgId) return;
    try {
      const [orgRes, memRes, invRes, poolRes, epRes] = await Promise.all([
        api.getOrganization(orgId),
        api.getOrganizationMembers(orgId),
        api.getOrganizationInvitations(orgId),
        api.getOrganizationPoolSubscriptions(orgId),
        api.getEndpoints().catch(() => []),
      ]);
      setOrg(orgRes);
      setOrgName(orgRes?.name ?? '');
      setMembers(memRes?.members ?? []);
      setInvitations(invRes?.invitations ?? []);
      setPoolSubs(poolRes?.subscriptions ?? []);
      setPoolSources(poolRes?.available_pool_sources ?? []);
      setEndpoints(Array.isArray(epRes) ? epRes : []);
      if (canManage || isSiteAdmin) {
        const auditRes = await api.getOrganizationAuditLogs(orgId).catch(() => null);
        if (auditRes) {
          setAuditLogs(auditRes.logs ?? []);
          setImpersonationVisible(Boolean(auditRes.impersonation_visible));
        }
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load organization details.' });
    }
  };

  useEffect(() => {
    loadAll();
  }, [orgId]);

  const handleRename = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.updateOrganization(orgId, { name: orgName.trim() });
      setFeedback({ type: 'success', message: 'Organization name updated.' });
      await loadAll();
      onChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to update organization.' });
    }
  };

  const handleRoleChange = async (userId: string, role: string) => {
    try {
      await api.updateOrganizationMemberRole(orgId, userId, role);
      setFeedback({ type: 'success', message: 'Member role updated.' });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to update member role.' });
    }
  };

  const handleRemoveMember = async (userId: string, username: string) => {
    if (!window.confirm(`Remove "${username}" from this organization?`)) return;
    try {
      await api.removeOrganizationMember(orgId, userId);
      setFeedback({ type: 'success', message: `Removed ${username}.` });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to remove member.' });
    }
  };

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await api.createOrganizationInvitation(orgId, {
        email: inviteEmail.trim(),
        role: inviteRole,
      });
      setInviteEmail('');
      setLatestInviteLink({
        url: res.accept_url,
        emailSent: Boolean(res.email_sent),
        emailError: res.email_error,
      });
      setFeedback({
        type: 'success',
        message: res.email_sent
          ? 'Invitation created and emailed.'
          : 'Invitation created. Copy the invite link below to share it.',
      });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to create invitation.' });
    }
  };

  const handleResendInvite = async (inviteId: string) => {
    try {
      const res = await api.resendOrganizationInvitation(orgId, inviteId);
      setLatestInviteLink({
        url: res.accept_url,
        emailSent: Boolean(res.email_sent),
        emailError: res.email_error,
      });
      setFeedback({ type: 'success', message: 'Invitation link rotated.' });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to resend invitation.' });
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    if (!window.confirm('Revoke this invitation?')) return;
    try {
      await api.revokeOrganizationInvitation(orgId, inviteId);
      setFeedback({ type: 'success', message: 'Invitation revoked.' });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to revoke invitation.' });
    }
  };

  const handleAddSub = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.createOrganizationPoolSubscription(orgId, {
        pool_source_id: subSourceId,
        event_type: subEventType.trim(),
        endpoint_id: subEndpointId || null,
      });
      setSubEventType('');
      setSubEndpointId('');
      setFeedback({ type: 'success', message: 'Pool subscription added.' });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to add pool subscription.' });
    }
  };

  const handleDeleteSub = async (subId: string) => {
    try {
      await api.deleteOrganizationPoolSubscription(orgId, subId);
      setFeedback({ type: 'success', message: 'Pool subscription removed.' });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to remove pool subscription.' });
    }
  };

  const subTabs: { id: OrgSubTab; label: string }[] = [
    { id: 'general', label: 'General' },
    { id: 'members', label: `Members (${members.length})` },
    { id: 'invitations', label: `Invitations (${invitations.filter((i) => i.status === 'pending').length})` },
    { id: 'pool', label: 'Pool Subscriptions' },
    ...(canManage || isSiteAdmin ? [{ id: 'audit' as OrgSubTab, label: 'Audit Log' }] : []),
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div className="settings-tabs" role="tablist">
        {subTabs.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`settings-tab ${tab === item.id ? 'settings-tab-active' : ''}`}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      {latestInviteLink && (
        <div className="banner banner-success" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '6px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>One-time Invitation Link {latestInviteLink.emailSent ? '(also emailed)' : '(copy & share)'}</strong>
            <button type="button" className="banner-close" onClick={() => setLatestInviteLink(null)}>
              <XIcon size={14} />
            </button>
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <input className="input mono" readOnly value={latestInviteLink.url} style={{ flex: 1 }} />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => navigator.clipboard?.writeText(latestInviteLink.url)}
            >
              Copy
            </button>
          </div>
          {latestInviteLink.emailError && (
            <span className="field-hint">SMTP warning: {latestInviteLink.emailError}</span>
          )}
        </div>
      )}

      {tab === 'general' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">{org?.name || 'Organization'}</h2>
              <p className="card-subtitle">Organization profile and routing Domain ID</p>
            </div>
            {org?.is_site_admin && <span className="badge badge-accent">Site Admin</span>}
          </div>
          <form onSubmit={handleRename} className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px', maxWidth: '520px' }}>
            <div className="field">
              <label className="field-label">Organization Name</label>
              <input
                className="input"
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
                disabled={!canManage}
                required
              />
            </div>
            <div className="field">
              <label className="field-label">Slug</label>
              <input className="input mono" value={org?.slug ?? ''} readOnly disabled />
            </div>
            <div className="field">
              <label className="field-label">Domain ID (read-only)</label>
              <input className="input mono" value={org?.domain_id ?? ''} readOnly disabled />
              <span className="field-hint">
                Assigned by Site Admin. Incoming common-pool events addressed to this <code className="mono">domain_id</code> route to this organization&apos;s endpoints.
              </span>
            </div>
            {canManage && (
              <div>
                <button type="submit" className="btn btn-primary btn-sm">Save Name</button>
              </div>
            )}
          </form>
        </div>
      )}

      {tab === 'members' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Members</h2>
              <p className="card-subtitle">Members have access to all workspaces inside this organization.</p>
            </div>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Email</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {members.map((m) => (
                  <tr key={m.user_id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{m.display_name || m.username}</div>
                      <div className="field-hint mono">{m.username}</div>
                    </td>
                    <td className="mono" style={{ fontSize: '12px' }}>{m.email || '—'}</td>
                    <td>
                      {canManage ? (
                        <select
                          className="input"
                          value={m.role}
                          onChange={(e) => handleRoleChange(m.user_id, e.target.value)}
                          style={{ padding: '4px 8px', fontSize: '12px' }}
                        >
                          {roleOptions.map((r) => (
                            <option key={r} value={r}>{r}</option>
                          ))}
                        </select>
                      ) : (
                        <span className="badge badge-neutral">{m.role}</span>
                      )}
                    </td>
                    <td>
                      <span className={`badge ${m.active ? 'badge-success' : 'badge-neutral'}`}>
                        {m.active ? 'active' : 'disabled'}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      {canManage && (
                        <button
                          type="button"
                          className="btn btn-danger btn-xs"
                          onClick={() => handleRemoveMember(m.user_id, m.username)}
                        >
                          Remove
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'invitations' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {canManage && (
            <form onSubmit={handleInvite} className="card">
              <div className="card-header">
                <h2 className="card-title">Invite Member</h2>
              </div>
              <div className="card-body" style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <div className="field" style={{ flex: '1 1 240px' }}>
                  <label className="field-label">Email</label>
                  <input
                    type="email"
                    className="input"
                    required
                    placeholder="teammate@example.com"
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                  />
                </div>
                <div className="field" style={{ width: '160px' }}>
                  <label className="field-label">Role</label>
                  <select className="input" value={inviteRole} onChange={(e) => setInviteRole(e.target.value)}>
                    {roleOptions.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                </div>
                <button type="submit" className="btn btn-primary btn-sm">Send / Create Invite</button>
              </div>
            </form>
          )}
          <div className="card">
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>Role</th>
                    <th>Status</th>
                    <th>Expires</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {invitations.length === 0 && (
                    <tr><td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>No invitations yet.</td></tr>
                  )}
                  {invitations.map((inv) => (
                    <tr key={inv.id}>
                      <td className="mono">{inv.email}</td>
                      <td><span className="badge badge-neutral">{inv.role}</span></td>
                      <td>
                        <span className={`badge ${inv.status === 'accepted' ? 'badge-success' : inv.status === 'pending' ? 'badge-accent' : 'badge-neutral'}`}>
                          {inv.status}
                        </span>
                      </td>
                      <td style={{ fontSize: '12px' }}>{new Date(inv.expires_at).toLocaleString()}</td>
                      <td style={{ textAlign: 'right', display: 'flex', gap: '6px', justifyContent: 'flex-end' }}>
                        {canManage && (inv.status === 'pending' || inv.status === 'expired') && (
                          <button type="button" className="btn btn-secondary btn-xs" onClick={() => handleResendInvite(inv.id)}>
                            Resend
                          </button>
                        )}
                        {canManage && inv.status === 'pending' && (
                          <button type="button" className="btn btn-danger btn-xs" onClick={() => handleRevokeInvite(inv.id)}>
                            Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === 'pool' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {canManage && (
            <form onSubmit={handleAddSub} className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title">Subscribe to Common Pool</h2>
                  <p className="card-subtitle">Route common-pool messages for <code className="mono">{org?.domain_id}</code> to your endpoints across any workspace.</p>
                </div>
              </div>
              <div className="card-body" style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <div className="field" style={{ minWidth: '180px' }}>
                  <label className="field-label">Pool Source</label>
                  <select className="input" required value={subSourceId} onChange={(e) => setSubSourceId(e.target.value)}>
                    <option value="">Select pool source…</option>
                    {poolSources.map((s) => (
                      <option key={s.id} value={s.id}>{s.name} ({s.provider})</option>
                    ))}
                  </select>
                </div>
                <div className="field" style={{ minWidth: '180px' }}>
                  <label className="field-label">Event Type</label>
                  <input className="input mono" required placeholder="order.created" value={subEventType} onChange={(e) => setSubEventType(e.target.value)} />
                </div>
                <div className="field" style={{ flex: '1 1 200px' }}>
                  <label className="field-label">Endpoint (optional)</label>
                  <select className="input" value={subEndpointId} onChange={(e) => setSubEndpointId(e.target.value)}>
                    <option value="">All matching endpoints</option>
                    {endpoints.map((ep) => (
                      <option key={ep.id} value={ep.id}>{ep.name || ep.url}</option>
                    ))}
                  </select>
                </div>
                <button type="submit" className="btn btn-primary btn-sm">Add Subscription</button>
              </div>
            </form>
          )}
          <div className="card">
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Pool Source</th>
                    <th>Event Type</th>
                    <th>Target Endpoint</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {poolSubs.length === 0 && (
                    <tr><td colSpan={4} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>No explicit subscriptions (endpoints with matching Event Type still receive routed pool messages).</td></tr>
                  )}
                  {poolSubs.map((ps) => (
                    <tr key={ps.id}>
                      <td className="mono">{ps.pool_source_name}</td>
                      <td className="mono">{ps.event_type}</td>
                      <td>{ps.endpoint_id ? `${ps.endpoint_name || ps.endpoint_url} (${ps.endpoint_workspace_name || 'workspace'})` : 'All matching endpoints'}</td>
                      <td style={{ textAlign: 'right' }}>
                        {canManage && (
                          <button type="button" className="btn btn-danger btn-xs" onClick={() => handleDeleteSub(ps.id)}>
                            Remove
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === 'audit' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Organization Audit Log</h2>
              <p className="card-subtitle">
                Impersonation entries are {impersonationVisible ? 'visible' : 'hidden (controlled by HOOKRELAY_AUDIT_SHOW_IMPERSONATION_TO_ORGS)'}.
              </p>
            </div>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Actor</th>
                  <th>Action</th>
                  <th>Resource</th>
                </tr>
              </thead>
              <tbody>
                {auditLogs.length === 0 && (
                  <tr><td colSpan={4} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>No audit entries yet.</td></tr>
                )}
                {auditLogs.map((log) => (
                  <tr key={log.id}>
                    <td style={{ fontSize: '12px' }}>{new Date(log.created_at).toLocaleString()}</td>
                    <td className="mono" style={{ fontSize: '12px' }}>
                      {log.actor_username || log.actor_user_id || '—'}
                      {log.impersonated_role ? ` (as ${log.impersonated_role})` : ''}
                    </td>
                    <td className="mono" style={{ fontSize: '12px' }}>{log.action}</td>
                    <td className="mono" style={{ fontSize: '12px' }}>{log.resource_type ? `${log.resource_type}:${log.resource_id ?? ''}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
