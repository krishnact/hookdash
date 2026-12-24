import React, { useState, useEffect } from 'react';
import { api } from '../api/client.ts';
import { CodeEditor } from './CodeEditor.tsx';
import { HelpTooltip } from './HelpTooltip.tsx';
import { SideDrawer } from './SideDrawer.tsx';
import { ClockIcon, EditIcon, PlayIcon, TrashIcon, XIcon } from './Icons.tsx';

interface CronJobsProps {
  sources: any[];
}

const PRESETS = [
  { label: 'Every min', expr: '* * * * *' },
  { label: 'Every 5m', expr: '*/5 * * * *' },
  { label: 'Hourly', expr: '0 * * * *' },
  { label: 'Daily 09:00', expr: '0 9 * * *' },
];

export function CronJobs({ sources }: CronJobsProps) {
  const [jobs, setJobs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [historyJob, setHistoryJob] = useState<any | null>(null);
  const [runs, setRuns] = useState<any[]>([]);

  // Form (shared between Create and Edit inside SideDrawer)
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingJob, setEditingJob] = useState<any | null>(null);
  const [name, setName] = useState('');
  const [schedule, setSchedule] = useState('*/5 * * * *');
  const [nextRunsPreview, setNextRunsPreview] = useState<string[] | null>(null);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [targetType, setTargetType] = useState<'http' | 'webhook' | 'sql'>('http');
  const [sourceName, setSourceName] = useState('');
  const [targetUrl, setTargetUrl] = useState('');
  const [method, setMethod] = useState<'GET' | 'POST' | 'PUT' | 'DELETE'>('POST');
  const [headersStr, setHeadersStr] = useState('');
  const [payloadStr, setPayloadStr] = useState('');
  const [sqlQuery, setSqlQuery] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);

  const loadJobs = async () => {
    try {
      setLoading(true);
      setJobs(await api.getCronJobs());
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to load cron jobs.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadJobs();
  }, []);

  useEffect(() => {
    const t = setTimeout(async () => {
      if (!schedule.trim()) {
        setNextRunsPreview(null);
        setScheduleError(null);
        return;
      }
      try {
        const res = await api.validateCron(schedule);
        setNextRunsPreview(res.next_runs);
        setScheduleError(null);
      } catch (err: any) {
        setNextRunsPreview(null);
        setScheduleError(err.message || 'Invalid cron expression');
      }
    }, 300);
    return () => clearTimeout(t);
  }, [schedule]);

  const resetForm = () => {
    setEditingJob(null);
    setName('');
    setSchedule('*/5 * * * *');
    setTargetType('http');
    setSourceName('');
    setTargetUrl('');
    setMethod('POST');
    setHeadersStr('');
    setPayloadStr('');
    setSqlQuery('');
    setEnabled(true);
    setDrawerOpen(false);
  };

  const openNew = () => {
    resetForm();
    setDrawerOpen(true);
    setFeedback(null);
  };

  const startEdit = (job: any) => {
    setEditingJob(job);
    setName(job.name);
    setSchedule(job.schedule);
    setTargetType(job.target_type);
    setSourceName(job.source_name || '');
    setTargetUrl(job.target_url || '');
    setMethod(job.method || 'POST');
    setHeadersStr(job.headers ? JSON.stringify(job.headers, null, 2) : '');
    setPayloadStr(job.payload || '');
    setSqlQuery(job.sql_query || '');
    setEnabled(Boolean(job.enabled));
    setDrawerOpen(true);
    setFeedback(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    let headers: Record<string, string> | null = null;
    if (headersStr.trim()) {
      try {
        headers = JSON.parse(headersStr.trim());
      } catch {
        setFeedback({ type: 'error', message: 'Headers must be valid JSON.' });
        return;
      }
    }

    const body = {
      name: name.trim(),
      schedule: schedule.trim(),
      target_type: targetType,
      source_name: targetType === 'webhook' ? sourceName || null : null,
      target_url: targetType === 'http' ? targetUrl.trim() || null : null,
      method,
      headers,
      payload: targetType !== 'sql' && payloadStr.trim() ? payloadStr : null,
      sql_query: targetType === 'sql' ? sqlQuery : null,
      enabled,
    };

    try {
      setSaving(true);
      setFeedback(null);
      if (editingJob) {
        await api.updateCronJob(editingJob.id, body);
        setFeedback({ type: 'success', message: `Cron job "${body.name}" updated.` });
      } else {
        await api.createCronJob(body);
        setFeedback({ type: 'success', message: `Cron job "${body.name}" created.` });
      }
      resetForm();
      await loadJobs();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to save cron job.' });
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (job: any) => {
    try {
      await api.updateCronJob(job.id, { enabled: !job.enabled });
      await loadJobs();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message });
    }
  };

  const handleDelete = async (job: any) => {
    if (!window.confirm(`Delete cron job "${job.name}"?`)) return;
    try {
      await api.deleteCronJob(job.id);
      if (editingJob?.id === job.id) resetForm();
      if (historyJob?.id === job.id) setHistoryJob(null);
      await loadJobs();
      setFeedback({ type: 'success', message: `Deleted "${job.name}".` });
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message });
    }
  };

  const handleRunNow = async (job: any) => {
    try {
      setRunningId(job.id);
      setFeedback(null);
      const res = await api.runCronJob(job.id);
      setFeedback({
        type: res.status === 'success' ? 'success' : 'error',
        message:
          res.status === 'success'
            ? `Job "${job.name}" succeeded in ${res.duration_ms}ms${res.output ? `: ${res.output.slice(0, 120)}` : ''}`
            : `Job "${job.name}" failed: ${res.error}`,
      });
      await loadJobs();
      if (historyJob?.id === job.id) {
        setRuns(await api.getCronRuns(job.id));
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message });
    } finally {
      setRunningId(null);
    }
  };

  const openHistory = async (job: any) => {
    setHistoryJob(job);
    try {
      setRuns(await api.getCronRuns(job.id));
    } catch {
      setRuns([]);
    }
  };

  if (loading) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading cron jobs...</div>;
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

      {/* Full-width Jobs List + History */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 }}>
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Scheduled Cron Jobs</h2>
              <p className="card-subtitle">Run HTTP calls, internal webhooks, or PostgreSQL scripts on a UTC cron schedule</p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span className="badge badge-neutral mono">{jobs.length}</span>
              <button type="button" className="btn btn-primary btn-xs" onClick={openNew}>
                + New Cron Job
              </button>
            </div>
          </div>

            <div className="table-wrap">
              <table className="data-table" style={{ minWidth: '640px' }}>
                <thead>
                  <tr>
                    <th>Job / Schedule</th>
                    <th>Type</th>
                    <th>Next Run (UTC)</th>
                    <th>Last Result</th>
                    <th>Status</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.length === 0 ? (
                    <tr>
                      <td colSpan={6}>
                        <div className="empty-state">
                          <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>No cron jobs scheduled</span>
                          <span style={{ fontSize: '12px' }}>Create an HTTP, webhook, or SQL automation on the right.</span>
                        </div>
                      </td>
                    </tr>
                  ) : (
                    jobs.map((job) => (
                      <tr key={job.id} className={editingJob?.id === job.id ? 'row-editing' : undefined}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{job.name}</div>
                          <code className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                            {job.schedule}
                          </code>
                        </td>
                        <td>
                          <span className="badge badge-accent" style={{ textTransform: 'uppercase', fontSize: '10px' }}>
                            {job.target_type}
                          </span>
                        </td>
                        <td className="mono" style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
                          {job.next_run_at ? new Date(job.next_run_at).toLocaleString() : '—'}
                        </td>
                        <td>
                          {job.last_status ? (
                            <span className={`badge ${job.last_status === 'success' ? 'badge-success' : 'badge-failed'}`}>
                              <span className="badge-dot" />
                              {job.last_status}
                            </span>
                          ) : (
                            <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>Never</span>
                          )}
                        </td>
                        <td>
                          <button
                            type="button"
                            className={`toggle-pill ${job.enabled ? 'toggle-pill-active' : ''}`}
                            onClick={() => handleToggle(job)}
                          >
                            <span className="badge-dot" style={{ background: job.enabled ? 'var(--success-color)' : 'var(--text-muted)' }} />
                            {job.enabled ? 'On' : 'Off'}
                          </button>
                        </td>
                        <td>
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '4px' }}>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => handleRunNow(job)} disabled={runningId === job.id} title="Run now">
                              <PlayIcon size={12} />
                            </button>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => openHistory(job)} title="View history">
                              <ClockIcon size={12} />
                            </button>
                            <button type="button" className="btn btn-ghost btn-xs" onClick={() => startEdit(job)} title="Edit job">
                              <EditIcon size={12} />
                            </button>
                            <button type="button" className="btn btn-ghost btn-xs" style={{ color: 'var(--error-text)' }} onClick={() => handleDelete(job)} title="Delete job">
                              <TrashIcon size={12} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {historyJob && (
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Run History: {historyJob.name}</h3>
                <button type="button" className="btn btn-ghost btn-xs" onClick={() => setHistoryJob(null)}>
                  <XIcon size={12} /> Close
                </button>
              </div>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Started</th>
                      <th>Status</th>
                      <th>Duration</th>
                      <th>Details</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.length === 0 ? (
                      <tr>
                        <td colSpan={4}><div className="empty-state" style={{ padding: '18px' }}>No executions recorded yet.</div></td>
                      </tr>
                    ) : (
                      runs.map((r) => (
                        <tr key={r.id}>
                          <td className="mono" style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
                            {new Date(r.started_at).toLocaleString()}
                          </td>
                          <td>
                            <span className={`badge ${r.status === 'success' ? 'badge-success' : 'badge-failed'}`}>
                              <span className="badge-dot" />{r.status}
                            </span>
                          </td>
                          <td className="mono" style={{ fontSize: '11.5px' }}>{r.duration_ms}ms</td>
                          <td className="mono" style={{ fontSize: '11px', color: r.error ? 'var(--error-text-strong)' : 'var(--text-muted)', wordBreak: 'break-word', maxWidth: '300px' }}>
                            {r.error || r.output || '—'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

      {/* On-Demand Create / Edit Drawer */}
      <SideDrawer
        open={drawerOpen}
        onClose={resetForm}
        title={editingJob ? `Edit "${editingJob.name}"` : 'New Cron Job'}
        subtitle="Standard 5-field UTC cron syntax"
        width="640px"
      >
        <form onSubmit={handleSubmit} className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px', padding: '20px 22px' }}>
            <div className="field">
              <label htmlFor="cron-name" className="field-label">Job Name</label>
              <input id="cron-name" type="text" className="input" placeholder="daily-rollup" value={name} onChange={(e) => setName(e.target.value)} required />
            </div>

            <div className="field">
              <div className="setting-row-head">
                <span className="setting-label-group">
                  <label htmlFor="cron-schedule" className="field-label">Schedule (UTC)</label>
                  <HelpTooltip label="Schedule" text="Standard 5-field cron expression: minute hour day-of-month month day-of-week. Runs in UTC." />
                </span>
              </div>
              <input id="cron-schedule" type="text" className="input mono" value={schedule} onChange={(e) => setSchedule(e.target.value)} required />
              <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                {PRESETS.map((p) => (
                  <button key={p.expr} type="button" className="btn btn-secondary btn-xs" onClick={() => setSchedule(p.expr)}>
                    {p.label}
                  </button>
                ))}
              </div>
              {scheduleError && <span style={{ fontSize: '11px', color: 'var(--error-text)' }}>{scheduleError}</span>}
              {nextRunsPreview && nextRunsPreview.length > 0 && (
                <span className="field-hint mono">
                  Next: {new Date(nextRunsPreview[0]).toLocaleString()}
                </span>
              )}
            </div>

            <div className="field">
              <div className="setting-row-head">
                <span className="setting-label-group">
                  <label htmlFor="cron-type" className="field-label">Action Type</label>
                  <HelpTooltip label="Action Type" text="HTTP sends an outbound request; Webhook triggers a local source; SQL runs as a restricted role that can DELETE only from events." />
                </span>
              </div>
              <select id="cron-type" className="input" value={targetType} onChange={(e) => setTargetType(e.target.value as any)}>
                <option value="http">HTTP Request</option>
                <option value="webhook">Trigger Webhook Source</option>
                <option value="sql">PostgreSQL Script (SQL)</option>
              </select>
            </div>

            {targetType === 'http' && (
              <>
                <div className="form-grid-2">
                  <div className="field">
                    <label className="field-label">Method</label>
                    <select className="input mono" value={method} onChange={(e) => setMethod(e.target.value as any)}>
                      <option value="POST">POST</option>
                      <option value="GET">GET</option>
                      <option value="PUT">PUT</option>
                      <option value="DELETE">DELETE</option>
                    </select>
                  </div>
                  <div className="field">
                    <label className="field-label">Target URL</label>
                    <input type="url" className="input" placeholder="https://..." value={targetUrl} onChange={(e) => setTargetUrl(e.target.value)} required />
                  </div>
                </div>
                <div className="field">
                  <label className="field-label">Headers (JSON, optional)</label>
                  <CodeEditor
                    value={headersStr}
                    onChange={setHeadersStr}
                    language="json"
                    minHeight="64px"
                    height="78px"
                    placeholder='{ "Authorization": "Bearer ..." }'
                    ariaLabel="Cron HTTP headers JSON editor"
                  />
                </div>
                {method !== 'GET' && (
                  <div className="field">
                    <label className="field-label">Payload (optional)</label>
                    <CodeEditor
                      value={payloadStr}
                      onChange={setPayloadStr}
                      language="json"
                      minHeight="84px"
                      height="110px"
                      placeholder='{ "event": "cron.tick" }'
                      ariaLabel="Cron HTTP payload JSON editor"
                    />
                  </div>
                )}
              </>
            )}

            {targetType === 'webhook' && (
              <>
                <div className="field">
                  <label className="field-label">Source</label>
                  <select className="input" value={sourceName} onChange={(e) => setSourceName(e.target.value)} required>
                    <option value="">Select source...</option>
                    {sources.map((s) => (
                      <option key={s.id} value={s.name}>{s.name} ({s.provider})</option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label className="field-label">Payload (optional)</label>
                  <CodeEditor
                    value={payloadStr}
                    onChange={setPayloadStr}
                    language="json"
                    minHeight="96px"
                    height="120px"
                    placeholder='{ "event": "cron.trigger" }'
                    ariaLabel="Cron webhook payload JSON editor"
                  />
                </div>
              </>
            )}

            {targetType === 'sql' && (
              <div className="field">
                <label className="field-label">PostgreSQL Script</label>
                <textarea
                  className="input mono"
                  rows={6}
                  placeholder="DELETE FROM events WHERE received_at < NOW() - INTERVAL '7 days' AND NOT EXISTS (...);"
                  value={sqlQuery}
                  onChange={(e) => setSqlQuery(e.target.value)}
                  style={{ fontSize: '11.5px' }}
                  required
                />
                <span className="field-hint">Runs as a restricted database role. DELETE is allowed only on the events table.</span>
              </div>
            )}

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', cursor: 'pointer' }}>
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              Enabled
            </label>

            <div style={{ display: 'flex', gap: '8px', paddingTop: '8px' }}>
              <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={saving || Boolean(scheduleError)}>
                {saving ? 'Saving...' : editingJob ? 'Save Changes' : 'Create Cron Job'}
              </button>
              <button type="button" className="btn btn-secondary" onClick={resetForm}>Cancel</button>
            </div>
          </form>
      </SideDrawer>
    </div>
  );
}
