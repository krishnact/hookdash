import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client.ts';
import type { AuthUserInfo } from './AccountSettings.tsx';
import { HelpTooltip } from './HelpTooltip.tsx';
import { XIcon } from './Icons.tsx';
import { KafkaReplySettings } from './KafkaReplySettings.tsx';
import { OidcProvidersSettings } from './OidcProvidersSettings.tsx';
import { RetentionSettings } from './RetentionSettings.tsx';
import { RuntimeLimitsSettings } from './RuntimeLimitsSettings.tsx';
import type { PlatformTab } from '../utils/router.ts';

interface DeliverySettings {
  poll_interval: number;
  concurrency: number;
  default_max_in_flight: number;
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

interface PlatformSettingsProps {
  activeTab?: PlatformTab | null;
  onTabChange: (tab: PlatformTab) => void;
  currentUser?: AuthUserInfo | null;
  authEnabled?: boolean;
}

export function PlatformSettings({
  activeTab,
  onTabChange,
  currentUser,
  authEnabled,
}: PlatformSettingsProps) {
  const isSiteAdmin = Boolean(currentUser?.is_site_admin_org);
  const canAccessPlatform = !authEnabled || isSiteAdmin;
  const canWrite = !authEnabled || (isSiteAdmin && currentUser?.org_role !== 'support');

  const tabs: { id: PlatformTab; label: string }[] = [
    { id: 'retry', label: 'Retry & Backoff' },
    { id: 'worker', label: 'Worker & Circuit' },
    { id: 'limits', label: 'Limits' },
    { id: 'kafka', label: 'Kafka Reply' },
    { id: 'retention', label: 'Data Retention' },
    ...(isSiteAdmin
      ? [
          { id: 'transforms' as PlatformTab, label: 'Transform Sandbox' },
          { id: 'smtp' as PlatformTab, label: 'SMTP Email' },
          { id: 'sso' as PlatformTab, label: 'SSO / OIDC' },
        ]
      : []),
  ];

  const resolvedTab = activeTab && tabs.some((t) => t.id === activeTab) ? activeTab : 'retry';

  // Retry & Worker state
  const [savedForm, setSavedForm] = useState<DeliverySettings | null>(null);
  const [form, setForm] = useState<DeliverySettings | null>(null);
  const [defaults, setDefaults] = useState<DeliverySettings | null>(null);
  const [isCustomized, setIsCustomized] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);

  // SMTP state (Site Admin)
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
  const [smtpLoaded, setSmtpLoaded] = useState(false);

  // Transform sandbox state (Site Admin)
  const [transformSettings, setTransformSettings] = useState<any>({
    default_mode: 'vm',
    vm_pool_max_per_org: 4,
    vm_pool_max_uses: 500,
    vm_pool_idle_ttl_ms: 300000,
  });
  const [poolStats, setPoolStats] = useState<any>(null);
  const [transformsLoaded, setTransformsLoaded] = useState(false);

  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const applyResponse = (res: SettingsStateResponse) => {
    setForm(res.settings);
    setSavedForm(res.settings);
    setDefaults(res.defaults);
    setIsCustomized(res.is_customized);
    setUpdatedAt(res.updated_at);
  };

  useEffect(() => {
    if (!canAccessPlatform) {
      setLoading(false);
      return;
    }
    (async () => {
      try {
        setLoading(true);
        const res = (await api.getRetrySettings()) as SettingsStateResponse;
        applyResponse(res);
      } catch (err: any) {
        setFeedback({ type: 'error', message: err.message || 'Failed to load platform settings.' });
      } finally {
        setLoading(false);
      }
    })();
  }, [canAccessPlatform]);

  useEffect(() => {
    if (!isSiteAdmin) return;
    if (resolvedTab === 'smtp' && !smtpLoaded) {
      api
        .getSmtpSettings()
        .then((res) => {
          setSmtp((prev: any) => ({ ...prev, ...res, password: '' }));
          setSmtpLoaded(true);
        })
        .catch((err: any) => setFeedback({ type: 'error', message: err.message || 'Failed to load SMTP settings.' }));
    }
    if (resolvedTab === 'transforms' && !transformsLoaded) {
      api
        .getTransformSettings()
        .then((res) => {
          if (res?.settings) setTransformSettings(res.settings);
          if (res?.pool_stats) setPoolStats(res.pool_stats);
          setTransformsLoaded(true);
        })
        .catch((err: any) => setFeedback({ type: 'error', message: err.message || 'Failed to load transform settings.' }));
    }
  }, [isSiteAdmin, resolvedTab, smtpLoaded, transformsLoaded]);

  const updateField = (key: keyof DeliverySettings, rawValue: string, isFloat = false) => {
    setForm((prev) => {
      if (!prev) return prev;
      const parsed = isFloat ? parseFloat(rawValue) : parseInt(rawValue, 10);
      return { ...prev, [key]: Number.isNaN(parsed) ? 0 : parsed };
    });
  };

  const isDirty = useMemo(() => {
    if (!form || !savedForm) return false;
    return JSON.stringify(form) !== JSON.stringify(savedForm);
  }, [form, savedForm]);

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
      setFeedback({ type: 'success', message: 'Platform settings saved and applied live.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save platform settings.' });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!window.confirm('Reset retry and worker settings to config defaults?')) return;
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

  const handleSaveSmtp = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setFeedback(null);
      const saved = await api.saveSmtpSettings({ ...smtp, port: Number(smtp.port) });
      setSmtp((prev: any) => ({ ...prev, ...saved, password: '' }));
      setFeedback({ type: 'success', message: 'SMTP settings saved.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save SMTP settings.' });
    }
  };

  const handleTestSmtp = async () => {
    try {
      setFeedback(null);
      await api.testSmtpSettings(smtpTestTo.trim() || undefined);
      setFeedback({ type: 'success', message: smtpTestTo.trim() ? 'Test email sent.' : 'SMTP connection verified.' });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'SMTP test failed.' });
    }
  };

  const handleSaveTransformSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setFeedback(null);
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

  if (!canAccessPlatform) {
    return (
      <div className="banner banner-error">
        <span>Platform Settings are restricted to the Site Admin organization.</span>
      </div>
    );
  }

  if (loading && (resolvedTab === 'retry' || resolvedTab === 'worker')) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading platform settings...</div>;
  }

  const renderFooter = () => (
    <div className="card-footer">
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
        {isDirty ? (
          <span className="card-footer-warning">Unsaved changes</span>
        ) : updatedAt ? (
          <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
            Last saved {new Date(updatedAt.includes('T') ? updatedAt : `${updatedAt}Z`).toLocaleTimeString()}
          </span>
        ) : (
          <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>Applied live without restart</span>
        )}
      </div>
      {canWrite && (
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleReset}
            disabled={saving || resetting || !isCustomized}
          >
            {resetting ? 'Resetting...' : 'Reset Defaults'}
          </button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={saving || resetting}>
            {saving ? 'Saving...' : 'Save Changes'}
          </button>
        </div>
      )}
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        <div className="settings-tabs" role="tablist" aria-label="Platform settings sections">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={resolvedTab === tab.id}
              className={`settings-tab ${resolvedTab === tab.id ? 'settings-tab-active' : ''}`}
              onClick={() => {
                onTabChange(tab.id);
                setFeedback(null);
              }}
            >
              <span>{tab.label}</span>
              {isDirty && (tab.id === 'retry' || tab.id === 'worker') && (
                <span
                  style={{ width: '6px', height: '6px', borderRadius: '50%', background: 'var(--warning-color)' }}
                  aria-label="Has unsaved changes"
                />
              )}
            </button>
          ))}
        </div>

        {(resolvedTab === 'retry' || resolvedTab === 'worker') && (
          <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
            Hover or click <strong style={{ color: 'var(--text-secondary)' }}>?</strong> next to any field for help
          </span>
        )}
      </div>

      {feedback && (resolvedTab === 'retry' || resolvedTab === 'worker' || resolvedTab === 'smtp' || resolvedTab === 'transforms') && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      {resolvedTab === 'retry' && form && (
        <div className="split-layout-settings">
          <form onSubmit={handleSave} className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Retry &amp; Exponential Backoff</h2>
                <p className="card-subtitle">Controls how failed webhook deliveries are retried before entering Dead Letter</p>
              </div>
              <span className={`badge ${isCustomized ? 'badge-accent' : 'badge-neutral'}`}>
                {isCustomized ? 'Customized' : 'Defaults'}
              </span>
            </div>

            <div className="card-body" style={{ padding: '20px' }}>
              <div className="form-grid-2" style={{ gap: '18px' }}>
                <div className="field">
                  <div className="setting-row-head">
                    <span className="setting-label-group">
                      <label htmlFor="retry-base-delay" className="field-label">Base Delay (ms)</label>
                      <HelpTooltip
                        label="Base Delay"
                        text="Starting delay used to calculate exponential backoff after a failed delivery attempt (5xx, 429, or network error)."
                        defaultValue={`${defaults?.retry_base_delay_ms}ms`}
                        range="100ms – 1h"
                      />
                    </span>
                    <span className="setting-unit">{formatDuration(form.retry_base_delay_ms)}</span>
                  </div>
                  <input id="retry-base-delay" type="number" className="input mono" disabled={!canWrite} min={100} max={3600000} step={100} value={form.retry_base_delay_ms} onChange={(e) => updateField('retry_base_delay_ms', e.target.value)} required />
                </div>

                <div className="field">
                  <div className="setting-row-head">
                    <span className="setting-label-group">
                      <label htmlFor="retry-multiplier" className="field-label">Backoff Multiplier</label>
                      <HelpTooltip
                        label="Backoff Multiplier"
                        text="Exponential growth factor applied on each retry (base × multiplier^attempt). Use 2 to double the wait each time, or 1 for fixed spacing."
                        defaultValue={`${defaults?.retry_backoff_multiplier}`}
                        range="1 – 10"
                      />
                    </span>
                    <span className="setting-unit">{form.retry_backoff_multiplier}×</span>
                  </div>
                  <input id="retry-multiplier" type="number" className="input mono" disabled={!canWrite} min={1} max={10} step={0.1} value={form.retry_backoff_multiplier} onChange={(e) => updateField('retry_backoff_multiplier', e.target.value, true)} required />
                </div>

                <div className="field">
                  <div className="setting-row-head">
                    <span className="setting-label-group">
                      <label htmlFor="retry-max-delay" className="field-label">Max Delay Cap (ms)</label>
                      <HelpTooltip
                        label="Max Delay Cap"
                        text="Upper limit on wait time between retries so exponential growth never schedules attempts too far in the future."
                        defaultValue={defaults ? formatDuration(defaults.retry_max_delay_ms) : '1h'}
                        range="≥ Base Delay – 24h"
                      />
                    </span>
                    <span className="setting-unit">{formatDuration(form.retry_max_delay_ms)}</span>
                  </div>
                  <input id="retry-max-delay" type="number" className="input mono" disabled={!canWrite} min={100} max={86400000} step={1000} value={form.retry_max_delay_ms} onChange={(e) => updateField('retry_max_delay_ms', e.target.value)} required />
                </div>

                <div className="field">
                  <div className="setting-row-head">
                    <span className="setting-label-group">
                      <label htmlFor="retry-jitter" className="field-label">Jitter Factor</label>
                      <HelpTooltip
                        label="Jitter Factor"
                        text="Adds a random extra delay (0% to this percentage of the calculated wait) so many failed deliveries don't retry all at once."
                        defaultValue={`${defaults?.retry_jitter_factor}`}
                        range="0 – 1"
                      />
                    </span>
                    <span className="setting-unit">+{Math.round(form.retry_jitter_factor * 100)}%</span>
                  </div>
                  <input id="retry-jitter" type="number" className="input mono" disabled={!canWrite} min={0} max={1} step={0.05} value={form.retry_jitter_factor} onChange={(e) => updateField('retry_jitter_factor', e.target.value, true)} required />
                </div>

                <div className="field">
                  <div className="setting-row-head">
                    <span className="setting-label-group">
                      <label htmlFor="default-max-retries" className="field-label">Default Max Retries</label>
                      <HelpTooltip
                        label="Default Max Retries"
                        text="Pre-filled retry limit for newly created endpoints. After this many attempts, a failing delivery moves to the Dead Letter Queue."
                        defaultValue={`${defaults?.default_max_retries}`}
                        range="0 – 50"
                      />
                    </span>
                    <span className="setting-unit">{form.default_max_retries === 0 ? 'No retry' : `${form.default_max_retries} max`}</span>
                  </div>
                  <input id="default-max-retries" type="number" className="input mono" disabled={!canWrite} min={0} max={50} value={form.default_max_retries} onChange={(e) => updateField('default_max_retries', e.target.value)} required />
                </div>
              </div>
            </div>

            {renderFooter()}
          </form>

          <div className="card sticky-panel">
            <div className="card-header">
              <div>
                <h3 className="card-title">Schedule Preview</h3>
                <p className="card-subtitle">Estimated wait after each failed attempt</p>
              </div>
              {form.default_max_retries > 20 && <span className="badge badge-neutral">First 20</span>}
            </div>

            {schedulePreview.length === 0 ? (
              <div className="empty-state" style={{ padding: '28px 16px' }}>
                Failed deliveries move directly to the Dead Letter Queue without retrying.
              </div>
            ) : (
              <div className="table-wrap" style={{ maxHeight: '360px' }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Attempt</th>
                      <th>Wait</th>
                      <th style={{ textAlign: 'right' }}>Total Elapsed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {schedulePreview.map((row) => (
                      <tr key={row.attempt}>
                        <td className="mono" style={{ color: 'var(--text-secondary)' }}>#{row.attempt}</td>
                        <td className="mono" style={{ color: 'var(--accent-icon)', fontSize: '12px' }}>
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
      )}

      {resolvedTab === 'worker' && form && (
        <div style={{ maxWidth: '820px' }}>
          <form onSubmit={handleSave} className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Worker &amp; Circuit Breaker</h2>
                <p className="card-subtitle">Controls delivery parallelism, timeouts, and automatic protection for failing endpoints</p>
              </div>
              <span className={`badge ${isCustomized ? 'badge-accent' : 'badge-neutral'}`}>
                {isCustomized ? 'Customized' : 'Defaults'}
              </span>
            </div>

            <div className="card-body" style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
              <div className="form-grid-2" style={{ gap: '18px' }}>
                <div className="field">
                  <div className="setting-row-head">
                    <span className="setting-label-group">
                      <label htmlFor="worker-concurrency" className="field-label">Parallel Concurrency</label>
                      <HelpTooltip
                        label="Parallel Concurrency"
                        text="Maximum number of outbound webhook requests (or batches) running at the same time. Set to 1 for strictly sequential delivery."
                        defaultValue={`${defaults?.concurrency}`}
                        range="1 – 500"
                      />
                    </span>
                    <span className="setting-unit">{form.concurrency === 1 ? 'sequential' : `${form.concurrency} parallel`}</span>
                  </div>
                  <input id="worker-concurrency" type="number" className="input mono" disabled={!canWrite} min={1} max={500} value={form.concurrency} onChange={(e) => updateField('concurrency', e.target.value)} required />
                </div>

                <div className="field">
                  <div className="setting-row-head">
                    <span className="setting-label-group">
                      <label htmlFor="worker-max-in-flight" className="field-label">Default Max In-Flight / Receiver</label>
                      <HelpTooltip
                        label="Default Max In-Flight / Receiver"
                        text="Default cap on concurrent in-flight requests to any single endpoint. Prevents one slow receiver from saturating the entire worker pool and starving healthy receivers. Set to 0 to disable the per-receiver cap."
                        defaultValue={`${defaults?.default_max_in_flight ?? 5}`}
                        range="0 – 500"
                      />
                    </span>
                    <span className="setting-unit">{form.default_max_in_flight === 0 ? 'unlimited' : `${form.default_max_in_flight} / ep`}</span>
                  </div>
                  <input id="worker-max-in-flight" type="number" className="input mono" disabled={!canWrite} min={0} max={500} value={form.default_max_in_flight} onChange={(e) => updateField('default_max_in_flight', e.target.value)} required />
                </div>

                <div className="field">
                  <div className="setting-row-head">
                    <span className="setting-label-group">
                      <label htmlFor="default-timeout" className="field-label">Request Timeout (ms)</label>
                      <HelpTooltip
                        label="Request Timeout"
                        text="Default HTTP timeout applied to newly created endpoints. Deliveries taking longer are aborted and scheduled for retry."
                        defaultValue={defaults ? formatDuration(defaults.default_timeout) : '30s'}
                        range="1s – 2m"
                      />
                    </span>
                    <span className="setting-unit">{formatDuration(form.default_timeout)}</span>
                  </div>
                  <input id="default-timeout" type="number" className="input mono" disabled={!canWrite} min={1000} max={120000} step={1000} value={form.default_timeout} onChange={(e) => updateField('default_timeout', e.target.value)} required />
                </div>

                <div className="field">
                  <div className="setting-row-head">
                    <span className="setting-label-group">
                      <label htmlFor="poll-interval" className="field-label">Fallback Poll Interval (ms)</label>
                      <HelpTooltip
                        label="Fallback Poll Interval"
                        text="New webhooks wake the worker immediately. This timer is only a fallback to pick up due retries, rate-limit expirations, and circuit probes."
                        defaultValue={defaults ? formatDuration(defaults.poll_interval) : '1s'}
                        range="100ms – 60s"
                      />
                    </span>
                    <span className="setting-unit">{formatDuration(form.poll_interval)}</span>
                  </div>
                  <input id="poll-interval" type="number" className="input mono" disabled={!canWrite} min={100} max={60000} step={100} value={form.poll_interval} onChange={(e) => updateField('poll_interval', e.target.value)} required />
                </div>

                <div className="field">
                  <div className="setting-row-head">
                    <span className="setting-label-group">
                      <label htmlFor="circuit-threshold" className="field-label">Circuit Failure Threshold</label>
                      <HelpTooltip
                        label="Circuit Failure Threshold"
                        text="Number of consecutive failures before hookrelay pauses deliveries to that endpoint (opens the circuit) to avoid overloading a broken server."
                        defaultValue={`${defaults?.circuit_failure_threshold}`}
                        range="1 – 100"
                      />
                    </span>
                    <span className="setting-unit">{form.circuit_failure_threshold} fails</span>
                  </div>
                  <input id="circuit-threshold" type="number" className="input mono" disabled={!canWrite} min={1} max={100} value={form.circuit_failure_threshold} onChange={(e) => updateField('circuit_failure_threshold', e.target.value)} required />
                </div>

                <div className="field">
                  <div className="setting-row-head">
                    <span className="setting-label-group">
                      <label htmlFor="circuit-cooldown" className="field-label">Circuit Cooldown (ms)</label>
                      <HelpTooltip
                        label="Circuit Cooldown"
                        text="How long an open circuit stays paused before sending a single probe request (half-open state). If the probe succeeds, normal delivery resumes."
                        defaultValue={defaults ? formatDuration(defaults.circuit_cooldown_ms) : '1m'}
                        range="1s – 1h"
                      />
                    </span>
                    <span className="setting-unit">{formatDuration(form.circuit_cooldown_ms)}</span>
                  </div>
                  <input id="circuit-cooldown" type="number" className="input mono" disabled={!canWrite} min={1000} max={3600000} step={1000} value={form.circuit_cooldown_ms} onChange={(e) => updateField('circuit_cooldown_ms', e.target.value)} required />
                </div>
              </div>
            </div>

            {renderFooter()}
          </form>
        </div>
      )}

      {resolvedTab === 'limits' && <RuntimeLimitsSettings readOnly={!canWrite} />}

      {resolvedTab === 'kafka' && <KafkaReplySettings readOnly={!canWrite} />}

      {resolvedTab === 'retention' && <RetentionSettings />}

      {resolvedTab === 'transforms' && isSiteAdmin && (
        <form onSubmit={handleSaveTransformSettings} className="card" style={{ maxWidth: '820px' }}>
          <div className="card-header">
            <div>
              <h2 className="card-title">Transform Sandbox &amp; Organization VM Pools</h2>
              <p className="card-subtitle">
                Trade off efficiency (<code className="mono">vm-pool</code>) vs isolation (<code className="mono">isolated</code> / <code className="mono">disabled</code>). Per-organization overrides can be configured in Site Admin → Organizations.
              </p>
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

      {resolvedTab === 'smtp' && isSiteAdmin && (
        <form onSubmit={handleSaveSmtp} className="card" style={{ maxWidth: '820px' }}>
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

      {resolvedTab === 'sso' && isSiteAdmin && <OidcProvidersSettings />}
    </div>
  );
}
