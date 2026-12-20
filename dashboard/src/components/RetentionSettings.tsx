import React, { useState, useEffect } from 'react';
import { api } from '../api/client.ts';
import { DatabaseIcon, TrashIcon, XIcon } from './Icons.tsx';

interface RetentionConfig {
  enabled: boolean;
  retention_days: number;
  keep_dead_letter: boolean;
  cleanup_interval_minutes: number;
  batch_size: number;
}

interface RetentionStatus {
  last_run_at: string | null;
  last_deleted_events: number;
  last_vacuumed_at: string | null;
  db_size_bytes: number | null;
  total_events: number;
}

interface RetentionStateResponse {
  settings: RetentionConfig;
  defaults: RetentionConfig;
  is_customized: boolean;
  updated_at: string | null;
  status: RetentionStatus;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function RetentionSettings() {
  const [form, setForm] = useState<RetentionConfig | null>(null);
  const [defaults, setDefaults] = useState<RetentionConfig | null>(null);
  const [status, setStatus] = useState<RetentionStatus | null>(null);
  const [isCustomized, setIsCustomized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const applyResponse = (res: RetentionStateResponse) => {
    setForm(res.settings);
    setDefaults(res.defaults);
    setIsCustomized(res.is_customized);
    setStatus(res.status);
  };

  useEffect(() => {
    (async () => {
      try {
        setLoading(true);
        const res = (await api.getRetentionSettings()) as RetentionStateResponse;
        applyResponse(res);
      } catch (err: any) {
        setFeedback({ type: 'error', message: err.message || 'Failed to load retention settings.' });
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    try {
      setSaving(true);
      setFeedback(null);
      const res = (await api.updateRetentionSettings({ ...form })) as RetentionStateResponse;
      applyResponse(res);
      setFeedback({ type: 'success', message: 'Data retention settings saved.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save retention settings.' });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!window.confirm('Reset data retention settings to config defaults?')) return;
    try {
      setSaving(true);
      setFeedback(null);
      const res = (await api.resetRetentionSettings()) as RetentionStateResponse;
      applyResponse(res);
      setFeedback({ type: 'success', message: 'Retention settings reverted to config defaults.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to reset retention settings.' });
    } finally {
      setSaving(false);
    }
  };

  const handleRunCleanup = async (vacuum: boolean) => {
    const confirmMsg = vacuum
      ? 'Run cleanup now and compact the SQLite database (VACUUM)?\nVACUUM briefly blocks writes while reclaiming disk space.'
      : 'Run retention cleanup now for completed events past the retention window?';
    if (!window.confirm(confirmMsg)) return;

    try {
      setRunning(true);
      setFeedback(null);
      const res = await api.runRetentionCleanup(vacuum);
      if (res.state) {
        applyResponse(res.state);
      }
      setFeedback({
        type: 'success',
        message: `Cleanup complete: pruned ${res.deleted_events} event(s)${res.vacuumed ? ' and compacted database' : ''}.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Cleanup failed.' });
    } finally {
      setRunning(false);
    }
  };

  if (loading || !form) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading data retention settings...</div>;
  }

  return (
    <div className="card">
      <div className="card-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <DatabaseIcon size={15} style={{ color: 'var(--text-secondary)' }} />
          <div>
            <h2 className="card-title">Data Retention &amp; SQLite Cleanup</h2>
            <p className="card-subtitle">Prunes expired events in batches without deleting pending or retrying rows</p>
          </div>
        </div>
        <span className={`badge ${isCustomized ? 'badge-accent' : 'badge-neutral'}`}>
          {isCustomized ? 'Customized' : 'Defaults'}
        </span>
      </div>

      <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {feedback && (
          <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
            <span>{feedback.message}</span>
            <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
              <XIcon size={14} />
            </button>
          </div>
        )}

        {status && (
          <div className="kpi-grid-4">
            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
              <div className="field-hint">SQLite Size</div>
              <div className="mono" style={{ fontSize: '16px', fontWeight: 600, marginTop: '2px' }}>
                {formatBytes(status.db_size_bytes)}
              </div>
            </div>
            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
              <div className="field-hint">Stored Events</div>
              <div className="mono" style={{ fontSize: '16px', fontWeight: 600, marginTop: '2px' }}>
                {status.total_events.toLocaleString()}
              </div>
            </div>
            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
              <div className="field-hint">Last Cleanup</div>
              <div style={{ fontSize: '12px', fontWeight: 500, marginTop: '4px' }}>
                {status.last_run_at
                  ? `${new Date(status.last_run_at).toLocaleString()} (${status.last_deleted_events} pruned)`
                  : 'Not run yet'}
              </div>
            </div>
            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
              <div className="field-hint">Last VACUUM</div>
              <div style={{ fontSize: '12px', fontWeight: 500, marginTop: '4px' }}>
                {status.last_vacuumed_at ? new Date(status.last_vacuumed_at).toLocaleString() : 'Never'}
              </div>
            </div>
          </div>
        )}

        <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ display: 'flex', gap: '20px', flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12.5px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
              Enable automatic cleanup
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12.5px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={form.keep_dead_letter}
                onChange={(e) => setForm({ ...form, keep_dead_letter: e.target.checked })}
              />
              Preserve dead-letter events
            </label>
          </div>

          <div className="form-grid-3">
            <div className="field">
              <label htmlFor="retention-days" className="field-label">Retention Days</label>
              <input
                id="retention-days"
                type="number"
                className="input mono"
                min={1}
                max={3650}
                value={form.retention_days}
                onChange={(e) => setForm({ ...form, retention_days: parseInt(e.target.value, 10) || 1 })}
                required
              />
              <span className="field-hint">Default: {defaults?.retention_days} days</span>
            </div>

            <div className="field">
              <label htmlFor="cleanup-interval" className="field-label">Cleanup Interval (min)</label>
              <input
                id="cleanup-interval"
                type="number"
                className="input mono"
                min={5}
                max={1440}
                value={form.cleanup_interval_minutes}
                onChange={(e) => setForm({ ...form, cleanup_interval_minutes: parseInt(e.target.value, 10) || 5 })}
                required
              />
              <span className="field-hint">Default: {defaults?.cleanup_interval_minutes}m</span>
            </div>

            <div className="field">
              <label htmlFor="cleanup-batch-size" className="field-label">Batch Size</label>
              <input
                id="cleanup-batch-size"
                type="number"
                className="input mono"
                min={50}
                max={5000}
                value={form.batch_size}
                onChange={(e) => setForm({ ...form, batch_size: parseInt(e.target.value, 10) || 50 })}
                required
              />
              <span className="field-hint">Rows/batch · def {defaults?.batch_size}</span>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', paddingTop: '2px' }}>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button type="submit" className="btn btn-primary btn-sm" disabled={saving || running}>
                {saving ? 'Saving...' : 'Save Retention Settings'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleReset}
                disabled={saving || running || !isCustomized}
              >
                Reset Defaults
              </button>
            </div>

            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleRunCleanup(false)}
                disabled={saving || running}
              >
                <TrashIcon size={12} />
                {running ? 'Running...' : 'Run Cleanup Now'}
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => handleRunCleanup(true)}
                disabled={saving || running}
              >
                Cleanup &amp; Compact DB
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
