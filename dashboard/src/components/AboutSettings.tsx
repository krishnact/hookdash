import { useEffect, useState } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { GITHUB_REPO_URL } from '../utils/project.ts';
import { CheckIcon, CopyIcon, RefreshIcon } from './Icons.tsx';

function formatUptime(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds)) return '—';
  const total = Math.floor(seconds);
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts: string[] = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0 || d > 0) parts.push(`${h}h`);
  if (m > 0 || h > 0 || d > 0) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

export function AboutSettings() {
  const [status, setStatus] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = async () => {
    try {
      setLoading(true);
      setError(null);
      setStatus(await api.getSystemStatus());
    } catch (err: any) {
      setError(err.message || 'Failed to load system info.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleCopyCommit = async (sha: string) => {
    const ok = await copyToClipboard(sha);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  if (loading && !status) {
    return <div style={{ color: 'var(--text-muted)', fontSize: '13px' }}>Loading system info...</div>;
  }

  const build = status?.build ?? {};
  const commitSha: string = build.commit_sha || 'unknown';
  const commitShort: string = build.commit_short || commitSha.slice(0, 7) || 'unknown';
  const hasCommit = commitSha !== 'unknown';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '820px' }}>
      {error && <div className="banner banner-error"><span>{error}</span></div>}

      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">About hookrelay</h2>
            <p className="card-subtitle">Build metadata, git commit hash, and live runtime status</p>
          </div>
          <button type="button" className="btn btn-secondary btn-xs" onClick={load} disabled={loading}>
            <RefreshIcon size={11} /> Refresh
          </button>
        </div>

        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="form-grid-2" style={{ gap: '14px' }}>
            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '12px 14px' }}>
              <div className="field-hint">Version</div>
              <div className="mono" style={{ fontSize: '16px', fontWeight: 600, marginTop: '3px' }}>
                v{build.version || status?.version || '0.2.0'}
              </div>
            </div>

            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '12px 14px' }}>
              <div className="field-hint">Git Commit</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '3px', flexWrap: 'wrap' }}>
                <span className={`badge ${hasCommit ? 'badge-accent' : 'badge-neutral'} mono`} style={{ fontSize: '12.5px' }}>
                  {commitShort}
                </span>
                {hasCommit && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => handleCopyCommit(commitSha)}
                    title={`Copy full commit SHA: ${commitSha}`}
                  >
                    {copied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                    {copied ? 'Copied' : 'Copy SHA'}
                  </button>
                )}
              </div>
              {hasCommit && commitSha !== commitShort && (
                <div className="mono" style={{ fontSize: '10.5px', color: 'var(--text-muted)', marginTop: '4px', wordBreak: 'break-all' }}>
                  {commitSha}
                </div>
              )}
            </div>

            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '12px 14px' }}>
              <div className="field-hint">Build Time</div>
              <div className="mono" style={{ fontSize: '12.5px', marginTop: '4px' }}>
                {build.build_time ? new Date(build.build_time).toLocaleString() : '—'}
              </div>
            </div>

            <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '12px 14px' }}>
              <div className="field-hint">Node.js Runtime</div>
              <div className="mono" style={{ fontSize: '12.5px', marginTop: '4px' }}>
                {build.node_version || '—'}
              </div>
            </div>
          </div>

          <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '14px' }}>
            <div className="field-hint">Source</div>
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noreferrer noopener"
              className="mono"
              style={{ display: 'inline-block', marginTop: '4px', color: 'var(--accent-color)', fontSize: '12.5px' }}
            >
              github.com/krishnact/hookrelay
            </a>
          </div>

          <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '14px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '12px', fontSize: '12.5px' }}>
            <div>
              <div className="field-hint">Instance Status</div>
              <div style={{ marginTop: '4px' }}>
                <span className={`badge ${status?.ready ? 'badge-success' : 'badge-failed'}`}>
                  <span className="badge-dot" />
                  {status?.status || 'unknown'}
                </span>
              </div>
            </div>
            <div>
              <div className="field-hint">Uptime</div>
              <div className="mono" style={{ marginTop: '4px', fontWeight: 500 }}>
                {formatUptime(status?.uptime)}
              </div>
            </div>
            <div>
              <div className="field-hint">PostgreSQL</div>
              <div style={{ marginTop: '4px', color: status?.checks?.postgres?.ok ? 'var(--success-text)' : 'var(--error-text)', fontWeight: 500 }}>
                {status?.checks?.postgres?.ok
                  ? `Connected (${status.checks.postgres.latency_ms ?? 0}ms)`
                  : 'Disconnected'}
              </div>
            </div>
            <div>
              <div className="field-hint">Rate Limiter</div>
              <div className="mono" style={{ marginTop: '4px', textTransform: 'capitalize' }}>
                {status?.rate_limiter?.backend || 'memory'}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
