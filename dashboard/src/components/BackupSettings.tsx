import React, { useRef, useState } from 'react';
import { api } from '../api/client.ts';
import { downloadJsonFile, todayDateTag } from '../utils/download.ts';
import { XIcon } from './Icons.tsx';

export function BackupSettings() {
  const [includePendingExport, setIncludePendingExport] = useState(false);
  const [includeSecretsExport, setIncludeSecretsExport] = useState(false);
  const [importPending, setImportPending] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const handleDownloadBackup = async () => {
    try {
      setBusy(true);
      setFeedback(null);
      const data = await api.exportBackup({
        includePendingEvents: includePendingExport,
        includeSecrets: includeSecretsExport,
      });
      const filename = `hookrelay-backup-${todayDateTag()}.json`;
      downloadJsonFile(data, filename);
      const pendingNote = includePendingExport
        ? `, ${data.pending_events?.length ?? 0} pending event(s)`
        : '';
      setFeedback({
        type: 'success',
        message: `Downloaded ${filename} (${data.sources?.length ?? 0} sources, ${data.endpoints?.length ?? 0} endpoints, ${data.routers?.length ?? 0} routers, ${data.auth_tokens?.length ?? 0} tokens, ${data.cron_jobs?.length ?? 0} cron jobs${pendingNote}). Delivered events are excluded.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Backup failed: ${err.message}` });
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    try {
      setBusy(true);
      setFeedback(null);
      const parsed = JSON.parse(await file.text());
      const hasPending = Array.isArray(parsed.pending_events) && parsed.pending_events.length > 0;
      const confirmMsg = hasPending && importPending
        ? `Restore configuration and import ${parsed.pending_events.length} pending event(s) from "${file.name}"? Delivered events will never be imported.`
        : `Restore configuration from "${file.name}"? Existing matching records will be updated.`;
      if (!window.confirm(confirmMsg)) return;

      const res = await api.importBackup(parsed, importPending);
      const pendingNote =
        res.pending_deliveries_imported > 0
          ? `, ${res.pending_deliveries_imported} pending delivery(ies) queued`
          : '';
      const skippedNote =
        res.skipped_delivered_deliveries > 0
          ? ` (${res.skipped_delivered_deliveries} non-pending skipped)`
          : '';
      setFeedback({
        type: 'success',
        message: `Restored: ${res.sources} sources, ${res.endpoints} endpoints, ${res.routers ?? 0} routers, ${res.auth_tokens} tokens, ${res.settings} settings, ${res.cron_jobs} cron jobs${pendingNote}${skippedNote}.`,
      });
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Restore failed: ${err.message}` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '820px' }}>
      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">One-Click Backup</h2>
            <p className="card-subtitle">
              Exports all sources, endpoints, routers, auth token hashes, settings, and cron jobs. Delivered events are never exported.
            </p>
          </div>
        </div>
        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includePendingExport}
              onChange={(e) => setIncludePendingExport(e.target.checked)}
            />
            <span>Include pending &amp; retrying events (never includes delivered events)</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeSecretsExport}
              onChange={(e) => setIncludeSecretsExport(e.target.checked)}
            />
            <span>Include source signing secrets</span>
          </label>
          <div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleDownloadBackup}
              disabled={busy}
            >
              {busy ? 'Preparing...' : 'Download Full Backup (.json)'}
            </button>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Restore from Backup</h2>
            <p className="card-subtitle">
              Idempotently restores configuration into PostgreSQL. Any delivered event rows inside a file are strictly ignored.
            </p>
          </div>
        </div>
        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={importPending}
              onChange={(e) => setImportPending(e.target.checked)}
            />
            <span>Import pending &amp; retrying events if present in the backup file</span>
          </label>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={handleRestoreFile}
          />
          <div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => fileRef.current?.click()}
              disabled={busy}
            >
              {busy ? 'Restoring...' : 'Upload & Restore Backup (.json)'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
