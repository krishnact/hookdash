import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import type { SiteAdminTab } from '../utils/router.ts';
import type { AuthUserInfo } from './AccountSettings.tsx';
import { XIcon } from './Icons.tsx';
import { UserManagement } from './UserManagement.tsx';

interface SiteAdminConsoleProps {
  user: AuthUserInfo | null;
  activeTab?: SiteAdminTab;
  onTabChange?: (tab: SiteAdminTab) => void;
  onImpersonationChanged?: () => void;
}

export function SiteAdminConsole({
  user,
  activeTab: controlledTab,
  onTabChange,
  onImpersonationChanged,
}: SiteAdminConsoleProps) {
  const canWrite = user?.org_role === 'super_admin' || user?.org_role === 'admin';
  const canManageUsers = Boolean(user?.is_env_admin || (user?.is_site_admin_org && user?.org_role === 'super_admin'));

  const [internalTab, setInternalTab] = useState<SiteAdminTab>('organizations');
  const activeTab = controlledTab ?? internalTab;
  const setTab = (next: SiteAdminTab) => {
    if (onTabChange) {
      onTabChange(next);
    } else {
      setInternalTab(next);
    }
  };

  const tabs: [SiteAdminTab, string][] = [
    ['organizations', 'Organizations'],
    ['pool', 'Common Pool'],
    ...(canManageUsers ? [['users', 'Global Users'] as [SiteAdminTab, string]] : []),
    ['audit', 'Audit Log'],
  ];
  const resolvedTab = tabs.some(([id]) => id === activeTab) ? activeTab : 'organizations';

  const [orgs, setOrgs] = useState<any[]>([]);
  const [poolSources, setPoolSources] = useState<any[]>([]);
  const [poolEvents, setPoolEvents] = useState<any[]>([]);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);

  const [newOrgSlug, setNewOrgSlug] = useState('');
  const [newOrgName, setNewOrgName] = useState('');
  const [newOrgDomainId, setNewOrgDomainId] = useState('');
  const [newPoolName, setNewPoolName] = useState('');
  const [newPoolProvider, setNewPoolProvider] = useState('generic');
  const [newPoolSecret, setNewPoolSecret] = useState('');

  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const loadAll = async () => {
    try {
      const [orgsRes, psRes, peRes, audRes] = await Promise.all([
        api.getAdminOrganizations(),
        api.getAdminPoolSources(),
        api.getAdminPoolEvents(),
        api.getAdminAuditLogs({ limit: 100 }),
      ]);
      setOrgs(orgsRes?.organizations ?? []);
      setPoolSources(psRes?.sources ?? []);
      setPoolEvents(peRes?.events ?? []);
      setAuditLogs(audRes?.logs ?? []);
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load Site Admin data.' });
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleCreateOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.createAdminOrganization({
        slug: newOrgSlug.trim().toLowerCase(),
        name: newOrgName.trim(),
        ...(newOrgDomainId.trim() ? { domain_id: newOrgDomainId.trim().toLowerCase() } : {}),
      });
      setNewOrgSlug('');
      setNewOrgName('');
      setNewOrgDomainId('');
      setFeedback({ type: 'success', message: 'Organization created.' });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to create organization.' });
    }
  };

  const handleImpersonate = async (orgId: string, role: 'admin' | 'operator', orgName: string) => {
    const reason = window.prompt(`Reason for impersonating "${orgName}" as ${role} (optional):`) ?? undefined;
    try {
      await api.startImpersonation({ organization_id: orgId, role, reason });
      onImpersonationChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to start impersonation.' });
    }
  };

  const handleToggleSuspend = async (org: any) => {
    const nextStatus = org.status === 'suspended' ? 'active' : 'suspended';
    try {
      await api.updateAdminOrganization(org.id, { status: nextStatus });
      setFeedback({ type: 'success', message: `Organization ${nextStatus}.` });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to update organization status.' });
    }
  };

  const handleEditDomainId = async (org: any) => {
    const next = window.prompt(`New Domain ID for "${org.name}":`, org.domain_id);
    if (!next || next.trim().toLowerCase() === org.domain_id) return;
    try {
      await api.updateAdminOrganization(org.id, { domain_id: next.trim().toLowerCase() });
      setFeedback({ type: 'success', message: 'Domain ID updated.' });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to update domain ID.' });
    }
  };

  const handleCreatePoolSource = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.createAdminPoolSource({
        name: newPoolName.trim().toLowerCase(),
        provider: newPoolProvider,
        signing_secret: newPoolSecret || null,
      });
      setNewPoolName('');
      setNewPoolSecret('');
      setFeedback({ type: 'success', message: 'Common pool source created.' });
      await loadAll();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to create pool source.' });
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
      <div className="settings-tabs" role="tablist" aria-label="Site Admin sections">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={resolvedTab === id}
            className={`settings-tab ${resolvedTab === id ? 'settings-tab-active' : ''}`}
            onClick={() => {
              setTab(id);
              setFeedback(null);
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {feedback && resolvedTab !== 'users' && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      {resolvedTab === 'organizations' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {canWrite && (
            <form onSubmit={handleCreateOrg} className="card">
              <div className="card-header"><h2 className="card-title">Create Organization</h2></div>
              <div className="card-body" style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <div className="field"><label className="field-label">Slug</label><input className="input mono" required value={newOrgSlug} onChange={(e) => setNewOrgSlug(e.target.value)} placeholder="acme" /></div>
                <div className="field"><label className="field-label">Name</label><input className="input" required value={newOrgName} onChange={(e) => setNewOrgName(e.target.value)} placeholder="Acme Corp" /></div>
                <div className="field"><label className="field-label">Domain ID (optional)</label><input className="input mono" value={newOrgDomainId} onChange={(e) => setNewOrgDomainId(e.target.value)} placeholder="auto-generated" /></div>
                <button type="submit" className="btn btn-primary btn-sm">Create</button>
              </div>
            </form>
          )}
          <div className="card">
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Organization</th>
                    <th>Domain ID</th>
                    <th>Status</th>
                    <th>Counts</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {orgs.map((o) => (
                    <tr key={o.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{o.name} {o.is_site_admin && <span className="badge badge-accent">Site Admin</span>}</div>
                        <div className="field-hint mono">{o.slug}</div>
                      </td>
                      <td className="mono" style={{ fontSize: '12px' }}>{o.domain_id}</td>
                      <td>
                        <span className={`badge ${o.status === 'active' ? 'badge-success' : 'badge-neutral'}`}>{o.status}</span>
                      </td>
                      <td style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                        {o.member_count}m · {o.workspace_count}w · {o.endpoint_count}ep · {o.event_count}ev
                      </td>
                      <td style={{ textAlign: 'right', display: 'flex', gap: '6px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                        {!o.is_site_admin && (
                          <>
                            <button type="button" className="btn btn-secondary btn-xs" onClick={() => handleImpersonate(o.id, 'admin', o.name)}>
                              As Admin
                            </button>
                            <button type="button" className="btn btn-secondary btn-xs" onClick={() => handleImpersonate(o.id, 'operator', o.name)}>
                              As Operator
                            </button>
                          </>
                        )}
                        {canWrite && (
                          <button type="button" className="btn btn-secondary btn-xs" onClick={() => handleEditDomainId(o)}>
                            Domain ID
                          </button>
                        )}
                        {canWrite && !o.is_site_admin && (
                          <button type="button" className="btn btn-danger btn-xs" onClick={() => handleToggleSuspend(o)}>
                            {o.status === 'suspended' ? 'Activate' : 'Suspend'}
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

      {resolvedTab === 'pool' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {canWrite && (
            <form onSubmit={handleCreatePoolSource} className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title">Create Common Pool Source</h2>
                  <p className="card-subtitle">Ingest at <code className="mono">/webhook/pool/&lt;name&gt;?domain_id=&lt;org_domain_id&gt;</code></p>
                </div>
              </div>
              <div className="card-body" style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <div className="field"><label className="field-label">Name</label><input className="input mono" required value={newPoolName} onChange={(e) => setNewPoolName(e.target.value)} placeholder="orders-pool" /></div>
                <div className="field">
                  <label className="field-label">Provider</label>
                  <select className="input" value={newPoolProvider} onChange={(e) => setNewPoolProvider(e.target.value)}>
                    <option value="generic">generic</option>
                    <option value="stripe">stripe</option>
                    <option value="github">github</option>
                    <option value="shopify">shopify</option>
                    <option value="twilio">twilio</option>
                  </select>
                </div>
                <div className="field"><label className="field-label">Signing Secret (optional)</label><input className="input mono" value={newPoolSecret} onChange={(e) => setNewPoolSecret(e.target.value)} /></div>
                <button type="submit" className="btn btn-primary btn-sm">Create Pool Source</button>
              </div>
            </form>
          )}
          <div className="card">
            <div className="card-header"><h2 className="card-title">Pool Sources</h2></div>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Name</th><th>Ingest URL</th><th>Provider</th><th>Subscriptions</th></tr></thead>
                <tbody>
                  {poolSources.length === 0 && <tr><td colSpan={4} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>No common pool sources configured.</td></tr>}
                  {poolSources.map((s) => (
                    <tr key={s.id}>
                      <td className="mono">{s.name}</td>
                      <td className="mono" style={{ fontSize: '12px' }}>/webhook/pool/{s.name}</td>
                      <td>{s.provider}</td>
                      <td>{s.subscription_count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <div className="card">
            <div className="card-header"><h2 className="card-title">Recent Pool Events</h2></div>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Time</th><th>Source</th><th>Event Type</th><th>Status</th><th>Note</th></tr></thead>
                <tbody>
                  {poolEvents.length === 0 && <tr><td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>No pool events received yet.</td></tr>}
                  {poolEvents.map((ev) => (
                    <tr key={ev.id}>
                      <td style={{ fontSize: '12px' }}>{new Date(ev.received_at).toLocaleString()}</td>
                      <td className="mono">{ev.source_name}</td>
                      <td className="mono">{ev.event_type || '—'}</td>
                      <td><span className={`badge ${ev.pool_routing_status === 'routed' ? 'badge-success' : 'badge-neutral'}`}>{ev.pool_routing_status || 'pending'}</span></td>
                      <td style={{ fontSize: '12px' }}>{ev.pool_routing_note || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {resolvedTab === 'users' && canManageUsers && <UserManagement />}

      {resolvedTab === 'audit' && (
        <div className="card">
          <div className="card-header"><h2 className="card-title">Global Audit Log</h2></div>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Time</th><th>Actor</th><th>Organization</th><th>Action</th><th>Resource</th></tr></thead>
              <tbody>
                {auditLogs.length === 0 && <tr><td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>No audit entries yet.</td></tr>}
                {auditLogs.map((log) => (
                  <tr key={log.id}>
                    <td style={{ fontSize: '12px' }}>{new Date(log.created_at).toLocaleString()}</td>
                    <td className="mono" style={{ fontSize: '12px' }}>
                      {log.actor_username || log.actor_user_id || '—'}
                      {log.impersonated_role ? ` (impersonating ${log.impersonated_role})` : ''}
                    </td>
                    <td className="mono" style={{ fontSize: '12px' }}>{log.target_organization_slug || log.target_organization_id || '—'}</td>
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
