import React, { useState, useEffect } from 'react';
import { api } from '../api/client.ts';
import { HelpTooltip } from './HelpTooltip.tsx';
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
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '860px' }}>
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
          <div className="stat-card">
            <span className="stat-label">
              SQLite Size
              <HelpTooltip
                label="SQLite Size"
                text="Combined size of the main SQLite database file and its WAL log on disk. Run Cleanup & Compact DB to shrink after large deletions."
              />
            </span>
            <span className="stat-value mono" style={{ fontSize: '20px' }}>{formatBytes(status.db_size_bytes)}</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">Stored Events</span>
            <span className="stat-value mono" style={{ fontSize: '20px' }}>{status.total_events.toLocaleString()}</span>
          </div>
          <div className="stat-card">
            <span className="stat-label">Last Cleanup</span>
            <span style={{ fontSize: '12.5px', fontWeight: 500, color: 'var(--text-primary)' }}>
              {status.last_run_at ? new Date(status.last_run_at).toLocaleString() : 'Not run yet'}
            </span>
            {status.last_run_at && (
              <span className="stat-meta">{status.last_deleted_events} pruned</span>
            )}
          </div>
          <div className="stat-card">
            <span className="stat-label">Last VACUUM</span>
            <span style={{ fontSize: '12.5px', fontWeight: 500, color: 'var(--text-primary)' }}>
              {status.last_vacuumed_at ? new Date(status.last_vacuumed_at).toLocaleString() : 'Never'}
            </span>
          </div>
        </div>
      )}

      <form onSubmit={handleSave} className="card">
        <div className="card-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <DatabaseIcon size={15} style={{ color: 'var(--text-secondary)' }} />
            <div>
              <h2 className="card-title">Retention Policy</h2>
              <p className="card-subtitle">Automatically delete old completed events to keep SQLite lean</p>
            </div>
          </div>
          <span className={`badge ${isCustomized ? 'badge-accent' : 'badge-neutral'}`}>
            {isCustomized ? 'Customized' : 'Defaults'}
          </span>
        </div>

        <div className="card-body" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer', alignSelf: 'flex-start' }}>
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
              <span>Enable automatic cleanup</span>
              <HelpTooltip
                label="Enable automatic cleanup"
                text="When enabled, hookdash periodically prunes expired events in the background. Pending and retrying events are never deleted."
                defaultValue={defaults?.enabled ? 'On' : 'Off'}
              />
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer', alignSelf: 'flex-start' }}>
              <input
                type="checkbox"
                checked={form.keep_dead_letter}
                onChange={(e) => setForm({ ...form, keep_dead_letter: e.target.checked })}
              />
              <span>Preserve dead-letter events</span>
              <HelpTooltip
                label="Preserve dead-letter events"
                text="When checked, events that failed all retries remain stored even after the retention period so you can still inspect and replay them."
                defaultValue={defaults?.keep_dead_letter ? 'On' : 'Off'}
              />
            </label>
          </div>

          <div className="form-grid-3" style={{ gap: '16px' }}>
            <div className="field">
              <div className="setting-row-head">
                <span className="setting-label-group">
                  <label htmlFor="retention-days" className="field-label">Retention Days</label>
                  <HelpTooltip
                    label="Retention Days"
                    text="How many days to keep completed webhook events and their delivery logs before automatic deletion."
                    defaultValue={`${defaults?.retention_days} days`}
                    range="1 – 3650"
                  />
                </span>
                <span className="setting-unit">{form.retention_days}d</span>
              </div>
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
            </div>

            <div className="field">
              <div className="setting-row-head">
                <span className="setting-label-group">
                  <label htmlFor="cleanup-interval" className="field-label">Cleanup Interval (min)</label>
                  <HelpTooltip
                    label="Cleanup Interval"
                    text="How often the background retention job wakes up to check for expired events."
                    defaultValue={`${defaults?.cleanup_interval_minutes}m`}
                    range="5m – 24h"
                  />
                </span>
                <span className="setting-unit">{form.cleanup_interval_minutes}m</span>
              </div>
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
            </div>

            <div className="field">
              <div className="setting-row-head">
                <span className="setting-label-group">
                  <label htmlFor="cleanup-batch-size" className="field-label">Batch Size</label>
                  <HelpTooltip
                    label="Batch Size"
                    text="Maximum rows deleted per transaction. Smaller batches keep webhook ingestion and deliveries responsive during large cleanups."
                    defaultValue={`${defaults?.batch_size}`}
                    range="50 – 5000"
                  />
                </span>
                <span className="setting-unit">{form.batch_size} rows</span>
              </div>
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
            </div>
          </div>
        </div>

        <div className="card-footer">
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
            <HelpTooltip
              label="Cleanup & Compact DB"
              text="Deletes expired events and then runs SQLite VACUUM to physically shrink the database file on disk. Writes pause briefly during VACUUM."
            />
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleReset}
              disabled={saving || running || !isCustomized}
            >
              Reset Defaults
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving || running}>
              {saving ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
