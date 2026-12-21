export const LOCKED_HTTP_STATUS = 423;

export interface LockableRow {
  locked?: number | boolean | null;
  unlocked_until?: Date | string | null;
  locked_by?: string | null;
  locked_at?: Date | string | null;
}

export interface SerializedLockFields {
  locked: boolean;
  is_locked: boolean;
  temporarily_unlocked: boolean;
  unlocked_until: string | null;
  locked_by: string | null;
  locked_at: string | null;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/**
 * Determine whether an artifact (source or endpoint) is currently locked.
 * A locked artifact rejects edits/deletes from EVERYONE (including admins)
 * unless an admin has temporarily unlocked it and `unlocked_until` is in the future.
 */
export function isArtifactLocked(row: LockableRow): boolean {
  if (Number(row.locked) !== 1 && row.locked !== true) return false;
  if (!row.unlocked_until) return true;
  const untilMs =
    row.unlocked_until instanceof Date
      ? row.unlocked_until.getTime()
      : Date.parse(String(row.unlocked_until));
  return !Number.isFinite(untilMs) || Date.now() >= untilMs;
}

export function serializeLockFields(row: LockableRow): SerializedLockFields {
  const lockedFlag = Number(row.locked) === 1 || row.locked === true;
  const effectiveLocked = isArtifactLocked(row);
  const unlockedUntilIso = toIso(row.unlocked_until);
  return {
    locked: lockedFlag,
    is_locked: effectiveLocked,
    temporarily_unlocked: lockedFlag && !effectiveLocked && Boolean(unlockedUntilIso),
    unlocked_until: lockedFlag && !effectiveLocked ? unlockedUntilIso : null,
    locked_by: row.locked_by ?? null,
    locked_at: toIso(row.locked_at),
  };
}

export function parseUnlockRequest(body: unknown):
  | { ok: true; permanent: true; unlockedUntil: null }
  | { ok: true; permanent: false; unlockedUntil: string; durationHours: number }
  | { ok: false; error: string } {
  const b = (body ?? {}) as { duration_hours?: unknown; permanent?: unknown };
  if (b.permanent === true) {
    return { ok: true, permanent: true, unlockedUntil: null };
  }
  const rawHours = b.duration_hours === undefined || b.duration_hours === null ? 4 : Number(b.duration_hours);
  if (!Number.isFinite(rawHours) || rawHours < 0.25 || rawHours > 168) {
    return {
      ok: false,
      error: 'duration_hours must be between 0.25 (15 min) and 168 (7 days).',
    };
  }
  const until = new Date(Date.now() + rawHours * 60 * 60 * 1000).toISOString();
  return { ok: true, permanent: false, unlockedUntil: until, durationHours: rawHours };
}
