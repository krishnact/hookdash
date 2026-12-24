import { describe, expect, it } from 'vitest';
import { toIsoTimestamp } from '../src/timestamps.js';

describe('toIsoTimestamp', () => {
  it('prints Date values with millisecond precision', () => {
    expect(toIsoTimestamp(new Date('2026-12-24T12:41:35.941Z')))
      .toBe('2026-12-24T12:41:35.941Z');
  });

  it('normalizes database strings to millisecond precision', () => {
    expect(toIsoTimestamp('2026-12-24 12:41:35')).toBe('2026-12-24T12:41:35.000Z');
  });

  it('returns null for empty values', () => {
    expect(toIsoTimestamp(null)).toBeNull();
    expect(toIsoTimestamp('')).toBeNull();
  });
});
