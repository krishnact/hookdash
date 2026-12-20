import React, { useState, useEffect, useMemo } from 'react';
import { api } from '../api/client.ts';
import { RetentionSettings } from './RetentionSettings.tsx';
import { XIcon } from './Icons.tsx';

interface DeliverySettings {
  poll_interval: number;
  concurrency: number;
  default_timeout: number;
  default_max_retries: number;
  retry_base_delay_ms: number;
  retry_max_delay_ms: number;
  retry_jitter_factor: number;
  retry_backoff_multiplier: number;
  circuit_failure_threshold: number;
  circuit_cooldown_ms: number;
}

interface SettingsStateResponse {
  settings: DeliverySettings;
  defaults: DeliverySettings;
  is_customized: boolean;
  updated_at: string | null;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds % 1 === 0 ? seconds.toFixed(0) : seconds.toFixed(1)}s`;
  const minutes = seconds / 60;
  if (minutes < 60) return `${minutes % 1 === 0 ? minutes.toFixed(0) : minutes.toFixed(1)}m`;
  const hours = minutes / 60;
  return `${hours % 1 === 0 ? hours.toFixed(0) : hours.toFixed(1)}h`;
}

export function RetrySettings() {
  const [form, setForm] = useState<DeliverySettings | null>(null);
  const [defaults, setDefaults] = useState<DeliverySettings | null>(null);
  const [isCustomized, setIsCustomized] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const applyResponse = (res: SettingsStateResponse) => {
    setForm(res.settings);
    setDefaults(res.defaults);
    setIsCustomized(res.is_customized);
    setUpdatedAt(res.updated_at);
  };

  useEffect(() => {
    (async () => {
      try {
        setLoading(true);
        const res = (await api.getRetrySettings()) as SettingsStateResponse;
        applyResponse(res);
      } catch (err: any) {
        setFeedback({ type: 'error', message: err.message || 'Failed to load retry settings.' });
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const updateField = (key: keyof DeliverySettings, rawValue: string, isFloat = false) => {
    setForm((prev) => {
      if (!prev) return prev;
      const parsed = isFloat ? parseFloat(rawValue) : parseInt(rawValue, 10);
      return { ...prev, [key]: Number.isNaN(parsed) ? 0 : parsed };
    });
  };

  const schedulePreview = useMemo(() => {
    if (!form) return [];
    const maxAttempts = Math.min(Math.max(form.default_max_retries, 0), 20);
    const rows: {
      attempt: number;
      minDelayMs: number;
      maxDelayMs: number;
      cumulativeMinMs: number;
      cumulativeMaxMs: number;
    }[] = [];

    let cumulativeMinMs = 0;
    let cumulativeMaxMs = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const exp = form.retry_base_delay_ms * Math.pow(Math.max(form.retry_backoff_multiplier, 1), attempt);
      const capped = Math.min(exp, Math.max(form.retry_max_delay_ms, form.retry_base_delay_ms));
      const jitter = capped * Math.min(Math.max(form.retry_jitter_factor, 0), 1);
      cumulativeMinMs += capped;
      cumulativeMaxMs += capped + jitter;
      rows.push({ attempt, minDelayMs: capped, maxDelayMs: capped + jitter, cumulativeMinMs, cumulativeMaxMs });
    }

    return rows;
  }, [form]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    if (form.retry_max_delay_ms < form.retry_base_delay_ms) {
      setFeedback({ type: 'error', message: 'Max delay must be greater than or equal to base delay.' });
      return;
    }

    try {
      setSaving(true);
      setFeedback(null);
      const res = (await api.updateRetrySettings({ ...form })) as SettingsStateResponse;
      applyResponse(res);
      setFeedback({ type: 'success', message: 'Delivery & retry settings saved and applied live.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save settings.' });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!window.confirm('Reset retry and delivery settings to config defaults?')) return;
    try {
      setResetting(true);
      setFeedback(null);
      const res = (await api.resetRetrySettings()) as SettingsStateResponse;
      applyResponse(res);
      setFeedback({ type: 'success', message: 'Settings reverted to config defaults.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to reset settings.' });
    } finally {
      setResetting(false);
    }
  };

  if (loading || !form) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading settings...</div>;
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

      {/* Side-by-side Retry Form + Live Schedule Preview */}
      <div className="split-layout-settings">
        <form onSubmit={handleSave} className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Retry Policy &amp; Worker Tuning</h2>
              <p className="card-subtitle">Saved in SQLite and applied live without restarting</p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span className={`badge ${isCustomized ? 'badge-accent' : 'badge-neutral'}`}>
                {isCustomized ? 'Customized' : 'Defaults'}
              </span>
              {updatedAt && (
                <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  {new Date(updatedAt.includes('T') ? updatedAt : `${updatedAt}Z`).toLocaleTimeString()}
                </span>
              )}
            </div>
          </div>

          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
            <div>
              <div style={{ fontSize: '11px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: '10px' }}>
                Exponential Backoff
              </div>
              <div className="form-grid-3">
                <div className="field">
                  <label htmlFor="retry-base-delay" className="field-label">Base Delay (ms)</label>
                  <input
                    id="retry-base-delay"
                    type="number"
                    className="input mono"
                    min={100}
                    max={3600000}
                    step={100}
                    value={form.retry_base_delay_ms}
                    onChange={(e) => updateField('retry_base_delay_ms', e.target.value)}
                    required
                  />
                  <span className="field-hint">{formatDuration(form.retry_base_delay_ms)} · def {defaults?.retry_base_delay_ms}</span>
                </div>

                <div className="field">
                  <label htmlFor="retry-multiplier" className="field-label">Multiplier</label>
                  <input
                    id="retry-multiplier"
                    type="number"
                    className="input mono"
                    min={1}
                    max={10}
                    step={0.1}
                    value={form.retry_backoff_multiplier}
                    onChange={(e) => updateField('retry_backoff_multiplier', e.target.value, true)}
                    required
                  />
                  <span className="field-hint">base × mult^n · def {defaults?.retry_backoff_multiplier}</span>
                </div>

                <div className="field">
                  <label htmlFor="retry-max-delay" className="field-label">Max Delay Cap (ms)</label>
                  <input
                    id="retry-max-delay"
                    type="number"
                    className="input mono"
                    min={100}
                    max={86400000}
                    step={1000}
                    value={form.retry_max_delay_ms}
                    onChange={(e) => updateField('retry_max_delay_ms', e.target.value)}
                    required
                  />
                  <span className="field-hint">{formatDuration(form.retry_max_delay_ms)} · def {defaults ? formatDuration(defaults.retry_max_delay_ms) : ''}</span>
                </div>

                <div className="field">
                  <label htmlFor="retry-jitter" className="field-label">Jitter Factor (0–1)</label>
                  <input
                    id="retry-jitter"
                    type="number"
                    className="input mono"
                    min={0}
                    max={1}
                    step={0.05}
                    value={form.retry_jitter_factor}
                    onChange={(e) => updateField('retry_jitter_factor', e.target.value, true)}
                    required
                  />
                  <span className="field-hint">+{Math.round(form.retry_jitter_factor * 100)}% random · def {defaults?.retry_jitter_factor}</span>
                </div>

                <div className="field">
                  <label htmlFor="default-max-retries" className="field-label">Default Max Retries</label>
                  <input
                    id="default-max-retries"
                    type="number"
                    className="input mono"
                    min={0}
                    max={50}
                    value={form.default_max_retries}
                    onChange={(e) => updateField('default_max_retries', e.target.value)}
                    required
                  />
                  <span className="field-hint">For new endpoints · def {defaults?.default_max_retries}</span>
                </div>
              </div>
            </div>

            <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '16px' }}>
              <div style={{ fontSize: '11px', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: '10px' }}>
                Worker &amp; Circuit Breaker
              </div>
              <div className="form-grid-3">
                <div className="field">
                  <label htmlFor="worker-concurrency" className="field-label">Parallel Concurrency</label>
                  <input
                    id="worker-concurrency"
                    type="number"
                    className="input mono"
                    min={1}
                    max={500}
                    value={form.concurrency}
                    onChange={(e) => updateField('concurrency', e.target.value)}
                    required
                  />
                  <span className="field-hint">1 = sequential · def {defaults?.concurrency}</span>
                </div>

                <div className="field">
                  <label htmlFor="poll-interval" className="field-label">Fallback Poll (ms)</label>
                  <input
                    id="poll-interval"
                    type="number"
                    className="input mono"
                    min={100}
                    max={60000}
                    step={100}
                    value={form.poll_interval}
                    onChange={(e) => updateField('poll_interval', e.target.value)}
                    required
                  />
                  <span className="field-hint">Retries/probes · def {defaults?.poll_interval}ms</span>
                </div>

                <div className="field">
                  <label htmlFor="default-timeout" className="field-label">Request Timeout (ms)</label>
                  <input
                    id="default-timeout"
                    type="number"
                    className="input mono"
                    min={1000}
                    max={120000}
                    step={1000}
                    value={form.default_timeout}
                    onChange={(e) => updateField('default_timeout', e.target.value)}
                    required
                  />
                  <span className="field-hint">{formatDuration(form.default_timeout)} · def {defaults ? formatDuration(defaults.default_timeout) : ''}</span>
                </div>

                <div className="field">
                  <label htmlFor="circuit-threshold" className="field-label">Circuit Threshold</label>
                  <input
                    id="circuit-threshold"
                    type="number"
                    className="input mono"
                    min={1}
                    max={100}
                    value={form.circuit_failure_threshold}
                    onChange={(e) => updateField('circuit_failure_threshold', e.target.value)}
                    required
                  />
                  <span className="field-hint">Consecutive failures · def {defaults?.circuit_failure_threshold}</span>
                </div>

                <div className="field">
                  <label htmlFor="circuit-cooldown" className="field-label">Circuit Cooldown (ms)</label>
                  <input
                    id="circuit-cooldown"
                    type="number"
                    className="input mono"
                    min={1000}
                    max={3600000}
                    step={1000}
                    value={form.circuit_cooldown_ms}
                    onChange={(e) => updateField('circuit_cooldown_ms', e.target.value)}
                    required
                  />
                  <span className="field-hint">{formatDuration(form.circuit_cooldown_ms)} · def {defaults ? formatDuration(defaults.circuit_cooldown_ms) : ''}</span>
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', gap: '8px', paddingTop: '2px' }}>
              <button type="submit" className="btn btn-primary btn-sm" disabled={saving || resetting}>
                {saving ? 'Saving...' : 'Save Retry Settings'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleReset}
                disabled={saving || resetting || !isCustomized}
              >
                {resetting ? 'Resetting...' : 'Reset Defaults'}
              </button>
            </div>
          </div>
        </form>

        {/* Live Backoff Schedule Preview */}
        <div className="card sticky-panel">
          <div className="card-header">
            <div>
              <h3 className="card-title">Backoff Preview</h3>
              <p className="card-subtitle mono" style={{ fontSize: '11px' }}>
                min(base × mult^n, max) + jitter
              </p>
            </div>
            {form.default_max_retries > 20 && (
              <span className="badge badge-neutral">First 20 of {form.default_max_retries}</span>
            )}
          </div>

          {schedulePreview.length === 0 ? (
            <div className="empty-state" style={{ padding: '24px' }}>
              With max retries set to 0, failed deliveries move straight to the Dead Letter Queue.
            </div>
          ) : (
            <div className="table-wrap" style={{ maxHeight: '360px' }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Attempt</th>
                    <th>Delay</th>
                    <th style={{ textAlign: 'right' }}>Elapsed</th>
                  </tr>
                </thead>
                <tbody>
                  {schedulePreview.map((row) => (
                    <tr key={row.attempt}>
                      <td className="mono" style={{ color: 'var(--text-secondary)' }}>#{row.attempt}</td>
                      <td className="mono" style={{ color: '#60a5fa', fontSize: '12px' }}>
                        {form.retry_jitter_factor > 0
                          ? `${formatDuration(row.minDelayMs)} – ${formatDuration(row.maxDelayMs)}`
                          : formatDuration(row.minDelayMs)}
                      </td>
                      <td className="mono" style={{ textAlign: 'right', color: 'var(--text-muted)', fontSize: '12px' }}>
                        {form.retry_jitter_factor > 0
                          ? `${formatDuration(row.cumulativeMinMs)} – ${formatDuration(row.cumulativeMaxMs)}`
                          : formatDuration(row.cumulativeMinMs)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Automatic SQLite Data Retention */}
      <RetentionSettings />
    </div>
  );
}
