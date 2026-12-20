import React, { useState, useEffect } from 'react';
import { api } from '../api/client.ts';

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
    <div className="glass" style={{ padding: '24px', borderRadius: '12px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '16px', flexWrap: 'wrap' }}>
        <div>
          <h2 style={{ fontSize: '18px', fontWeight: 600 }}>Data Retention &amp; SQLite Cleanup</h2>
          <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '4px' }}>
            Automatically prune old webhook events in small batches. Pending and retrying events are never deleted.
          </p>
        </div>
        <span
          style={{
            fontSize: '12px',
            padding: '3px 10px',
            borderRadius: '9999px',
            background: isCustomized ? 'rgba(59, 130, 246, 0.12)' : 'rgba(255, 255, 255, 0.05)',
            color: isCustomized ? 'var(--accent-color)' : 'var(--text-secondary)',
            border: `1px solid ${isCustomized ? 'rgba(59, 130, 246, 0.25)' : 'var(--border-color)'}`,
          }}
        >
          {isCustomized ? 'Customized (Dashboard Override)' : 'Using Config Defaults'}
        </span>
      </div>

      {/* Live DB stats strip */}
      {status && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
            gap: '12px',
            padding: '14px',
            borderRadius: '8px',
            background: 'rgba(255, 255, 255, 0.02)',
            border: '1px solid var(--border-color)',
            fontSize: '12px',
          }}
        >
          <div>
            <div style={{ color: 'var(--text-muted)' }}>SQLite Size</div>
            <div style={{ fontSize: '16px', fontWeight: 600, fontFamily: 'var(--font-mono)', marginTop: '2px' }}>
              {formatBytes(status.db_size_bytes)}
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--text-muted)' }}>Stored Events</div>
            <div style={{ fontSize: '16px', fontWeight: 600, fontFamily: 'var(--font-mono)', marginTop: '2px' }}>
              {status.total_events.toLocaleString()}
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--text-muted)' }}>Last Cleanup</div>
            <div style={{ fontSize: '13px', fontWeight: 500, marginTop: '4px' }}>
              {status.last_run_at
                ? `${new Date(status.last_run_at).toLocaleString()} (${status.last_deleted_events} pruned)`
                : 'Not run yet'}
            </div>
          </div>
          <div>
            <div style={{ color: 'var(--text-muted)' }}>Last Compact (VACUUM)</div>
            <div style={{ fontSize: '13px', fontWeight: 500, marginTop: '4px' }}>
              {status.last_vacuumed_at ? new Date(status.last_vacuumed_at).toLocaleString() : 'Never'}
            </div>
          </div>
        </div>
      )}

      {feedback && (
        <div
          style={{
            padding: '12px 16px',
            borderRadius: '8px',
            border: `1px solid ${feedback.type === 'success' ? 'rgba(16, 185, 129, 0.35)' : 'rgba(239, 68, 68, 0.35)'}`,
            background: feedback.type === 'success' ? 'rgba(16, 185, 129, 0.08)' : 'rgba(239, 68, 68, 0.08)',
            color: feedback.type === 'success' ? 'var(--success-color)' : 'var(--error-color)',
            fontSize: '13px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>{feedback.message}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            style={{ background: 'transparent', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: '16px' }}
            aria-label="Dismiss message"
          >
            ×
          </button>
        </div>
      )}

      <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div style={{ display: 'flex', gap: '24px', flexWrap: 'wrap' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
            />
            Enable automatic cleanup
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={form.keep_dead_letter}
              onChange={(e) => setForm({ ...form, keep_dead_letter: e.target.checked })}
            />
            Preserve dead-letter events
          </label>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label htmlFor="retention-days" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
              Retention Days
            </label>
            <input
              id="retention-days"
              type="number"
              className="input"
              min={1}
              max={3650}
              value={form.retention_days}
              onChange={(e) => setForm({ ...form, retention_days: parseInt(e.target.value, 10) || 1 })}
              required
            />
            <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
              Default: {defaults?.retention_days} days
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label htmlFor="cleanup-interval" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
              Cleanup Interval (minutes)
            </label>
            <input
              id="cleanup-interval"
              type="number"
              className="input"
              min={5}
              max={1440}
              value={form.cleanup_interval_minutes}
              onChange={(e) => setForm({ ...form, cleanup_interval_minutes: parseInt(e.target.value, 10) || 5 })}
              required
            />
            <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
              Default: {defaults?.cleanup_interval_minutes}m
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <label htmlFor="cleanup-batch-size" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
              Batch Size
            </label>
            <input
              id="cleanup-batch-size"
              type="number"
              className="input"
              min={50}
              max={5000}
              value={form.batch_size}
              onChange={(e) => setForm({ ...form, batch_size: parseInt(e.target.value, 10) || 50 })}
              required
            />
            <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
              Rows per batch · Default: {defaults?.batch_size}
            </span>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '4px' }}>
          <button type="submit" className="btn btn-primary" disabled={saving || running}>
            {saving ? 'Saving...' : 'Save Retention Settings'}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleReset}
            disabled={saving || running || !isCustomized}
            style={{ opacity: !isCustomized ? 0.5 : 1, cursor: !isCustomized ? 'not-allowed' : 'pointer' }}
          >
            Reset Defaults
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => handleRunCleanup(false)}
            disabled={saving || running}
          >
            {running ? 'Running...' : 'Run Cleanup Now'}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => handleRunCleanup(true)}
            disabled={saving || running}
          >
            Cleanup &amp; Compact DB
          </button>
        </div>
      </form>
    </div>
  );
}
