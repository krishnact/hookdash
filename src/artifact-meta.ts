export const ARTIFACT_NAME_MAX = 120;
export const ARTIFACT_NOTES_MAX = 4000;

export type ParsedOptionalText =
  | { ok: true; value: string | null }
  | { ok: false; error: string };

/**
 * Optional display text for sources and endpoints.
 * Blank values become null. Undefined is treated as omitted by the caller.
 */
export function parseOptionalText(value: unknown, field: string, max: number): ParsedOptionalText {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: `${field} must be a string.` };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > max) {
    return { ok: false, error: `${field} must be at most ${max} characters.` };
  }
  return { ok: true, value: trimmed };
}

export function parseArtifactName(value: unknown): ParsedOptionalText {
  return parseOptionalText(value, 'name', ARTIFACT_NAME_MAX);
}

export function parseArtifactNotes(value: unknown): ParsedOptionalText {
  return parseOptionalText(value, 'notes', ARTIFACT_NOTES_MAX);
}
