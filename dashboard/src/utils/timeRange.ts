export type DatePresetId =
  | 'all'
  | '15m'
  | '90m'
  | '24h'
  | 'today'
  | 'yesterday'
  | 'older_90m'
  | '7d'
  | '30d'
  | 'custom';

export interface TimeRangeState {
  preset: DatePresetId;
  fromLocal: string;
  toLocal: string;
  fromIso: string;
  toIso: string;
}

export const TIME_RANGE_STORAGE_KEY = 'hookrelay.timeRange';

export const TIME_RANGE_PRESETS: { id: Exclude<DatePresetId, 'custom'>; label: string }[] = [
  { id: 'all', label: 'All time' },
  { id: '15m', label: '15m' },
  { id: '90m', label: '90m' },
  { id: '24h', label: '24h' },
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: '7d', label: '7d' },
  { id: '30d', label: '30d' },
];

const RELATIVE_PRESETS = new Set<DatePresetId>([
  '15m',
  '90m',
  '24h',
  'today',
  'yesterday',
  'older_90m',
  '7d',
  '30d',
]);

export function toLocalDateTimeInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function localInputToIso(value: string, endOfMinute = false): string {
  if (!value) return '';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return '';
  if (endOfMinute && value.length === 16) {
    parsed.setSeconds(59, 999);
  }
  return parsed.toISOString();
}

export function computeDatePreset(preset: Exclude<DatePresetId, 'all' | 'custom'>): {
  fromIso: string;
  toIso: string;
  fromLocal: string;
  toLocal: string;
} {
  const now = new Date();
  let fromDate: Date | null = null;
  let toDate: Date | null = null;

  switch (preset) {
    case '15m':
      fromDate = new Date(now.getTime() - 15 * 60_000);
      break;
    case '90m':
      fromDate = new Date(now.getTime() - 90 * 60_000);
      break;
    case '24h':
      fromDate = new Date(now.getTime() - 24 * 60 * 60_000);
      break;
    case 'today':
      fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      break;
    case 'yesterday':
      fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0, 0, 0, 0);
      toDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 23, 59, 59, 999);
      break;
    case 'older_90m':
      toDate = new Date(now.getTime() - 90 * 60_000);
      break;
    case '7d':
      fromDate = new Date(now.getTime() - 7 * 24 * 60 * 60_000);
      break;
    case '30d':
      fromDate = new Date(now.getTime() - 30 * 24 * 60 * 60_000);
      break;
  }

  return {
    fromIso: fromDate ? fromDate.toISOString() : '',
    toIso: toDate ? toDate.toISOString() : '',
    fromLocal: fromDate ? toLocalDateTimeInput(fromDate) : '',
    toLocal: toDate ? toLocalDateTimeInput(toDate) : '',
  };
}

export function emptyTimeRange(): TimeRangeState {
  return { preset: 'all', fromLocal: '', toLocal: '', fromIso: '', toIso: '' };
}

export function applyTimeRangePreset(preset: DatePresetId, current?: TimeRangeState): TimeRangeState {
  if (preset === 'all') return emptyTimeRange();
  if (preset === 'custom') {
    return {
      preset: 'custom',
      fromLocal: current?.fromLocal ?? '',
      toLocal: current?.toLocal ?? '',
      fromIso: current?.fromIso ?? '',
      toIso: current?.toIso ?? '',
    };
  }
  const range = computeDatePreset(preset);
  return { preset, ...range };
}

export function defaultTimeRange(): TimeRangeState {
  return applyTimeRangePreset('24h');
}

export function resolveTimeRange(state: TimeRangeState): TimeRangeState {
  if (state.preset === 'all') return emptyTimeRange();
  if (state.preset === 'custom') {
    return {
      ...state,
      fromIso: state.fromIso || localInputToIso(state.fromLocal, false),
      toIso: state.toIso || localInputToIso(state.toLocal, true),
    };
  }
  if (RELATIVE_PRESETS.has(state.preset)) {
    return { preset: state.preset, ...computeDatePreset(state.preset) };
  }
  return state;
}

export function timeRangeLabel(state: TimeRangeState): string {
  if (state.preset === 'all') return 'All time';
  if (state.preset === 'custom') return 'Custom';
  if (state.preset === 'older_90m') return 'Older than 90m';
  return TIME_RANGE_PRESETS.find((p) => p.id === state.preset)?.label ?? 'Custom';
}

export function timeRangeQuery(state: TimeRangeState): { from?: string; to?: string } {
  const resolved = resolveTimeRange(state);
  const query: { from?: string; to?: string } = {};
  if (resolved.fromIso) query.from = resolved.fromIso;
  if (resolved.toIso) query.to = resolved.toIso;
  return query;
}

export function formatBucketLabel(bucket: string | undefined): string {
  if (!bucket) return '';
  if (bucket.length <= 10) return bucket.slice(5);
  return bucket.slice(11, 16);
}

export function loadTimeRange(): TimeRangeState {
  try {
    const raw = window.localStorage.getItem(TIME_RANGE_STORAGE_KEY);
    if (!raw) return defaultTimeRange();
    const parsed = JSON.parse(raw) as Partial<TimeRangeState>;
    const preset = parsed.preset;
    if (!preset) return defaultTimeRange();
    if (preset === 'custom') {
      return resolveTimeRange({
        preset: 'custom',
        fromLocal: parsed.fromLocal ?? '',
        toLocal: parsed.toLocal ?? '',
        fromIso: parsed.fromIso ?? '',
        toIso: parsed.toIso ?? '',
      });
    }
    return applyTimeRangePreset(preset);
  } catch {
    return defaultTimeRange();
  }
}

export function persistTimeRange(state: TimeRangeState): void {
  try {
    window.localStorage.setItem(TIME_RANGE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage errors
  }
}
