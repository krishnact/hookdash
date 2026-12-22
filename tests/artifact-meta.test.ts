import { describe, expect, it } from 'vitest';
import { ARTIFACT_NAME_MAX, ARTIFACT_NOTES_MAX, parseArtifactName, parseArtifactNotes } from '../src/artifact-meta.js';

describe('artifact name and notes', () => {
  it('treats blank name and notes as empty', () => {
    expect(parseArtifactName('  ')).toEqual({ ok: true, value: null });
    expect(parseArtifactNotes(null)).toEqual({ ok: true, value: null });
    expect(parseArtifactNotes(undefined)).toEqual({ ok: true, value: null });
  });

  it('trims and keeps internal note text', () => {
    expect(parseArtifactName('  Orders API  ')).toEqual({ ok: true, value: 'Orders API' });
    expect(parseArtifactNotes('  first line\nsecond line  ')).toEqual({
      ok: true,
      value: 'first line\nsecond line',
    });
  });

  it('rejects non-strings and values over the limit', () => {
    expect(parseArtifactName(12).ok).toBe(false);
    expect(parseArtifactName('n'.repeat(ARTIFACT_NAME_MAX + 1)).ok).toBe(false);
    expect(parseArtifactNotes('n'.repeat(ARTIFACT_NOTES_MAX + 1)).ok).toBe(false);
    expect(parseArtifactName('n'.repeat(ARTIFACT_NAME_MAX))).toEqual({
      ok: true,
      value: 'n'.repeat(ARTIFACT_NAME_MAX),
    });
  });
});
