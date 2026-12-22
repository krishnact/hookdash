import { describe, expect, it } from 'vitest';
import { parseTransformFailurePolicy } from '../src/delivery/transform-failure.js';

describe('transform failure policy', () => {
  it('defaults unknown values to park', () => {
    expect(parseTransformFailurePolicy(undefined)).toBe('park');
    expect(parseTransformFailurePolicy('dead')).toBe('park');
    expect(parseTransformFailurePolicy('park')).toBe('park');
  });

  it('accepts passthrough', () => {
    expect(parseTransformFailurePolicy('passthrough')).toBe('passthrough');
  });
});
