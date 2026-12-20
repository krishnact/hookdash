import React, { useState, useEffect, useMemo } from 'react';
import { api } from '../api/client.ts';
import { RetentionSettings } from './RetentionSettings.tsx';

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

  const loadSettings = async () => {
    try {
      setLoading(true);
      const res = (await api.getRetrySettings()) as SettingsStateResponse;
      applyResponse(res);
      setFeedback(null);
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load retry settings.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadSettings();
  }, []);

  const updateField = (key: keyof DeliverySettings, rawValue: string, isFloat = false) => {
    setForm((prev) => {
      if (!prev) return prev;
      const parsed = isFloat ? parseFloat(rawValue) : parseInt(rawValue, 10);
      return {
        ...prev,
        [key]: Number.isNaN(parsed) ? (0 as number) : parsed,
      };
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
      const minDelayMs = capped;
      const maxDelayMs = capped + jitter;
      cumulativeMinMs += minDelayMs;
      cumulativeMaxMs += maxDelayMs;

      rows.push({
        attempt,
        minDelayMs,
        maxDelayMs,
        cumulativeMinMs,
        cumulativeMaxMs,
      });
    }

    return rows;
  }, [form]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;

    if (form.retry_max_delay_ms < form.retry_base_delay_ms) {
      setFeedback({
        type: 'error',
        message: 'Max delay must be greater than or equal to base delay.',
      });
      return;
    }

    try {
      setSaving(true);
      setFeedback(null);
      const res = (await api.updateRetrySettings({ ...form })) as SettingsStateResponse;
      applyResponse(res);
      setFeedback({
        type: 'success',
        message: 'Retry policy saved. Active worker will apply the new values immediately.',
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save retry settings.' });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!window.confirm('Reset retry and delivery settings to YAML config / built-in defaults?')) return;
    try {
      setResetting(true);
      setFeedback(null);
      const res = (await api.resetRetrySettings()) as SettingsStateResponse;
      applyResponse(res);
      setFeedback({
        type: 'success',
        message: 'Settings reverted to config defaults.',
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to reset settings.' });
    } finally {
      setResetting(false);
    }
  };

  if (loading || !form) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading retry policy...</div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '28px' }} className="animate-fade-in">
      {feedback && (
        <div
          className="glass"
          style={{
            padding: '14px 18px',
            borderRadius: '10px',
            borderColor: feedback.type === 'success' ? 'rgba(16, 185, 129, 0.35)' : 'rgba(239, 68, 68, 0.35)',
            background: feedback.type === 'success' ? 'rgba(16, 185, 129, 0.08)' : 'rgba(239, 68, 68, 0.08)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '12px',
          }}
        >
          <span style={{ fontSize: '14px', color: feedback.type === 'success' ? 'var(--success-color)' : 'var(--error-color)' }}>
            {feedback.message}
          </span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            style={{
              background: 'transparent',
              border: 'none',
              color: 'var(--text-secondary)',
              cursor: 'pointer',
              fontSize: '16px',
              padding: '0 4px',
            }}
            aria-label="Dismiss message"
          >
            ×
          </button>
        </div>
      )}

      {/* Main Form */}
      <form onSubmit={handleSave} className="glass" style={{ padding: '24px', borderRadius: '12px', display: 'flex', flexDirection: 'column', gap: '24px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '16px', flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ fontSize: '18px', fontWeight: 600 }}>Retry Policy &amp; Delivery Settings</h2>
            <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '4px' }}>
              Tune exponential backoff, jitter, retry limits, and circuit breaker thresholds. Changes are saved in SQLite and take effect live.
            </p>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '4px' }}>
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
            {updatedAt && (
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                Updated {new Date(updatedAt.includes('T') ? updatedAt : `${updatedAt}Z`).toLocaleString()}
              </span>
            )}
          </div>
        </div>

        {/* Section 1: Exponential Backoff */}
        <div>
          <h3 style={{ fontSize: '14px', fontWeight: 600, marginBottom: '12px', color: 'var(--text-primary)' }}>
            Exponential Backoff
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="retry-base-delay" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Base Delay (ms)
              </label>
              <input
                id="retry-base-delay"
                type="number"
                className="input"
                min={100}
                max={3600000}
                step={100}
                value={form.retry_base_delay_ms}
                onChange={(e) => updateField('retry_base_delay_ms', e.target.value)}
                required
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                {formatDuration(form.retry_base_delay_ms)} · Default: {defaults?.retry_base_delay_ms}ms
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="retry-multiplier" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Backoff Multiplier
              </label>
              <input
                id="retry-multiplier"
                type="number"
                className="input"
                min={1}
                max={10}
                step={0.1}
                value={form.retry_backoff_multiplier}
                onChange={(e) => updateField('retry_backoff_multiplier', e.target.value, true)}
                required
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                base × multiplier^attempt · Default: {defaults?.retry_backoff_multiplier}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="retry-max-delay" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Max Delay Cap (ms)
              </label>
              <input
                id="retry-max-delay"
                type="number"
                className="input"
                min={100}
                max={86400000}
                step={1000}
                value={form.retry_max_delay_ms}
                onChange={(e) => updateField('retry_max_delay_ms', e.target.value)}
                required
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                {formatDuration(form.retry_max_delay_ms)} · Default: {defaults ? formatDuration(defaults.retry_max_delay_ms) : ''}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="retry-jitter" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Jitter Factor (0 – 1)
              </label>
              <input
                id="retry-jitter"
                type="number"
                className="input"
                min={0}
                max={1}
                step={0.05}
                value={form.retry_jitter_factor}
                onChange={(e) => updateField('retry_jitter_factor', e.target.value, true)}
                required
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                +{Math.round(form.retry_jitter_factor * 100)}% random jitter · Default: {defaults?.retry_jitter_factor}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="default-max-retries" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Default Max Retries
              </label>
              <input
                id="default-max-retries"
                type="number"
                className="input"
                min={0}
                max={50}
                value={form.default_max_retries}
                onChange={(e) => updateField('default_max_retries', e.target.value)}
                required
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                Used for new endpoints · Default: {defaults?.default_max_retries}
              </span>
            </div>
          </div>
        </div>

        {/* Section 2: Delivery & Circuit Breaker */}
        <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '20px' }}>
          <h3 style={{ fontSize: '14px', fontWeight: 600, marginBottom: '12px', color: 'var(--text-primary)' }}>
            Worker &amp; Circuit Breaker
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="poll-interval" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Poll Interval (ms)
              </label>
              <input
                id="poll-interval"
                type="number"
                className="input"
                min={100}
                max={60000}
                step={100}
                value={form.poll_interval}
                onChange={(e) => updateField('poll_interval', e.target.value)}
                required
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                {formatDuration(form.poll_interval)} between queue polls · Default: {defaults?.poll_interval}ms
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="worker-concurrency" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Parallel Concurrency
              </label>
              <input
                id="worker-concurrency"
                type="number"
                className="input"
                min={1}
                max={500}
                value={form.concurrency}
                onChange={(e) => updateField('concurrency', e.target.value)}
                required
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                Max in-flight deliveries (1 = sequential) · Default: {defaults?.concurrency}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="default-timeout" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Default Request Timeout (ms)
              </label>
              <input
                id="default-timeout"
                type="number"
                className="input"
                min={1000}
                max={120000}
                step={1000}
                value={form.default_timeout}
                onChange={(e) => updateField('default_timeout', e.target.value)}
                required
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                {formatDuration(form.default_timeout)} · Default: {defaults ? formatDuration(defaults.default_timeout) : ''}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="circuit-threshold" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Circuit Failure Threshold
              </label>
              <input
                id="circuit-threshold"
                type="number"
                className="input"
                min={1}
                max={100}
                value={form.circuit_failure_threshold}
                onChange={(e) => updateField('circuit_failure_threshold', e.target.value)}
                required
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                Consecutive failures to open · Default: {defaults?.circuit_failure_threshold}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label htmlFor="circuit-cooldown" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                Circuit Cooldown (ms)
              </label>
              <input
                id="circuit-cooldown"
                type="number"
                className="input"
                min={1000}
                max={3600000}
                step={1000}
                value={form.circuit_cooldown_ms}
                onChange={(e) => updateField('circuit_cooldown_ms', e.target.value)}
                required
              />
              <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                {formatDuration(form.circuit_cooldown_ms)} before half-open probe · Default: {defaults ? formatDuration(defaults.circuit_cooldown_ms) : ''}
              </span>
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
          <button type="submit" className="btn btn-primary" disabled={saving || resetting}>
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleReset}
            disabled={saving || resetting || !isCustomized}
            style={{ opacity: !isCustomized ? 0.5 : 1, cursor: !isCustomized ? 'not-allowed' : 'pointer' }}
          >
            {resetting ? 'Resetting...' : 'Reset to Defaults'}
          </button>
        </div>
      </form>

      {/* Live Backoff Schedule Preview */}
      <div className="glass" style={{ padding: '24px', borderRadius: '12px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <h3 style={{ fontSize: '16px', fontWeight: 600 }}>Backoff Schedule Preview</h3>
            <p style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '2px' }}>
              Formula: <code style={{ fontFamily: 'var(--font-mono)' }}>min(base × multiplier^attempt, max) + random(0..jitter)</code>
            </p>
          </div>
          {form.default_max_retries > 20 && (
            <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
              Showing first 20 of {form.default_max_retries} retries
            </span>
          )}
        </div>

        {schedulePreview.length === 0 ? (
          <div style={{ color: 'var(--text-muted)', fontSize: '13px', padding: '16px 0' }}>
            With max retries set to 0, failed deliveries move directly to the Dead Letter Queue without retrying.
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', minWidth: '500px' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border-color)', color: 'var(--text-secondary)', fontSize: '13px' }}>
                  <th style={{ padding: '10px 14px', fontWeight: 500 }}>Failed Attempt</th>
                  <th style={{ padding: '10px 14px', fontWeight: 500 }}>Next Retry Delay</th>
                  <th style={{ padding: '10px 14px', fontWeight: 500 }}>Cumulative Window</th>
                </tr>
              </thead>
              <tbody>
                {schedulePreview.map((row) => (
                  <tr key={row.attempt} style={{ borderBottom: '1px solid rgba(255,255,255,0.03)', fontSize: '13px' }}>
                    <td style={{ padding: '10px 14px', fontFamily: 'var(--font-mono)' }}>#{row.attempt}</td>
                    <td style={{ padding: '10px 14px', fontFamily: 'var(--font-mono)', color: 'var(--accent-color)' }}>
                      {form.retry_jitter_factor > 0
                        ? `${formatDuration(row.minDelayMs)} – ${formatDuration(row.maxDelayMs)}`
                        : formatDuration(row.minDelayMs)}
                    </td>
                    <td style={{ padding: '10px 14px', fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>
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

      {/* Automatic SQLite Data Retention */}
      <RetentionSettings />
    </div>
  );
}
