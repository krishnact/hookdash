import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { HelpTooltip } from './HelpTooltip.tsx';
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  ShieldCheckIcon,
  XIcon,
} from './Icons.tsx';

function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${(s / 60).toFixed(1)}m`;
}

function formatAge(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const diff = Date.now() - Date.parse(iso);
  if (Number.isNaN(diff)) return iso;
  if (diff < 1000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  return new Date(iso).toLocaleString();
}

interface DiagnosticsProps {
  onSystemStatusChange?: (status: any) => void;
  activeTab?: DiagnosticsTab;
  onTabChange?: (tab: DiagnosticsTab) => void;
  updatesPaused?: boolean;
}

const DIAGNOSTICS_REFRESH_MS = 5000;

type DiagnosticsTab = 'overview' | 'queue' | 'workers';

export function Diagnostics({
  onSystemStatusChange,
  activeTab: controlledTab,
  onTabChange,
  updatesPaused = false,
}: DiagnosticsProps = {}) {
  const [internalTab, setInternalTab] = useState<DiagnosticsTab>('overview');
  const activeTab = controlledTab ?? internalTab;
  const setActiveTab = (tab: DiagnosticsTab) => {
    if (onTabChange) {
      onTabChange(tab);
    } else {
      setInternalTab(tab);
    }
  };
  const [data, setData] = useState<any | null>(null);
  const [sysStatus, setSysStatus] = useState<any | null>(null);
  const [drainReason, setDrainReason] = useState('');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const busyRef = useRef(busy);
  const loadInFlightRef = useRef(false);
  busyRef.current = busy;

  const load = useCallback(async () => {
    if (loadInFlightRef.current) return;
    loadInFlightRef.current = true;
    try {
      const [res, sysRes] = await Promise.all([
        api.getDiagnostics(),
        api.getSystemStatus().catch(() => null),
      ]);
      setData(res);
      if (sysRes) {
        setSysStatus(sysRes);
        onSystemStatusChange?.(sysRes);
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load diagnostics.' });
    } finally {
      loadInFlightRef.current = false;
      setLoading(false);
    }
  }, [onSystemStatusChange]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (updatesPaused) return;
    const timer = window.setInterval(() => {
      if (busyRef.current || loadInFlightRef.current) return;
      void load();
    }, DIAGNOSTICS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load, updatesPaused]);

  const handleDrain = async () => {
    if (!window.confirm('Mark this instance DOWN (HTTP 503 on /readyz, /api/health, and /webhook/:source)? Load balancers like Caddy will stop sending new traffic to it.')) {
      return;
    }
    try {
      setBusy(true);
      setFeedback(null);
      const next = await api.drainSystem(drainReason.trim() || undefined);
      setSysStatus(next);
      onSystemStatusChange?.(next);
      setDrainReason('');
      setFeedback({
        type: 'success',
        message: 'Instance is now draining (returning HTTP 503 to load balancers).',
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to enter drain mode.' });
    } finally {
      setBusy(false);
    }
  };

  const handleResume = async () => {
    try {
      setBusy(true);
      setFeedback(null);
      const next = await api.resumeSystem();
      setSysStatus(next);
      onSystemStatusChange?.(next);
      setFeedback({
        type: 'success',
        message: next.ready
          ? 'Instance is back UP (returning HTTP 200 on readiness checks).'
          : 'Drain mode cleared, waiting for dependencies to report healthy.',
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to resume traffic.' });
    } finally {
      setBusy(false);
    }
  };

  const handleClearRejected = async () => {
    if (!window.confirm('Move rejected spool files into spool/recycle-bin (up to 5,000 per batch)? Payloads are preserved on disk and never deleted.')) {
      return;
    }
    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.clearRejectedSpool();
      await load();
      if (res.busy) {
        setFeedback({
          type: 'error',
          message: 'Background spool task is currently running. Wait a moment and try again.',
        });
      } else {
        setFeedback({
          type: 'success',
          message: `Moved ${Number(res.moved ?? 0).toLocaleString()} rejected spool file(s) to spool/recycle-bin. Remaining rejected: ${Number(res.remaining ?? 0).toLocaleString()}${res.counts_approximate ? '+' : ''} · Recycle bin: ${Number(res.recycle_bin_files ?? 0).toLocaleString()}${res.counts_approximate ? '+' : ''}${res.more_remaining ? ' — click again to move more.' : '.'}`,
        });
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to move rejected spool files to recycle bin.' });
    } finally {
      setBusy(false);
    }
  };

  const handleEmptyRecycleBin = async () => {
    if (
      !window.confirm(
        'PERMANENTLY DELETE up to 5,000 webhook payload files from spool/recycle-bin?\n\nThese files may contain real payloads. Make sure you have inspected or backed them up first.',
      )
    ) {
      return;
    }
    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.emptyRecycleBin();
      await load();
      if (res.busy) {
        setFeedback({
          type: 'error',
          message: 'Recycle bin cleanup is already running. Please wait a moment and try again.',
        });
      } else {
        setFeedback({
          type: 'success',
          message: `Permanently deleted ${Number(res.deleted ?? 0).toLocaleString()} file(s) from spool/recycle-bin. Remaining: ${Number(res.remaining ?? 0).toLocaleString()}${res.counts_approximate ? '+' : ''}${res.more_remaining ? ' — click again to delete more (for millions of files, host CLI deletion is fastest).' : '.'}`,
        });
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to empty recycle bin.' });
    } finally {
      setBusy(false);
    }
  };

  const handleCopyHealthUrl = async (path: string) => {
    const ok = await copyToClipboard(`${window.location.origin}${path}`);
    if (ok) {
      setCopiedPath(path);
      window.setTimeout(() => setCopiedPath((prev) => (prev === path ? null : prev)), 1500);
    }
  };

  const handleWake = async () => {
    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.wakeWorker();
      setFeedback({
        type: 'success',
        message: `Worker woken: dispatched ${res.dispatched} item(s), ${res.in_flight_count} in flight.`,
      });
      await load();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to wake worker.' });
    } finally {
      setBusy(false);
    }
  };

  const handleResetCircuit = async (id: string) => {
    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.resetEndpointCircuit(id);
      setFeedback({
        type: 'success',
        message: `Circuit reset to closed (dispatched ${res.dispatched} item(s)).`,
      });
      await load();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to reset circuit.' });
    } finally {
      setBusy(false);
    }
  };

  const handleReleaseDeferred = async () => {
    if (!window.confirm('Clear initial-delay and retry timers on pending deliveries and wake the worker?')) {
      return;
    }
    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.releaseDeferred(false);
      setFeedback({
        type: 'success',
        message: `Released ${res.released} deferred pending row(s); dispatched ${res.dispatched}.`,
      });
      await load();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to release deferred rows.' });
    } finally {
      setBusy(false);
    }
  };

  if (loading || !data) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading diagnostics...</div>;
  }

  const { worker, queue_summary: summary, endpoints, rate_limiter: rl } = data;

  const renderBlocker = (ep: any) => {
    switch (ep.blocker) {
      case 'inactive':
        return <span className="badge badge-failed"><span className="badge-dot" />Disabled</span>;
      case 'circuit_open':
        return (
          <span className="badge badge-failed mono">
            <span className="badge-dot" />Circuit open ({formatMs(ep.circuit_cooldown_remaining_ms)})
          </span>
        );
      case 'max_in_flight':
        return (
          <span className="badge badge-pending mono">
            <span className="badge-dot" />In-flight cap ({ep.in_flight_requests}/{ep.effective_max_in_flight})
          </span>
        );
      case 'in_flight':
        return (
          <span className="badge badge-retrying mono">
            <span className="badge-dot" />In flight ({ep.in_flight_count})
          </span>
        );
      case 'batch_waiting':
        return (
          <span className="badge badge-accent mono">
            <span className="badge-dot" />Batch {ep.waiting_batch.queued}/{ep.waiting_batch.batch_size} ({formatMs(ep.waiting_batch.flush_in_ms)})
          </span>
        );
      case 'due_ready':
        return <span className="badge badge-pending"><span className="badge-dot" />Ready (should drain)</span>;
      case 'deferred': {
        const gate = ep.next_eligible_at;
        const waitMs = gate ? Math.max(0, Date.parse(gate) - Date.now()) : 0;
        return (
          <span className="badge badge-pending mono">
            <span className="badge-dot" />Deferred ({formatMs(waitMs)})
          </span>
        );
      }
      default:
        return <span className="badge badge-neutral">Idle</span>;
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
      {/* Critical Worker Alerts */}
      {!worker.running && (
        <div className="banner banner-error">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
            <AlertTriangleIcon size={15} />
            <strong>Delivery worker is not running.</strong> No queued deliveries will be processed.
          </span>
        </div>
      )}

      {worker.last_error && (
        <div className="banner banner-error">
          <span>
            <strong>Last worker error</strong> ({formatAge(worker.last_error_at)}):{' '}
            <code className="mono">{worker.last_error}</code>
          </span>
        </div>
      )}

      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      {/* Focused Diagnostics Tabs */}
      <div className="settings-tabs" role="tablist" aria-label="Diagnostics sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'overview'}
          className={`settings-tab ${activeTab === 'overview' ? 'settings-tab-active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          Overview
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'queue'}
          className={`settings-tab ${activeTab === 'queue' ? 'settings-tab-active' : ''}`}
          onClick={() => setActiveTab('queue')}
        >
          Queue & Endpoints
          {summary.total_queued > 0 && (
            <span className="badge badge-pending mono" style={{ fontSize: '10px', padding: '0 6px' }}>
              {summary.total_queued.toLocaleString()}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'workers'}
          className={`settings-tab ${activeTab === 'workers' ? 'settings-tab-active' : ''}`}
          onClick={() => setActiveTab('workers')}
        >
          Workers & Spool
          {data.spool?.warning ? (
            <span className="badge badge-pending mono" style={{ fontSize: '10px', padding: '0 6px' }}>
              warn
            </span>
          ) : (data.spool?.pending_files ?? 0) > 0 ? (
            <span className="badge badge-pending mono" style={{ fontSize: '10px', padding: '0 6px' }}>
              {data.spool.pending_files}{data.spool.counts_approximate ? '+' : ''} spool
            </span>
          ) : data.worker_pods?.length > 0 ? (
            <span className="badge badge-success mono" style={{ fontSize: '10px', padding: '0 6px' }}>
              {data.worker_pods.length}
            </span>
          ) : null}
        </button>
      </div>

      {/* Load Balancer & Traffic Control (Caddy / Drain Mode) */}
      {activeTab === 'overview' && sysStatus && (
        <div className="card">
          <div className="card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <h2 className="card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                Load Balancer & Traffic Control
                <HelpTooltip
                  label="Drain Mode"
                  text="Take this instance out of load balancer rotation (Caddy/K8s). While draining, /readyz, /api/health, and POST /webhook/:source return HTTP 503 with Retry-After: 5, while /healthz stays 200 so the container is not restarted."
                />
              </h2>
              <span
                className={`badge ${
                  sysStatus.system?.mode === 'shutting_down'
                    ? 'badge-failed'
                    : sysStatus.system?.mode === 'draining'
                      ? 'badge-pending'
                      : sysStatus.ready
                        ? 'badge-success'
                        : 'badge-failed'
                }`}
              >
                <span className="badge-dot" />
                {sysStatus.system?.mode === 'shutting_down'
                  ? 'Shutting Down · 503'
                  : sysStatus.system?.mode === 'draining'
                    ? 'Draining · 503'
                    : sysStatus.ready
                      ? 'Ready · 200'
                      : 'Unhealthy · 503'}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              {sysStatus.system?.mode === 'up' && (
                <>
                  <input
                    type="text"
                    className="input"
                    style={{ width: '210px', padding: '5px 9px', fontSize: '12px' }}
                    placeholder="Reason (e.g. maintenance)"
                    value={drainReason}
                    onChange={(e) => setDrainReason(e.target.value)}
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ borderColor: 'var(--error-border)', color: 'var(--error-text-strong)' }}
                    onClick={handleDrain}
                    disabled={busy}
                  >
                    <PauseIcon size={12} /> Take Down (Drain)
                  </button>
                </>
              )}
              {sysStatus.system?.mode === 'draining' && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={handleResume}
                  disabled={busy}
                >
                  <ShieldCheckIcon size={13} /> Bring Back Up
                </button>
              )}
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {sysStatus.system?.mode !== 'up' && sysStatus.system?.reason && (
              <div className="banner banner-error">
                <span>
                  <strong>Active drain reason:</strong> {sysStatus.system.reason}
                  {sysStatus.system.updated_at ? ` · since ${formatAge(sysStatus.system.updated_at)}` : ''}
                </span>
              </div>
            )}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                {['/readyz', '/healthz', '/api/health'].map((path) => (
                  <button
                    key={path}
                    type="button"
                    className="btn btn-secondary btn-xs mono"
                    onClick={() => handleCopyHealthUrl(path)}
                    title={`Copy ${path} URL`}
                  >
                    {copiedPath === path ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                    {path}
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', gap: '14px', fontSize: '12px', color: 'var(--text-secondary)', flexWrap: 'wrap' }}>
                <span>
                  PostgreSQL:{' '}
                  <strong style={{ color: sysStatus.checks?.postgres?.ok ? 'var(--success-text)' : 'var(--error-text)' }}>
                    {sysStatus.checks?.postgres?.ok
                      ? `OK (${sysStatus.checks.postgres.latency_ms ?? 0}ms)`
                      : 'Down'}
                  </strong>
                </span>
                <span>
                  Spool pending: <strong className="mono">{sysStatus.checks?.spool?.pending_files ?? 0}</strong>
                </span>
                <span>
                  Queued: <strong className="mono">{sysStatus.queue?.total_queued ?? 0}</strong>
                </span>
                <span>
                  In flight: <strong className="mono">{sysStatus.queue?.in_flight ?? 0}</strong>
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Action Bar + Worker Summary */}
      {activeTab === 'overview' && (
      <div className="card">
        <div className="card-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h2 className="card-title">Delivery Worker Health</h2>
            <span className={`badge ${worker.running ? 'badge-success' : 'badge-failed'}`}>
              <span className="badge-dot" />
              {worker.running ? 'Running' : 'Stopped'}
            </span>
            {rl && (
              <span className={`badge ${rl.redis_connected ? 'badge-success' : 'badge-pending'}`}>
                RL: {rl.redis_connected ? 'Redis' : 'Redis offline'}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={load} disabled={busy}>
              <RefreshIcon size={12} /> Refresh
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={handleWake} disabled={busy}>
              <PlayIcon size={12} /> Wake Worker
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleReleaseDeferred} disabled={busy || summary.deferred_future === 0}>
              Release Deferred
            </button>
          </div>
        </div>

        <div className="card-body">
          <div className="kpi-grid-4">
            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
              <div className="field-hint">Concurrency Slots</div>
              <div className="mono" style={{ fontSize: '18px', fontWeight: 600, marginTop: '2px' }}>
                {worker.in_flight_count} / {worker.concurrency}
              </div>
              <div className="field-hint">{worker.available_slots} free</div>
            </div>
            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
              <div className="field-hint">Last Worker Tick</div>
              <div style={{ fontSize: '14px', fontWeight: 600, marginTop: '4px' }}>
                {formatAge(worker.last_tick_at)}
              </div>
              <div className="field-hint">Fallback poll {formatMs(worker.poll_interval_ms)}</div>
            </div>
            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
              <div className="field-hint">Last Completed</div>
              <div style={{ fontSize: '14px', fontWeight: 600, marginTop: '4px' }}>
                {formatAge(worker.last_completed_at)}
              </div>
              <div className="field-hint mono">{worker.total_completed.toLocaleString()} done</div>
            </div>
            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
              <div className="field-hint">Worker Errors</div>
              <div className="mono" style={{ fontSize: '18px', fontWeight: 600, marginTop: '2px', color: worker.total_errors > 0 ? 'var(--error-text)' : 'var(--text-primary)' }}>
                {worker.total_errors}
              </div>
              <div className="field-hint mono">{worker.total_dispatched.toLocaleString()} dispatched</div>
            </div>
          </div>
        </div>
      </div>
      )}

      {/* Queue Blocker Breakdown */}
      {activeTab === 'overview' && (
      <div className="kpi-grid-4">
        <div className="stat-card">
          <span className="stat-label">
            Due Now
            <HelpTooltip label="Due Now" text="Queued deliveries that are eligible to send right now. If this stays high while in-flight slots are free, click Wake Worker." />
          </span>
          <span className="stat-value" style={{ color: summary.due_now > 0 ? 'var(--warning-text)' : 'var(--text-primary)' }}>
            {summary.due_now.toLocaleString()}
          </span>
          <span className="stat-meta">of {summary.total_queued.toLocaleString()} queued</span>
        </div>

        <div className="stat-card">
          <span className="stat-label">
            Deferred (Timer)
            <HelpTooltip label="Deferred" text="Queued deliveries excluded from due counts until a future time. That timer is the initial delivery delay, a rate-limit deferral, or retry backoff." />
          </span>
          <span className="stat-value" style={{ color: summary.deferred_future > 0 ? 'var(--accent-icon)' : 'var(--text-primary)' }}>
            {summary.deferred_future.toLocaleString()}
          </span>
          <span className="stat-meta">
            {summary.earliest_next_retry_at
              ? `Next in ${formatMs(Math.max(0, Date.parse(summary.earliest_next_retry_at) - Date.now()))}`
              : 'None scheduled'}
          </span>
        </div>

        <div className="stat-card">
          <span className="stat-label">
            Circuit Open
            <HelpTooltip label="Circuit Open" text="Queued deliveries paused because the target endpoint failed repeatedly and opened its circuit breaker." />
          </span>
          <span className="stat-value" style={{ color: summary.blocked_circuit_open > 0 ? 'var(--error-text)' : 'var(--text-primary)' }}>
            {summary.blocked_circuit_open.toLocaleString()}
          </span>
          <span className="stat-meta">Paused during cooldown</span>
        </div>

        <div className="stat-card">
          <span className="stat-label">
            Disabled / Orphaned
            <HelpTooltip label="Disabled / Orphaned" text="Queued rows pointing to a disabled endpoint (active=0) or deleted endpoint. Enable the endpoint to resume." />
          </span>
          <span className="stat-value" style={{ color: summary.blocked_endpoint_inactive + summary.orphaned_endpoint > 0 ? 'var(--error-text)' : 'var(--text-primary)' }}>
            {(summary.blocked_endpoint_inactive + summary.orphaned_endpoint).toLocaleString()}
          </span>
          <span className="stat-meta">
            {summary.blocked_endpoint_inactive} disabled · {summary.orphaned_endpoint} orphaned
          </span>
        </div>
      </div>
      )}

      {/* Per-Endpoint Breakdown */}
      {activeTab === 'queue' && (
      <div className="card">
        <div className="card-header">
          <div>
            <h3 className="card-title">Per-Endpoint Queue Status</h3>
            <p className="card-subtitle">Shows why each endpoint's queued deliveries are waiting</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span className="badge badge-neutral mono">{endpoints.length} endpoints</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={load} disabled={busy}>
              <RefreshIcon size={12} /> Refresh
            </button>
          </div>
        </div>
        <div className="table-wrap">
          <table className="data-table" style={{ minWidth: '760px' }}>
            <thead>
              <tr>
                <th>Endpoint</th>
                <th>Blocker</th>
                <th>Pending</th>
                <th>Retrying</th>
                <th>Dead</th>
                <th>Last Error</th>
                <th style={{ textAlign: 'right' }}>Action</th>
              </tr>
            </thead>
            <tbody>
              {endpoints.length === 0 ? (
                <tr>
                  <td colSpan={7}>
                    <div className="empty-state">No endpoints configured yet.</div>
                  </td>
                </tr>
              ) : (
                endpoints.map((ep: any) => (
                  <tr key={ep.id}>
                    <td>
                      <div style={{ fontWeight: 500 }}>{ep.name?.trim() || ep.url}</div>
                      {ep.name?.trim() && (
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', wordBreak: 'break-all', marginTop: '2px' }}>{ep.url}</div>
                      )}
                      {ep.notes && (
                        <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '2px' }} title={ep.notes}>
                          {ep.notes.length > 120 ? `${ep.notes.slice(0, 120)}…` : ep.notes}
                        </div>
                      )}
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
                        {ep.rate_limit_count ? `RL ${ep.rate_limit_count}/${ep.rate_limit_window_sec}s` : 'Unlimited'}
                        {ep.batch_size ? ` · Batch ${ep.batch_size}/${ep.batch_window_ms}ms` : ''}
                      </div>
                    </td>
                    <td>{renderBlocker(ep)}</td>
                    <td className="mono">{ep.pending_count}</td>
                    <td className="mono">{ep.retrying_count}</td>
                    <td className="mono" style={{ color: ep.dead_count > 0 ? 'var(--dead-text)' : 'var(--text-muted)' }}>
                      {ep.dead_count}
                    </td>
                    <td style={{ maxWidth: '240px', fontSize: '11.5px', color: ep.last_error ? 'var(--error-text-strong)' : 'var(--text-muted)', wordBreak: 'break-word' }}>
                      {ep.last_error || '—'}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      {ep.circuit_state === 'open' && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => handleResetCircuit(ep.id)}
                          disabled={busy}
                        >
                          Reset Circuit
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* Durable Disk Spool (WAL) Status */}
      {activeTab === 'workers' && data.spool && (
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">Durable Disk Spool (WAL)</h3>
              <p className="card-subtitle mono" style={{ fontSize: '11px' }}>{data.spool.spool_dir}</p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span className={`badge ${data.spool.warning ? 'badge-pending' : data.spool.pending_files > 0 ? 'badge-pending' : 'badge-success'}`}>
                <span className="badge-dot" />
                {data.spool.warning
                  ? data.spool.recycle_bin_non_empty
                    ? 'Recycle bin non-empty'
                    : 'Spool threshold reached'
                  : data.spool.pending_files > 0
                    ? `${data.spool.pending_files.toLocaleString()}${data.spool.counts_approximate ? '+' : ''} waiting for DB`
                    : 'Synced'}
              </span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={load} disabled={busy}>
                <RefreshIcon size={12} /> Refresh
              </button>
              {(data.spool.rejected_files ?? 0) > 0 && (
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={handleClearRejected}
                  disabled={busy}
                >
                  Move Rejected to Recycle Bin
                </button>
              )}
              {(data.spool.recycle_bin_files ?? 0) > 0 && (
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  style={{ borderColor: 'var(--error-border)', color: 'var(--error-text-strong)' }}
                  onClick={handleEmptyRecycleBin}
                  disabled={busy}
                >
                  Empty Recycle Bin
                </button>
              )}
            </div>
          </div>
          <div className="card-body">
            {data.spool.warning && Array.isArray(data.spool.warning_reasons) && data.spool.warning_reasons.length > 0 && (
              <div className="banner banner-warning" style={{ marginBottom: '12px' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <AlertTriangleIcon size={15} />
                  <span>{data.spool.warning_reasons.join(' ')}</span>
                </span>
              </div>
            )}
            {data.spool.last_drain_error && (
              <div className="banner banner-error" style={{ marginBottom: '12px' }}>
                <span>Last drain error: <code className="mono">{data.spool.last_drain_error}</code></span>
              </div>
            )}
            <div className="kpi-grid-4">
              <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
                <div className="field-hint">Pending on Disk</div>
                <div className="mono" style={{ fontSize: '18px', fontWeight: 600, marginTop: '2px', color: data.spool.pending_files > 0 ? 'var(--warning-text)' : 'var(--text-primary)' }}>
                  {data.spool.pending_files.toLocaleString()}{data.spool.counts_approximate ? '+' : ''}
                </div>
                <div className="field-hint">
                  {data.spool.oldest_pending_age_ms !== null ? `Oldest ${formatMs(data.spool.oldest_pending_age_ms)}` : 'All drained'}
                  {data.spool.pending_warn_threshold ? ` · warn ≥${Number(data.spool.pending_warn_threshold).toLocaleString()}` : ''}
                </div>
              </div>
              <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
                <div className="field-hint">Drained to PG</div>
                <div className="mono" style={{ fontSize: '18px', fontWeight: 600, marginTop: '2px', color: 'var(--success-text)' }}>
                  {data.spool.drained_total.toLocaleString()}
                </div>
                <div className="field-hint">{data.spool.written_total.toLocaleString()} spooled · {formatAge(data.spool.last_drain_at)}</div>
              </div>
              <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '10px 12px' }}>
                <div className="field-hint">Rejected</div>
                <div className="mono" style={{ fontSize: '18px', fontWeight: 600, marginTop: '2px', color: data.spool.rejected_files > 0 ? 'var(--error-text)' : 'var(--text-primary)' }}>
                  {data.spool.rejected_files.toLocaleString()}{data.spool.counts_approximate ? '+' : ''}
                </div>
                <div className="field-hint">
                  Cap {Number(data.spool.rejected_max_files ?? 10000).toLocaleString()} · overflow goes to recycle bin
                </div>
              </div>
              <div style={{ background: 'var(--surface-2)', border: `1px solid ${data.spool.recycle_bin_files > 0 ? 'var(--warning-border)' : 'var(--border-color)'}`, borderRadius: '8px', padding: '10px 12px' }}>
                <div className="field-hint">Recycle Bin</div>
                <div className="mono" style={{ fontSize: '18px', fontWeight: 600, marginTop: '2px', color: data.spool.recycle_bin_files > 0 ? 'var(--warning-text)' : 'var(--text-primary)' }}>
                  {Number(data.spool.recycle_bin_files ?? 0).toLocaleString()}{data.spool.counts_approximate ? '+' : ''}
                </div>
                <div className="field-hint">
                  {data.spool.recycle_bin_files > 0
                    ? `Preserved in spool/recycle-bin`
                    : 'Empty (no payloads awaiting review)'}
                  {(data.spool.moved_to_recycle_bin_total ?? 0) > 0
                    ? ` · ${Number(data.spool.moved_to_recycle_bin_total).toLocaleString()} moved`
                    : ''}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Active Worker Pods */}
      {activeTab === 'workers' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">Active Worker Pods</h3>
              <p className="card-subtitle">Scale horizontally with <code className="mono">docker compose up --scale worker=N</code></p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span className={`badge ${data.worker_pods?.length > 0 ? 'badge-success' : 'badge-neutral'} mono`}>
                {data.worker_pods?.length ?? 0} online
              </span>
              {!data.spool && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={load} disabled={busy}>
                  <RefreshIcon size={12} /> Refresh
                </button>
              )}
            </div>
          </div>
          {!data.worker_pods || data.worker_pods.length === 0 ? (
            <div className="empty-state">No active worker pod heartbeats detected in the last 30 seconds.</div>
          ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Worker ID</th>
                  <th>Host / PID</th>
                  <th>In Flight</th>
                  <th>Completed</th>
                  <th>Errors</th>
                  <th style={{ textAlign: 'right' }}>Heartbeat</th>
                </tr>
              </thead>
              <tbody>
                {data.worker_pods.map((pod: any) => (
                  <tr key={pod.worker_id}>
                    <td className="mono" style={{ fontSize: '12px' }}>{pod.worker_id}</td>
                    <td className="mono" style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>{pod.hostname} · {pod.pid}</td>
                    <td className="mono">{pod.in_flight_count} / {pod.concurrency}</td>
                    <td className="mono">{pod.total_completed.toLocaleString()}</td>
                    <td className="mono" style={{ color: pod.total_errors > 0 ? 'var(--error-text)' : 'var(--text-muted)' }}>{pod.total_errors}</td>
                    <td style={{ textAlign: 'right', fontSize: '12px', color: 'var(--text-muted)' }}>{formatAge(pod.last_seen_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )}
        </div>
      )}

      {/* Currently In-Flight Requests */}
      {activeTab === 'queue' && worker.in_flight && worker.in_flight.length > 0 && (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Currently In-Flight Requests</h3>
            <span className="badge badge-retrying mono">{worker.in_flight.length}</span>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Endpoint</th>
                  <th>Batch</th>
                  <th style={{ textAlign: 'right' }}>Elapsed</th>
                </tr>
              </thead>
              <tbody>
                {worker.in_flight.map((item: any) => (
                  <tr key={item.id}>
                    <td className="mono" style={{ fontSize: '12px' }}>{item.id}</td>
                    <td style={{ wordBreak: 'break-all' }}>{item.endpoint_url}</td>
                    <td className="mono">{item.is_batch ? `${item.batch_size} events` : 'Single'}</td>
                    <td className="mono" style={{ textAlign: 'right', color: item.elapsed_ms > 10000 ? 'var(--warning-text)' : 'var(--text-secondary)' }}>
                      {formatMs(item.elapsed_ms)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
