import { useState, useEffect } from 'react';
import { api } from '../api/client.ts';
import { SideDrawer } from './SideDrawer.tsx';
import { EditIcon, TrashIcon, XIcon } from './Icons.tsx';

export interface WorkspaceSummary {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  is_default: boolean;
  source_count?: number;
  endpoint_count?: number;
  event_count?: number;
  auth_token_count?: number;
  cron_job_count?: number;
  created_at: string;
  updated_at: string;
}

interface WorkspaceSettingsProps {
  activeWorkspaceSlug: string;
  isAdmin: boolean;
  onWorkspacesChanged: (nextSlug?: string) => void;
}

export function WorkspaceSettings({
  activeWorkspaceSlug,
  isAdmin,
  onWorkspacesChanged,
}: WorkspaceSettingsProps) {
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editing, setEditing] = useState<WorkspaceSummary | null>(null);
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);

  const loadWorkspaces = async () => {
    try {
      setLoading(true);
      const list = await api.getWorkspaces();
      setWorkspaces(Array.isArray(list) ? list : []);
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load workspaces.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadWorkspaces();
  }, []);

  const openCreate = () => {
    setEditing(null);
    setSlug('');
    setName('');
    setDescription('');
    setDrawerOpen(true);
    setFeedback(null);
  };

  const openEdit = (ws: WorkspaceSummary) => {
    setEditing(ws);
    setSlug(ws.slug);
    setName(ws.name);
    setDescription(ws.description || '');
    setDrawerOpen(true);
    setFeedback(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSaving(true);
      setFeedback(null);
      if (editing) {
        await api.updateWorkspace(editing.id, {
          name: name.trim(),
          description: description.trim() || null,
        });
        setFeedback({ type: 'success', message: `Updated workspace "${name.trim()}".` });
        setDrawerOpen(false);
        await loadWorkspaces();
        onWorkspacesChanged();
      } else {
        const created = await api.createWorkspace({
          slug: slug.trim().toLowerCase(),
          name: name.trim(),
          description: description.trim() || null,
        });
        setFeedback({
          type: 'success',
          message: `Created workspace "${created.name}". Webhook base path: /webhook/${created.slug}/:source`,
        });
        setDrawerOpen(false);
        await loadWorkspaces();
        onWorkspacesChanged(created.slug);
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save workspace.' });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (ws: WorkspaceSummary) => {
    if (ws.is_default) return;
    const confirmed = window.confirm(
      `Delete workspace "${ws.name}" (${ws.slug})?\n\nThis will permanently delete all sources (${ws.source_count ?? 0}), endpoints (${ws.endpoint_count ?? 0}), events (${ws.event_count ?? 0}), auth tokens (${ws.auth_token_count ?? 0}), and cron jobs (${ws.cron_job_count ?? 0}) inside it.`,
    );
    if (!confirmed) return;

    try {
      await api.deleteWorkspace(ws.id);
      setFeedback({ type: 'success', message: `Deleted workspace "${ws.name}".` });
      await loadWorkspaces();
      onWorkspacesChanged(activeWorkspaceSlug === ws.slug ? 'default' : undefined);
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to delete workspace.' });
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
            <h2 className="card-title">Workspaces / Projects</h2>
            <p className="card-subtitle">
              Isolate sources, endpoints, events, auth tokens, saved filters, and cron jobs per project.
              Webhooks route via <code className="mono">/webhook/&lt;workspace&gt;/&lt;source&gt;</code>{' '}
              (or <code className="mono">/webhook/&lt;source&gt;</code> for <code className="mono">default</code>).
            </p>
          </div>
          {isAdmin && (
            <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>
              + New Workspace
            </button>
          )}
        </div>

        <div className="card-body" style={{ padding: 0, overflowX: 'auto' }}>
          {loading ? (
            <div style={{ padding: '24px', color: 'var(--text-muted)', fontSize: '13px' }}>
              Loading workspaces...
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Workspace</th>
                  <th>Slug / Webhook Prefix</th>
                  <th style={{ textAlign: 'right' }}>Sources</th>
                  <th style={{ textAlign: 'right' }}>Endpoints</th>
                  <th style={{ textAlign: 'right' }}>Events</th>
                  <th style={{ textAlign: 'right' }}>Tokens</th>
                  <th style={{ textAlign: 'right' }}>Crons</th>
                  <th style={{ width: '140px', textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {workspaces.map((ws) => {
                  const isActive = ws.slug === activeWorkspaceSlug;
                  return (
                    <tr key={ws.id}>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <span style={{ fontWeight: 600 }}>{ws.name}</span>
                          {ws.is_default && <span className="badge badge-neutral">default</span>}
                          {isActive && <span className="badge badge-accent">active</span>}
                        </div>
                        {ws.description && (
                          <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '2px' }}>
                            {ws.description}
                          </div>
                        )}
                      </td>
                      <td>
                        <code className="mono" style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                          /webhook/{ws.slug}/:source
                        </code>
                      </td>
                      <td style={{ textAlign: 'right' }}>{ws.source_count ?? 0}</td>
                      <td style={{ textAlign: 'right' }}>{ws.endpoint_count ?? 0}</td>
                      <td style={{ textAlign: 'right' }}>{ws.event_count ?? 0}</td>
                      <td style={{ textAlign: 'right' }}>{ws.auth_token_count ?? 0}</td>
                      <td style={{ textAlign: 'right' }}>{ws.cron_job_count ?? 0}</td>
                      <td style={{ textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', gap: '4px' }}>
                          {!isActive && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              onClick={() => onWorkspacesChanged(ws.slug)}
                            >
                              Switch
                            </button>
                          )}
                          {isAdmin && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => openEdit(ws)}
                              title="Edit workspace"
                            >
                              <EditIcon size={12} />
                            </button>
                          )}
                          {isAdmin && !ws.is_default && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => handleDelete(ws)}
                              title="Delete workspace"
                              style={{ color: 'var(--error-text)' }}
                            >
                              <TrashIcon size={12} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <SideDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={editing ? `Edit "${editing.name}"` : 'New Workspace'}
        subtitle={
          editing
            ? 'Slug is immutable to keep incoming webhook URLs stable'
            : 'Create an isolated project namespace for sources, endpoints, events, and tokens'
        }
        width="440px"
      >
        <form onSubmit={handleSave} style={{ padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div className="field">
            <label htmlFor="ws-slug" className="field-label">Slug</label>
            <input
              id="ws-slug"
              type="text"
              className="input mono"
              value={slug}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
              placeholder="billing-prod"
              required
              disabled={Boolean(editing) || saving}
            />
            <span className="field-hint">
              Webhook path: <code className="mono">/webhook/{slug || 'billing-prod'}/&lt;source&gt;</code>
            </span>
          </div>

          <div className="field">
            <label htmlFor="ws-name" className="field-label">Display Name</label>
            <input
              id="ws-name"
              type="text"
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Billing (Production)"
              required
              disabled={saving}
            />
          </div>

          <div className="field">
            <label htmlFor="ws-desc" className="field-label">Description</label>
            <textarea
              id="ws-desc"
              className="input"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional note about this project or environment"
              disabled={saving}
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '8px' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDrawerOpen(false)} disabled={saving}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? 'Saving...' : editing ? 'Save Changes' : 'Create Workspace'}
            </button>
          </div>
        </form>
      </SideDrawer>
    </div>
  );
}
