import { describe, expect, it } from 'vitest';
import { buildEmptyBuckets, parseStatsRange } from '../src/api/stats-range.js';

describe('stats time range parsing', () => {
  it('defaults to an unbounded last-24h chart window', () => {
    const range = parseStatsRange({});
    expect('error' in range).toBe(false);
    if ('error' in range) return;
    expect(range.bounded).toBe(false);
    expect(range.grain).toBe('hour');
    expect(buildEmptyBuckets(range)).toHaveLength(24);
  });

  it('uses hourly buckets for windows up to 48 hours', () => {
    const range = parseStatsRange({
      from: '2026-12-22T00:00:00.000Z',
      to: '2026-12-23T00:00:00.000Z',
    });
    expect('error' in range).toBe(false);
    if ('error' in range) return;
    expect(range.bounded).toBe(true);
    expect(range.grain).toBe('hour');
    expect(buildEmptyBuckets(range).length).toBeGreaterThanOrEqual(24);
  });

  it('uses daily buckets for windows longer than 48 hours', () => {
    const range = parseStatsRange({
      from: '2026-12-16T00:00:00.000Z',
      to: '2026-12-23T00:00:00.000Z',
    });
    expect('error' in range).toBe(false);
    if ('error' in range) return;
    expect(range.grain).toBe('day');
    expect(buildEmptyBuckets(range).every((bucket) => bucket.hour.length === 10)).toBe(true);
  });

  it('rejects inverted or invalid ranges', () => {
    expect(parseStatsRange({ from: 'nope' })).toEqual({ error: 'from and to must be valid ISO timestamps' });
    expect(parseStatsRange({
      from: '2026-12-23T00:00:00.000Z',
      to: '2026-12-22T00:00:00.000Z',
    })).toEqual({ error: 'from must be earlier than to' });
  });
});
