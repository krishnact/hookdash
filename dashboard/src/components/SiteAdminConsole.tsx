import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import type { AuthUserInfo } from './AccountSettings.tsx';
import { XIcon } from './Icons.tsx';

interface SiteAdminConsoleProps {
  user: AuthUserInfo | null;
  onImpersonationChanged?: () => void;
}

type AdminTab = 'organizations' | 'pool' | 'audit' | 'smtp' | 'transforms';

export function SiteAdminConsole({ user, onImpersonationChanged }: SiteAdminConsoleProps) {
  const canWrite = user?.org_role === 'super_admin' || user?.org_role === 'admin';
  const [tab, setTab] = useState<AdminTab>('organizations');
  const [orgs, setOrgs] = useState<any[]>([]);
  const [poolSources, setPoolSources] = useState<any[]>([]);
  const [poolEvents, setPoolEvents] = useState<any[]>([]);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [smtp, setSmtp] = useState<any>({
    enabled: false,
    host: '',
    port: 587,
    secure: false,
    username: '',
    password: '',
    from_email: '',
    app_base_url: '',
  });
  const [smtpTestTo, setSmtpTestTo] = useState('');
  const [transformSettings, setTransformSettings] = useState<any>({
    default_mode: 'vm',
    vm_pool_max_per_org: 4,
    vm_pool_max_uses: 500,
    vm_pool_idle_ttl_ms: 300000,
  });
  const [poolStats, setPoolStats] = useState<any>(null);

  const [newOrgSlug, setNewOrgSlug] = useState('');
  const [newOrgName, setNewOrgName] = useState('');
  const [newOrgDomainId, setNewOrgDomainId] = useState('');
  const [newPoolName, setNewPoolName] = useState('');
  const [newPoolProvider, setNewPoolProvider] = useState('generic');
  const [newPoolSecret, setNewPoolSecret] = useState('');

  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const loadAll = async () => {
    try {
      const [orgsRes, psRes, peRes, audRes, smtpRes, trRes] = await Promise.all([
        api.getAdminOrganizations(),
        api.getAdminPoolSources(),
        api.getAdminPoolEvents(),
        api.getAdminAuditLogs({ limit: 100 }),
        api.getSmtpSettings(),
        api.getTransformSettings(),
      ]);
      setOrgs(orgsRes?.organizations ?? []);
      setPoolSources(psRes?.sources ?? []);
      setPoolEvents(peRes?.events ?? []);
      setAuditLogs(audRes?.logs ?? []);
      setSmtp((prev: any) => ({ ...prev, ...smtpRes, password: '' }));
      if (trRes?.settings) setTransformSettings(trRes.settings);
      if (trRes?.pool_stats) setPoolStats(trRes.pool_stats);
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

  const handleSaveSmtp = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const saved = await api.saveSmtpSettings({
        ...smtp,
        port: Number(smtp.port),
      });
      setSmtp((prev: any) => ({ ...prev, ...saved, password: '' }));
      setFeedback({ type: 'success', message: 'SMTP settings saved.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save SMTP settings.' });
    }
  };

  const handleTestSmtp = async () => {
    try {
      await api.testSmtpSettings(smtpTestTo.trim() || undefined);
      setFeedback({ type: 'success', message: smtpTestTo.trim() ? 'Test email sent.' : 'SMTP connection verified.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'SMTP test failed.' });
    }
  };

  const handleSaveTransformSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await api.saveTransformSettings({
        default_mode: transformSettings.default_mode,
        vm_pool_max_per_org: Number(transformSettings.vm_pool_max_per_org),
        vm_pool_max_uses: Number(transformSettings.vm_pool_max_uses),
        vm_pool_idle_ttl_ms: Number(transformSettings.vm_pool_idle_ttl_ms),
      });
      setTransformSettings(res.settings);
      setPoolStats(res.pool_stats);
      setFeedback({ type: 'success', message: 'Transform sandbox settings saved.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save transform settings.' });
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div className="settings-tabs" role="tablist">
        {([
          ['organizations', 'Organizations'],
          ['pool', 'Common Pool'],
          ['audit', 'Audit Log'],
          ['smtp', 'SMTP Email'],
          ['transforms', 'Transform Sandbox'],
        ] as [AdminTab, string][]).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`settings-tab ${tab === id ? 'settings-tab-active' : ''}`}
            onClick={() => setTab(id)}
          >
            {label}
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

      {tab === 'organizations' && (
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

      {tab === 'pool' && (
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

      {tab === 'audit' && (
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

      {tab === 'smtp' && (
        <form onSubmit={handleSaveSmtp} className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">SMTP Email (Invitations)</h2>
              <p className="card-subtitle">Optional. Copyable one-time invitation links are always returned even if SMTP is disabled or fails.</p>
            </div>
          </div>
          <div className="card-body form-grid-2" style={{ gap: '14px' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', gridColumn: '1 / -1' }}>
              <input type="checkbox" checked={Boolean(smtp.enabled)} disabled={!canWrite} onChange={(e) => setSmtp({ ...smtp, enabled: e.target.checked })} />
              Enable SMTP invitation emails
            </label>
            <div className="field"><label className="field-label">Host</label><input className="input mono" disabled={!canWrite} value={smtp.host} onChange={(e) => setSmtp({ ...smtp, host: e.target.value })} placeholder="smtp.example.com" /></div>
            <div className="field"><label className="field-label">Port</label><input type="number" className="input mono" disabled={!canWrite} value={smtp.port} onChange={(e) => setSmtp({ ...smtp, port: e.target.value })} /></div>
            <div className="field"><label className="field-label">Username</label><input className="input mono" disabled={!canWrite} value={smtp.username} onChange={(e) => setSmtp({ ...smtp, username: e.target.value })} /></div>
            <div className="field"><label className="field-label">Password {smtp.has_password ? '(set — leave blank to keep)' : ''}</label><input type="password" className="input mono" disabled={!canWrite} value={smtp.password} onChange={(e) => setSmtp({ ...smtp, password: e.target.value })} /></div>
            <div className="field"><label className="field-label">From Email</label><input className="input mono" disabled={!canWrite} value={smtp.from_email} onChange={(e) => setSmtp({ ...smtp, from_email: e.target.value })} placeholder="noreply@example.com" /></div>
            <div className="field"><label className="field-label">App Base URL</label><input className="input mono" disabled={!canWrite} value={smtp.app_base_url} onChange={(e) => setSmtp({ ...smtp, app_base_url: e.target.value })} placeholder="https://hooks.example.com" /></div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', gridColumn: '1 / -1' }}>
              <input type="checkbox" checked={Boolean(smtp.secure)} disabled={!canWrite} onChange={(e) => setSmtp({ ...smtp, secure: e.target.checked })} />
              Use TLS/SSL (port 465)
            </label>
          </div>
          {canWrite && (
            <div className="card-footer" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input className="input" placeholder="Test recipient (optional)" value={smtpTestTo} onChange={(e) => setSmtpTestTo(e.target.value)} />
                <button type="button" className="btn btn-secondary btn-sm" onClick={handleTestSmtp}>Test SMTP</button>
              </div>
              <button type="submit" className="btn btn-primary btn-sm">Save SMTP</button>
            </div>
          )}
        </form>
      )}

      {tab === 'transforms' && (
        <form onSubmit={handleSaveTransformSettings} className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Transform Sandbox &amp; Organization VM Pools</h2>
              <p className="card-subtitle">Trade off efficiency (<code className="mono">vm-pool</code>) vs isolation (<code className="mono">isolated</code> / <code className="mono">disabled</code>). Per-organization overrides can be configured on the Organizations tab.</p>
            </div>
          </div>
          <div className="card-body form-grid-2" style={{ gap: '14px' }}>
            <div className="field">
              <label className="field-label">Default Mode</label>
              <select
                className="input"
                disabled={!canWrite}
                value={transformSettings.default_mode}
                onChange={(e) => setTransformSettings({ ...transformSettings, default_mode: e.target.value })}
              >
                <option value="vm">vm — fresh VM context per execution</option>
                <option value="vm-pool">vm-pool — per-organization pooled VM contexts</option>
                <option value="isolated">isolated — pluggable hard-sandbox adapter</option>
                <option value="disabled">disabled — disallow custom JS transforms</option>
              </select>
            </div>
            <div className="field">
              <label className="field-label">Max Pooled Contexts / Org</label>
              <input type="number" className="input mono" disabled={!canWrite} min={1} max={64} value={transformSettings.vm_pool_max_per_org} onChange={(e) => setTransformSettings({ ...transformSettings, vm_pool_max_per_org: e.target.value })} />
            </div>
            <div className="field">
              <label className="field-label">Max Uses Before Recycle</label>
              <input type="number" className="input mono" disabled={!canWrite} min={1} max={100000} value={transformSettings.vm_pool_max_uses} onChange={(e) => setTransformSettings({ ...transformSettings, vm_pool_max_uses: e.target.value })} />
            </div>
            <div className="field">
              <label className="field-label">Idle TTL (ms)</label>
              <input type="number" className="input mono" disabled={!canWrite} min={5000} value={transformSettings.vm_pool_idle_ttl_ms} onChange={(e) => setTransformSettings({ ...transformSettings, vm_pool_idle_ttl_ms: e.target.value })} />
            </div>
            {poolStats && (
              <div style={{ gridColumn: '1 / -1', fontSize: '12px', color: 'var(--text-secondary)' }}>
                Pool stats: {poolStats.active_orgs} org(s) · {poolStats.total_contexts} context(s) · {poolStats.hits} hits · {poolStats.misses} misses · {poolStats.recycles} recycles · {poolStats.errors} errors
              </div>
            )}
          </div>
          {canWrite && (
            <div className="card-footer">
              <button type="submit" className="btn btn-primary btn-sm">Save Transform Settings</button>
            </div>
          )}
        </form>
      )}
    </div>
  );
}
