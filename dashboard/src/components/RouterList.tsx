import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { api } from '../api/client.ts';
import { downloadJsonFile, todayDateTag } from '../utils/download.ts';
import {
  EditIcon,
  LockIcon,
  TrashIcon,
  UnlockIcon,
  XIcon,
} from './Icons.tsx';
import { formatTimestamp, formatTimestampTime } from '../utils/jsonHighlight.ts';

export interface RouterItem {
  id: string;
  name: string;
  notes?: string | null;
  event_filter?: string[] | null;
  transform_script?: string | null;
  transform_failure_policy?: 'passthrough' | 'park';
  is_default: boolean;
  active: boolean;
  source_ids: string[];
  endpoint_ids: string[];
  source_count: number;
  endpoint_count: number;
  locked?: boolean;
  is_locked?: boolean;
  temporarily_unlocked?: boolean;
  unlocked_until?: string | null;
  locked_by?: string | null;
}

interface RouterListProps {
  onCreate: () => void;
  onEdit: (id: string) => void;
  onImported?: () => void;
  isAdmin?: boolean;
}

export function RouterList({ onCreate, onEdit, onImported, isAdmin = true }: RouterListProps) {
  const [routers, setRouters] = useState<RouterItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const handleExportRouters = async () => {
    try {
      setFeedback(null);
      const data = await api.exportRouters();
      const filename = `hookrelay-routers-${todayDateTag()}.json`;
      downloadJsonFile(data, filename);
      setFeedback({
        type: 'success',
        message: `Exported ${data.routers?.length ?? 0} router(s), ${data.sources?.length ?? 0} source(s), and ${data.endpoints?.length ?? 0} endpoint(s) to ${filename}.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Export failed: ${err.message}` });
    }
  };

  const handleImportRoutersFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      setFeedback(null);
      const parsed = JSON.parse(await file.text());
      const res = await api.importRouters(parsed);
      await fetchRouters();
      onImported?.();
      const errNote = res.errors?.length ? ` (${res.errors.length} error(s): ${res.errors.slice(0, 2).join('; ')})` : '';
      const sourceNote = res.sources
        ? ` Sources: ${res.sources.created} created, ${res.sources.updated} updated.`
        : '';
      const endpointNote = res.endpoints
        ? ` Endpoints: ${res.endpoints.created} created, ${res.endpoints.updated} updated.`
        : '';
      setFeedback({
        type: res.skipped > 0 && res.created === 0 && res.updated === 0 ? 'error' : 'success',
        message: `Imported routers: ${res.created} created, ${res.updated} updated, ${res.skipped} skipped.${sourceNote}${endpointNote}${errNote}`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Import failed: ${err.message}` });
    }
  };

  const fetchRouters = async () => {
    try {
      setLoading(true);
      const data = await api.getRouters();
      setRouters(Array.isArray(data) ? data : []);
      setError(null);
    } catch (err: any) {
      setError(err.message || 'Failed to load routers');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchRouters();
  }, []);

  const handleToggleActive = async (router: RouterItem) => {
    if (router.is_locked) {
      setFeedback({
        type: 'error',
        message: `Router "${router.name}" is locked. An admin must temporarily unlock it first.`,
      });
      return;
    }
    try {
      setFeedback(null);
      await api.updateRouter(router.id, { active: !router.active });
      await fetchRouters();
      setFeedback({
        type: 'success',
        message: !router.active
          ? `Router "${router.name}" enabled.`
          : `Router "${router.name}" disabled. Matching events will skip this router.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Failed to update status: ${err.message}` });
    }
  };

  const handleLock = async (router: RouterItem) => {
    try {
      setFeedback(null);
      await api.lockRouter(router.id);
      await fetchRouters();
      setFeedback({ type: 'success', message: `Locked router "${router.name}".` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to lock router.' });
    }
  };

  const handleTempUnlock = async (router: RouterItem) => {
    const raw = window.prompt(`Temporarily unlock "${router.name}" for how many hours? (0.25 – 168)`, '4');
    if (raw === null) return;
    const hours = Number(raw);
    if (!Number.isFinite(hours) || hours < 0.25 || hours > 168) {
      setFeedback({ type: 'error', message: 'Enter a number of hours between 0.25 and 168.' });
      return;
    }
    try {
      setFeedback(null);
      const updated = await api.unlockRouter(router.id, { duration_hours: hours });
      await fetchRouters();
      const untilStr = updated.unlocked_until ? formatTimestamp(updated.unlocked_until) : `${hours}h`;
      setFeedback({ type: 'success', message: `Temporarily unlocked "${router.name}" until ${untilStr}.` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to unlock router.' });
    }
  };

  const handleExportRouter = async (router: RouterItem) => {
    try {
      setFeedback(null);
      const data = await api.exportRouter(router.id);
      const filename = `hookrelay-router-${router.name}-${todayDateTag()}.json`;
      downloadJsonFile(data, filename);
      setFeedback({
        type: 'success',
        message: `Exported router "${router.name}" with ${data.sources?.length ?? 0} source(s) and ${data.endpoints?.length ?? 0} endpoint(s).`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Export failed: ${err.message}` });
    }
  };

  const handleDelete = async (router: RouterItem) => {
    if (router.is_default) {
      setFeedback({ type: 'error', message: 'The default router cannot be deleted. Disable it or edit its membership instead.' });
      return;
    }
    if (!window.confirm(`Delete router "${router.name}"? Pending deliveries for this router will be removed.`)) return;
    try {
      setFeedback(null);
      await api.deleteRouter(router.id);
      await fetchRouters();
      setFeedback({ type: 'success', message: `Router "${router.name}" deleted.` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to delete router.' });
    }
  };

  if (loading) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading routers...</div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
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
            <h2 className="card-title">Routers</h2>
            <p className="card-subtitle">Map sources to endpoints and apply the first transform</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <input
              ref={importInputRef}
              type="file"
              accept="application/json,.json"
              style={{ display: 'none' }}
              onChange={handleImportRoutersFile}
            />
            {isAdmin && (
              <>
                <button type="button" className="btn btn-secondary btn-xs" onClick={handleExportRouters}>
                  Export
                </button>
                <button type="button" className="btn btn-secondary btn-xs" onClick={() => importInputRef.current?.click()}>
                  Import
                </button>
              </>
            )}
            <span className="badge badge-neutral mono">{routers.length} total</span>
            <button type="button" className="btn btn-primary btn-xs" onClick={onCreate}>
              + New Router
            </button>
          </div>
        </div>

        {error && (
          <div style={{ padding: '12px 18px', color: 'var(--error-text)', fontSize: '12px' }}>{error}</div>
        )}

        <div className="table-wrap">
          <table className="data-table" style={{ minWidth: '640px' }}>
            <thead>
              <tr>
                <th>Router</th>
                <th>Sources</th>
                <th>Endpoints</th>
                <th>Status</th>
                <th style={{ textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {routers.length === 0 ? (
                <tr>
                  <td colSpan={5}>
                    <div className="empty-state">
                      <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>No routers yet</span>
                      <span style={{ fontSize: '12px' }}>Create a router to map sources to endpoints.</span>
                    </div>
                  </td>
                </tr>
              ) : (
                routers.map((router) => (
                  <tr key={router.id} style={router.active ? undefined : { opacity: 0.65 }}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{router.name}</span>
                        {router.is_default && (
                          <span className="badge badge-accent" style={{ fontSize: '10px', padding: '0 6px' }}>Default</span>
                        )}
                        {router.is_locked && (
                          <span className="badge badge-pending" style={{ fontSize: '10px', padding: '0 6px', gap: '3px' }}>
                            <LockIcon size={9} /> Locked
                          </span>
                        )}
                        {router.temporarily_unlocked && router.unlocked_until && (
                          <span className="badge badge-accent" style={{ fontSize: '10px', padding: '0 6px', gap: '3px' }}>
                            <UnlockIcon size={9} /> Unlocked until {formatTimestampTime(router.unlocked_until)}
                          </span>
                        )}
                      </div>
                      {router.notes && (
                        <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '3px', maxWidth: '460px' }} title={router.notes}>
                          {router.notes.length > 140 ? `${router.notes.slice(0, 140)}…` : router.notes}
                        </div>
                      )}
                      {router.event_filter && router.event_filter.length > 0 && (
                        <div style={{ marginTop: '4px', display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                          {router.event_filter.map((filter) => (
                            <span key={filter} className="badge badge-accent mono" style={{ fontSize: '10px', padding: '1px 6px' }}>
                              {filter}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="mono" style={{ fontSize: '12px' }}>{router.source_count}</td>
                    <td className="mono" style={{ fontSize: '12px' }}>{router.endpoint_count}</td>
                    <td>
                      <button
                        type="button"
                        onClick={() => handleToggleActive(router)}
                        disabled={Boolean(router.is_locked)}
                        className={`toggle-pill ${router.active ? 'toggle-pill-active' : ''}`}
                        aria-label={router.active ? `Disable router ${router.name}` : `Enable router ${router.name}`}
                      >
                        <span className="badge-dot" style={{ background: router.active ? 'var(--success-color)' : 'var(--text-muted)' }} />
                        {router.active ? 'Enabled' : 'Disabled'}
                      </button>
                    </td>
                    <td>
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '4px' }}>
                        {isAdmin && (
                          router.is_locked ? (
                            <button type="button" className="btn btn-secondary btn-xs" onClick={() => handleTempUnlock(router)} title="Temporarily unlock">
                              <UnlockIcon size={11} /> Unlock
                            </button>
                          ) : (
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleLock(router)} title="Lock router">
                              <LockIcon size={12} />
                            </button>
                          )
                        )}
                        {isAdmin && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-xs"
                            onClick={() => handleExportRouter(router)}
                            title="Export router with connected sources and endpoints"
                          >
                            Export
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs"
                          onClick={() => onEdit(router.id)}
                          disabled={Boolean(router.is_locked)}
                          title={router.is_locked ? 'Locked — unlock first to edit' : 'Edit router'}
                        >
                          <EditIcon size={12} />
                        </button>
                        {!router.is_default && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-xs"
                            style={{ color: 'var(--error-text)' }}
                            onClick={() => handleDelete(router)}
                            disabled={Boolean(router.is_locked)}
                            title={router.is_locked ? 'Locked — unlock first to delete' : 'Delete router'}
                          >
                            <TrashIcon size={12} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
