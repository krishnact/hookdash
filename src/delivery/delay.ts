export const MAX_INITIAL_DELAY_MS = 86_400_000; // 24 hours

/**
 * Per-endpoint initial delivery delay.
 *
 * `deliveries.first_eligible_at` is the persisted receipt-time gate
 * (`received_at + initial_delay_ms`). NULL means deliver immediately.
 * Retry backoff stays on `next_retry_at` and is never added to this delay.
 *
 * - Backlog recovery (WAL and spool drain) anchors to the original
 *   `received_at`, so a backlog older than the delay is eligible on insert.
 * - The timestamp lives on the delivery row, so a process restart does not
 *   recompute or extend it.
 * - Manual replay, bulk retry, and Diagnostics → Release Deferred clear
 *   `first_eligible_at` and deliver immediately.
 * - Changing `endpoints.initial_delay_ms` applies only to deliveries created
 *   after the change. Queued rows keep the timestamp they were given.
 */
export function computeFirstEligibleAt(
  receivedAt: string | Date,
  initialDelayMs?: number | null,
): string | null {
  const delay =
    typeof initialDelayMs === 'number' && Number.isFinite(initialDelayMs)
      ? Math.floor(initialDelayMs)
      : 0;
  if (delay <= 0) return null;

  const baseMs = receivedAt instanceof Date ? receivedAt.getTime() : Date.parse(receivedAt);
  const anchorMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  return new Date(anchorMs + Math.min(delay, MAX_INITIAL_DELAY_MS)).toISOString();
}

export interface DeliverySchedule {
  status: string;
  first_eligible_at?: string | null;
  next_retry_at?: string | null;
}

/** Overdue/due-now check: queued, initial delay elapsed, and retry backoff elapsed. */
export function isQueuedDeliveryDue(row: DeliverySchedule, nowMs: number = Date.now()): boolean {
  if (row.status !== 'pending' && row.status !== 'retrying') return false;
  if (isFuture(row.first_eligible_at, nowMs)) return false;
  if (isFuture(row.next_retry_at, nowMs)) return false;
  return true;
}

function isFuture(ts: string | null | undefined, nowMs: number): boolean {
  if (!ts) return false;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) && ms > nowMs;
}

/** SQL: row is not still waiting on its initial delay. `nowExpr` is NOW() or a timestamptz parameter. */
export function firstEligibleDueSql(alias: string, nowExpr: string): string {
  return `(${alias}.first_eligible_at IS NULL OR ${alias}.first_eligible_at <= ${nowExpr})`;
}

/** SQL: row is not still waiting on retry or rate-limit backoff. */
export function retryBackoffDueSql(alias: string, nowExpr: string): string {
  return `(${alias}.next_retry_at IS NULL OR ${alias}.next_retry_at <= ${nowExpr})`;
}

/**
 * Timestamp at which a queued row's initial delay and retry backoff have both elapsed.
 * NULL when the row is not waiting on either timer.
 */
export function nextGateSql(alias: string, nowExpr: string): string {
  return `CASE
    WHEN ${alias}.status IN ('pending', 'retrying')
     AND (
       (${alias}.first_eligible_at IS NOT NULL AND ${alias}.first_eligible_at > ${nowExpr})
       OR (${alias}.next_retry_at IS NOT NULL AND ${alias}.next_retry_at > ${nowExpr})
     )
    THEN GREATEST(
      COALESCE(${alias}.first_eligible_at, '-infinity'::timestamptz),
      COALESCE(${alias}.next_retry_at, '-infinity'::timestamptz)
    )
  END`;
}
