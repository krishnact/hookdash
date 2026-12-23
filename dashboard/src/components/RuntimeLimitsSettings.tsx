import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client.ts';
import { HelpTooltip } from './HelpTooltip.tsx';
import { XIcon } from './Icons.tsx';

interface RuntimeLimitsConfig {
  spool_pending_warn_threshold: number;
  spool_rejected_warn_threshold: number;
  spool_rejected_max_files: number;
  spool_rejected_retention_days: number;
  allow_webhook_loops: boolean;
  metrics_public: boolean;
  shutdown_pre_stop_ms: number;
  shutdown_drain_timeout_ms: number;
}

interface RuntimeLimitsState {
  settings: RuntimeLimitsConfig;
  defaults: RuntimeLimitsConfig;
  is_customized: boolean;
  updated_at: string | null;
}

interface RuntimeLimitsSettingsProps {
  readOnly?: boolean;
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms === 0) return '0s';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`;
}

export function RuntimeLimitsSettings({ readOnly = false }: RuntimeLimitsSettingsProps) {
  const [form, setForm] = useState<RuntimeLimitsConfig | null>(null);
  const [savedForm, setSavedForm] = useState<RuntimeLimitsConfig | null>(null);
  const [defaults, setDefaults] = useState<RuntimeLimitsConfig | null>(null);
  const [isCustomized, setIsCustomized] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const applyResponse = (res: RuntimeLimitsState) => {
    setForm(res.settings);
    setSavedForm(res.settings);
    setDefaults(res.defaults);
    setIsCustomized(res.is_customized);
    setUpdatedAt(res.updated_at);
  };

  useEffect(() => {
    (async () => {
      try {
        setLoading(true);
        const res = (await api.getRuntimeLimits()) as RuntimeLimitsState;
        applyResponse(res);
      } catch (err: any) {
        setFeedback({ type: 'error', message: err.message || 'Failed to load runtime limits.' });
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const isDirty = useMemo(() => {
    if (!form || !savedForm) return false;
    return JSON.stringify(form) !== JSON.stringify(savedForm);
  }, [form, savedForm]);

  const updateNumber = (key: keyof RuntimeLimitsConfig, rawValue: string) => {
    const parsed = Number.parseInt(rawValue, 10);
    setForm((prev) => (prev ? { ...prev, [key]: Number.isNaN(parsed) ? 0 : parsed } : prev));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form || readOnly) return;
    try {
      setSaving(true);
      setFeedback(null);
      const res = (await api.saveRuntimeLimits(form)) as RuntimeLimitsState;
      applyResponse(res);
      setFeedback({
        type: 'success',
        message: 'Runtime limits saved to PostgreSQL and applied live without restarting.',
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save runtime limits.' });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (readOnly) return;
    if (!window.confirm('Reset all runtime limits back to the starting ENV variable defaults?')) {
      return;
    }
    try {
      setResetting(true);
      setFeedback(null);
      const res = (await api.resetRuntimeLimits()) as RuntimeLimitsState;
      applyResponse(res);
      setFeedback({
        type: 'success',
        message: 'Runtime limits reverted to starting ENV variable defaults.',
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to reset runtime limits.' });
    } finally {
      setResetting(false);
    }
  };

  if (loading || !form || !defaults) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading runtime limits...</div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '880px' }}>
      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      <form onSubmit={handleSave} className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Runtime Limits &amp; Controls</h2>
            <p className="card-subtitle">
              Environment variables provide starting defaults only. Changes saved here persist in PostgreSQL and take effect immediately without restart.
            </p>
          </div>
          <span className={`badge ${isCustomized ? 'badge-accent' : 'badge-neutral'}`}>
            {isCustomized ? 'DB Override' : 'ENV Defaults'}
          </span>
        </div>

        <div className="card-body" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* Disk Spool Limits */}
          <div>
            <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '12px' }}>
              Disk Spool &amp; Recycle Bin
            </div>
            <div className="form-grid-2" style={{ gap: '16px' }}>
              <div className="field">
                <div className="setting-row-head">
                  <span className="setting-label-group">
                    <label htmlFor="limit-pending-warn" className="field-label">Pending Warn Threshold</label>
                    <HelpTooltip
                      label="Pending Warn Threshold"
                      text="Shows the amber warning banner and sets hookrelay_spool_warning=1 when pending spool files reach this count. Starting ENV: SPOOL_PENDING_WARN_THRESHOLD."
                      defaultValue={defaults.spool_pending_warn_threshold.toLocaleString()}
                      range="1 – 10,000,000"
                    />
                  </span>
                </div>
                <input
                  id="limit-pending-warn"
                  type="number"
                  className="input mono"
                  min={1}
                  max={10_000_000}
                  value={form.spool_pending_warn_threshold}
                  onChange={(e) => updateNumber('spool_pending_warn_threshold', e.target.value)}
                  disabled={readOnly || saving || resetting}
                  required
                />
              </div>

              <div className="field">
                <div className="setting-row-head">
                  <span className="setting-label-group">
                    <label htmlFor="limit-rejected-warn" className="field-label">Rejected Warn Threshold</label>
                    <HelpTooltip
                      label="Rejected Warn Threshold"
                      text="Shows the amber warning banner and sets hookrelay_spool_warning=1 when spool/rejected files reach this count. Starting ENV: SPOOL_REJECTED_WARN_THRESHOLD."
                      defaultValue={defaults.spool_rejected_warn_threshold.toLocaleString()}
                      range="1 – 10,000,000"
                    />
                  </span>
                </div>
                <input
                  id="limit-rejected-warn"
                  type="number"
                  className="input mono"
                  min={1}
                  max={10_000_000}
                  value={form.spool_rejected_warn_threshold}
                  onChange={(e) => updateNumber('spool_rejected_warn_threshold', e.target.value)}
                  disabled={readOnly || saving || resetting}
                  required
                />
              </div>

              <div className="field">
                <div className="setting-row-head">
                  <span className="setting-label-group">
                    <label htmlFor="limit-rejected-max" className="field-label">Rejected Max Files (Soft Cap)</label>
                    <HelpTooltip
                      label="Rejected Max Files"
                      text="When spool/rejected reaches this count, further rejected events are moved safely to spool/recycle-bin (never deleted). Set 0 to archive immediately. Starting ENV: SPOOL_REJECTED_MAX_FILES."
                      defaultValue={defaults.spool_rejected_max_files.toLocaleString()}
                      range="0 – 10,000,000"
                    />
                  </span>
                </div>
                <input
                  id="limit-rejected-max"
                  type="number"
                  className="input mono"
                  min={0}
                  max={10_000_000}
                  value={form.spool_rejected_max_files}
                  onChange={(e) => updateNumber('spool_rejected_max_files', e.target.value)}
                  disabled={readOnly || saving || resetting}
                  required
                />
              </div>

              <div className="field">
                <div className="setting-row-head">
                  <span className="setting-label-group">
                    <label htmlFor="limit-rejected-days" className="field-label">Rejected Archive Age (days)</label>
                    <HelpTooltip
                      label="Rejected Archive Age"
                      text="Hourly background job moves rejected files older than this many days into spool/recycle-bin. Set 0 to disable age-based archiving. Starting ENV: SPOOL_REJECTED_RETENTION_DAYS."
                      defaultValue={`${defaults.spool_rejected_retention_days}d`}
                      range="0 – 3,650"
                    />
                  </span>
                </div>
                <input
                  id="limit-rejected-days"
                  type="number"
                  className="input mono"
                  min={0}
                  max={3650}
                  value={form.spool_rejected_retention_days}
                  onChange={(e) => updateNumber('spool_rejected_retention_days', e.target.value)}
                  disabled={readOnly || saving || resetting}
                  required
                />
              </div>
            </div>
          </div>

          {/* Graceful Shutdown */}
          <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '16px' }}>
            <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '12px' }}>
              Graceful Shutdown Timers
            </div>
            <div className="form-grid-2" style={{ gap: '16px' }}>
              <div className="field">
                <div className="setting-row-head">
                  <span className="setting-label-group">
                    <label htmlFor="limit-pre-stop" className="field-label">Pre-Stop Delay (ms)</label>
                    <HelpTooltip
                      label="Pre-Stop Delay"
                      text="Wait time after marking /readyz as 503 before closing sockets during SIGTERM/SIGINT so Caddy stops routing traffic first. Starting ENV: SHUTDOWN_PRE_STOP_MS."
                      defaultValue={formatMs(defaults.shutdown_pre_stop_ms)}
                      range="0 – 300,000ms"
                    />
                  </span>
                  <span className="setting-unit">{formatMs(form.shutdown_pre_stop_ms)}</span>
                </div>
                <input
                  id="limit-pre-stop"
                  type="number"
                  className="input mono"
                  min={0}
                  max={300_000}
                  step={500}
                  value={form.shutdown_pre_stop_ms}
                  onChange={(e) => updateNumber('shutdown_pre_stop_ms', e.target.value)}
                  disabled={readOnly || saving || resetting}
                  required
                />
              </div>

              <div className="field">
                <div className="setting-row-head">
                  <span className="setting-label-group">
                    <label htmlFor="limit-drain-timeout" className="field-label">Drain Timeout (ms)</label>
                    <HelpTooltip
                      label="Drain Timeout"
                      text="Maximum time to drain disk spool and outgoing delivery queues on shutdown. Starting ENV: SHUTDOWN_DRAIN_TIMEOUT_MS."
                      defaultValue={formatMs(defaults.shutdown_drain_timeout_ms)}
                      range="0 – 600,000ms"
                    />
                  </span>
                  <span className="setting-unit">{formatMs(form.shutdown_drain_timeout_ms)}</span>
                </div>
                <input
                  id="limit-drain-timeout"
                  type="number"
                  className="input mono"
                  min={0}
                  max={600_000}
                  step={1000}
                  value={form.shutdown_drain_timeout_ms}
                  onChange={(e) => updateNumber('shutdown_drain_timeout_ms', e.target.value)}
                  disabled={readOnly || saving || resetting}
                  required
                />
              </div>
            </div>
          </div>

          {/* Runtime Policy Toggles */}
          <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              Ingestion &amp; Telemetry Policies
            </div>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: readOnly ? 'default' : 'pointer', alignSelf: 'flex-start' }}>
              <input
                type="checkbox"
                checked={form.allow_webhook_loops}
                onChange={(e) => setForm({ ...form, allow_webhook_loops: e.target.checked })}
                disabled={readOnly || saving || resetting}
              />
              <span>Allow webhook forwarding loops (disable <code className="mono">409</code> guard)</span>
              <HelpTooltip
                label="Allow Webhook Loops"
                text="When unchecked (recommended), POST /webhook/:source rejects requests carrying outgoing HookRelay delivery headers with HTTP 409. Enable only for intentional HookRelay-to-HookRelay chaining. Starting ENV: ALLOW_WEBHOOK_LOOPS."
                defaultValue={String(defaults.allow_webhook_loops)}
              />
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: readOnly ? 'default' : 'pointer', alignSelf: 'flex-start' }}>
              <input
                type="checkbox"
                checked={form.metrics_public}
                onChange={(e) => setForm({ ...form, metrics_public: e.target.checked })}
                disabled={readOnly || saving || resetting}
              />
              <span>Expose <code className="mono">GET /metrics</code> without the metrics API key</span>
              <HelpTooltip
                label="Public Prometheus Metrics"
                text="Allow Prometheus scrapers to fetch /metrics without the metrics API key. Leave this off and scrape with HOOKRELAY_METRICS_API_KEY. Starting ENV: HOOKRELAY_METRICS_PUBLIC."
                defaultValue={String(defaults.metrics_public)}
              />
            </label>
          </div>
        </div>

        <div className="card-footer">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            {readOnly ? (
              <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>Read-only (admin role required to modify)</span>
            ) : isDirty ? (
              <span className="card-footer-warning">Unsaved changes</span>
            ) : updatedAt ? (
              <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                Last saved {new Date(updatedAt.includes('T') ? updatedAt : `${updatedAt}Z`).toLocaleTimeString()}
              </span>
            ) : (
              <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>Applied live without restart</span>
            )}
          </div>
          {!readOnly && (
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleReset}
                disabled={saving || resetting || !isCustomized}
              >
                {resetting ? 'Resetting...' : 'Reset to ENV Defaults'}
              </button>
              <button type="submit" className="btn btn-primary btn-sm" disabled={saving || resetting}>
                {saving ? 'Saving...' : 'Save & Apply Live'}
              </button>
            </div>
          )}
        </div>
      </form>
    </div>
  );
}
