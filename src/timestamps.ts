export function toIsoTimestamp(value: Date | string | null | undefined): string | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  const raw = value.includes('T') ? value : value.replace(' ', 'T');
  const parsed = new Date(raw.endsWith('Z') || /[+-]\d{2}(:?\d{2})?$/.test(raw) ? raw : `${raw}Z`);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}
