import { CronExpressionParser } from 'cron-parser';
import { nanoid } from 'nanoid';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { withTransaction } from '../db/connection.js';
import { getCronPool } from '../db/cron-role.js';
import { buildProviderSignatureHeader } from '../api/playground.js';
import type { Source } from '../types/index.js';
import { validateCronSql } from './sql-guard.js';

export type CronTargetType = 'http' | 'webhook' | 'sql';

export interface CronJobRow {
  id: string;
  workspace_id?: string;
  name: string;
  schedule: string;
  target_type: CronTargetType;
  source_name: string | null;
  target_url: string | null;
  method: string;
  headers: string | null;
  payload: string | null;
  sql_query: string | null;
  enabled: number;
  last_run_at: Date | string | null;
  last_status: string | null;
  last_error: string | null;
  next_run_at: Date | string | null;
  running_since: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export function computeNextRun(schedule: string, fromDate = new Date()): Date {
  const interval = CronExpressionParser.parse(schedule, {
    currentDate: fromDate,
    tz: 'UTC',
  });
  return interval.next().toDate();
}

export function validateCronExpression(
  schedule: string,
  count = 3,
): { valid: true; next_runs: string[] } | { valid: false; error: string } {
  try {
    const trimmed = schedule.trim();
    if (!trimmed) return { valid: false, error: 'Cron expression is required.' };
    const interval = CronExpressionParser.parse(trimmed, { tz: 'UTC' });
    const nextRuns: string[] = [];
    for (let i = 0; i < count; i++) {
      nextRuns.push(interval.next().toDate().toISOString());
    }
    return { valid: true, next_runs: nextRuns };
  } catch (err) {
    return { valid: false, error: (err as Error).message };
  }
}

export interface CronRunResult {
  run_id: string;
  job_id: string;
  status: 'success' | 'failed';
  duration_ms: number;
  status_code: number | null;
  output: string | null;
  error: string | null;
}

/**
 * Multi-pod safe cron scheduler backed by PostgreSQL FOR UPDATE SKIP LOCKED.
 * Supports scheduled HTTP requests, internal webhook injection, and PostgreSQL scripts.
 */
export class CronScheduler {
  private db: Pool;
  private app: FastifyInstance | null = null;
  private intervalId: NodeJS.Timeout | null = null;
  private isTicking = false;
  private readonly tickIntervalMs = 15_000;

  constructor(db: Pool, app?: FastifyInstance) {
    this.db = db;
    this.app = app ?? null;
  }

  setApp(app: FastifyInstance): void {
    this.app = app;
  }

  start(): void {
    if (this.intervalId) return;
    this.intervalId = setInterval(() => {
      if (this.isTicking) return;
      this.isTicking = true;
      void this.tick()
        .catch((err) => {
          console.error('[hookrelay-cron] Scheduler tick error:', err);
        })
        .finally(() => {
          this.isTicking = false;
        });
    }, this.tickIntervalMs);
    this.intervalId.unref?.();
    console.log('[hookrelay-cron] Started PostgreSQL cron scheduler (tick: 15s)');
  }

  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      console.log('[hookrelay-cron] Stopped cron scheduler');
    }
  }

  async tick(): Promise<number> {
    const claimed = await withTransaction(async (client) => {
      const res = await client.query<CronJobRow>(
        `WITH due AS (
           SELECT id
           FROM cron_jobs
           WHERE enabled = 1
             AND (next_run_at IS NULL OR next_run_at <= NOW())
             AND (running_since IS NULL OR running_since < NOW() - INTERVAL '10 minutes')
           ORDER BY next_run_at ASC NULLS FIRST
           LIMIT 20
           FOR UPDATE SKIP LOCKED
         )
         UPDATE cron_jobs cj
         SET running_since = NOW()
         FROM due
         WHERE cj.id = due.id
         RETURNING cj.*`,
      );
      return res.rows;
    });

    if (claimed.length === 0) return 0;

    await Promise.allSettled(
      claimed.map((job) => this.executeJob(job, true)),
    );
    return claimed.length;
  }

  async runJobById(jobId: string): Promise<CronRunResult> {
    const res = await this.db.query<CronJobRow>('SELECT * FROM cron_jobs WHERE id = $1', [jobId]);
    const job = res.rows[0];
    if (!job) {
      throw new Error('Cron job not found');
    }
    return this.executeJob(job, false);
  }

  private async executeJob(job: CronJobRow, advanceNextRun: boolean): Promise<CronRunResult> {
    const runId = `crun_${nanoid(12)}`;
    const startedAt = new Date();
    const startMs = performance.now();

    let status: 'success' | 'failed' = 'success';
    let statusCode: number | null = null;
    let output: string | null = null;
    let errorMsg: string | null = null;

    try {
      if (job.target_type === 'sql') {
        if (!job.sql_query || !job.sql_query.trim()) {
          throw new Error('sql_query is empty');
        }
        const sqlCheck = validateCronSql(job.sql_query);
        if (!sqlCheck.ok) {
          throw new Error(sqlCheck.error);
        }
        const result = await getCronPool().query(job.sql_query);
        const summary = Array.isArray(result)
          ? result.map((r) => `${r.command} (${r.rowCount ?? 0} rows)`).join('; ')
          : `${result.command ?? 'QUERY'} (${result.rowCount ?? 0} rows)`;
        output = summary.substring(0, 4000);
      } else if (job.target_type === 'webhook') {
        if (!job.source_name) throw new Error('source_name is required for webhook cron jobs');
        const wsId = job.workspace_id || 'ws_default';
        const wsRes = await this.db.query<{ slug: string }>(
          'SELECT slug FROM workspaces WHERE id = $1 LIMIT 1',
          [wsId],
        );
        const wsSlug = wsRes.rows[0]?.slug || 'default';
        const srcRes = await this.db.query<Source>(
          'SELECT * FROM sources WHERE workspace_id = $1 AND name = $2',
          [wsId, job.source_name],
        );
        const source = srcRes.rows[0];
        if (!source) throw new Error(`Source "${job.source_name}" not found in workspace "${wsSlug}"`);

        const rawBody = job.payload?.trim() || JSON.stringify({ event: 'cron.trigger', job: job.name, triggered_at: startedAt.toISOString() });
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          'x-hookrelay-cron': job.name,
          ...(job.headers ? JSON.parse(job.headers) : {}),
        };
        if (source.signing_secret) {
          const sig = buildProviderSignatureHeader(source.provider, source.signing_secret, rawBody);
          headers[sig.header] = sig.value;
        }

        if (this.app) {
          const injected = await this.app.inject({
            method: 'POST',
            url: `/webhook/${encodeURIComponent(wsSlug)}/${encodeURIComponent(source.name)}`,
            headers,
            payload: rawBody,
          });
          statusCode = injected.statusCode;
          output = injected.body.substring(0, 4000);
          if (injected.statusCode < 200 || injected.statusCode >= 300) {
            throw new Error(`Webhook returned HTTP ${injected.statusCode}`);
          }
        } else {
          throw new Error('Server app instance unavailable for internal webhook injection');
        }
      } else {
        if (!job.target_url) throw new Error('target_url is required for http cron jobs');
        const method = (job.method || 'POST').toUpperCase();
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          'x-hookrelay-cron': job.name,
          ...(job.headers ? JSON.parse(job.headers) : {}),
        };
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30_000);
        try {
          const fetchOpts: RequestInit = { method, headers, signal: controller.signal };
          if (method !== 'GET' && method !== 'HEAD') {
            fetchOpts.body = job.payload?.trim() || JSON.stringify({ event: 'cron.trigger', job: job.name, triggered_at: startedAt.toISOString() });
          }
          const resp = await fetch(job.target_url, fetchOpts);
          statusCode = resp.status;
          output = (await resp.text()).substring(0, 4000);
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (err) {
      status = 'failed';
      errorMsg = err instanceof Error ? err.message : String(err);
    }

    const durationMs = Math.round(performance.now() - startMs);
    const finishedAt = new Date();
    let nextRunIso: string | null = null;
    if (advanceNextRun) {
      try {
        nextRunIso = computeNextRun(job.schedule, finishedAt).toISOString();
      } catch {
        nextRunIso = null;
      }
    }

    await this.db.query(
      `INSERT INTO cron_runs (id, job_id, status, duration_ms, status_code, output, error, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [runId, job.id, status, durationMs, statusCode, output, errorMsg, startedAt.toISOString(), finishedAt.toISOString()],
    );

    if (advanceNextRun) {
      await this.db.query(
        `UPDATE cron_jobs
         SET last_run_at = $1, last_status = $2, last_error = $3, next_run_at = $4, running_since = NULL, updated_at = NOW()
         WHERE id = $5`,
        [finishedAt.toISOString(), status, errorMsg, nextRunIso, job.id],
      );
    } else {
      await this.db.query(
        `UPDATE cron_jobs
         SET last_run_at = $1, last_status = $2, last_error = $3, running_since = NULL, updated_at = NOW()
         WHERE id = $4`,
        [finishedAt.toISOString(), status, errorMsg, job.id],
      );
    }

    // Keep last 50 runs per job
    await this.db.query(
      `DELETE FROM cron_runs
       WHERE job_id = $1
         AND id NOT IN (SELECT id FROM cron_runs WHERE job_id = $1 ORDER BY started_at DESC LIMIT 50)`,
      [job.id],
    ).catch(() => {});

    return { run_id: runId, job_id: job.id, status, duration_ms: durationMs, status_code: statusCode, output, error: errorMsg };
  }
}
