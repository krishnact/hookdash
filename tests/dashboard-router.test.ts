import { describe, expect, it } from 'vitest';
import { buildPath, parseLocation } from '../dashboard/src/utils/router.js';

describe('dashboard routes', () => {
  it('opens and builds the transform help route', () => {
    expect(parseLocation('/transforms')).toEqual({
      page: 'transforms',
      eventId: null,
      subTab: null,
    });
    expect(buildPath({ page: 'transforms' })).toBe('/transforms');
  });
});
