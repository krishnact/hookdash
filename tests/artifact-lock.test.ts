import { describe, it, expect } from 'vitest';
import {
  isArtifactLocked,
  parseUnlockRequest,
  serializeLockFields,
} from '../src/artifact-lock.js';

describe('artifact locking (sources & endpoints)', () => {
  it('treats unlocked, permanently locked, temporarily unlocked, and expired unlocks accurately', () => {
    expect(isArtifactLocked({ locked: 0, unlocked_until: null })).toBe(false);
    expect(isArtifactLocked({ locked: 1, unlocked_until: null })).toBe(true);

    const future = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    expect(isArtifactLocked({ locked: 1, unlocked_until: future })).toBe(false);
    const serializedTemp = serializeLockFields({
      locked: 1,
      unlocked_until: future,
      locked_by: 'admin',
      locked_at: new Date().toISOString(),
    });
    expect(serializedTemp.is_locked).toBe(false);
    expect(serializedTemp.temporarily_unlocked).toBe(true);
    expect(serializedTemp.unlocked_until).toBe(future);

    const past = new Date(Date.now() - 10_000).toISOString();
    expect(isArtifactLocked({ locked: 1, unlocked_until: past })).toBe(true);
    expect(serializeLockFields({ locked: 1, unlocked_until: past }).temporarily_unlocked).toBe(false);
  });

  it('defaults temporary unlock to 4 hours, validates bounds, and supports permanent unlock', () => {
    const def = parseUnlockRequest({});
    expect(def.ok).toBe(true);
    if (def.ok && !def.permanent) {
      expect(def.durationHours).toBe(4);
      const diffHours = (Date.parse(def.unlockedUntil) - Date.now()) / (60 * 60 * 1000);
      expect(diffHours).toBeGreaterThan(3.9);
      expect(diffHours).toBeLessThan(4.1);
    }

    expect(parseUnlockRequest({ duration_hours: 0.1 }).ok).toBe(false);
    expect(parseUnlockRequest({ duration_hours: 500 }).ok).toBe(false);

    const perm = parseUnlockRequest({ permanent: true });
    expect(perm).toEqual({ ok: true, permanent: true, unlockedUntil: null });
  });
});
