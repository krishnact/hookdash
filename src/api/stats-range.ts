export type BucketGrain = 'hour' | 'day';

export interface ParsedStatsRange {
  from: string | null;
  to: string | null;
  bounded: boolean;
  chartFrom: Date;
  chartTo: Date;
  grain: BucketGrain;
}

function parseIsoParam(value: unknown): string | null | 'invalid' {
  if (value == null || value === '') return null;
  const parsed = Date.parse(String(value));
  if (Number.isNaN(parsed)) return 'invalid';
  return new Date(parsed).toISOString();
}

export function parseStatsRange(query: { from?: string; to?: string } | undefined): ParsedStatsRange | { error: string } {
  const fromParsed = parseIsoParam(query?.from);
  const toParsed = parseIsoParam(query?.to);
  if (fromParsed === 'invalid' || toParsed === 'invalid') {
    return { error: 'from and to must be valid ISO timestamps' };
  }
  if (fromParsed && toParsed && Date.parse(fromParsed) > Date.parse(toParsed)) {
    return { error: 'from must be earlier than to' };
  }

  const now = new Date();
  if (!fromParsed && !toParsed) {
    return {
      from: null,
      to: null,
      bounded: false,
      chartFrom: new Date(now.getTime() - 24 * 3600 * 1000),
      chartTo: now,
      grain: 'hour',
    };
  }

  const chartTo = toParsed ? new Date(toParsed) : now;
  const chartFrom = fromParsed
    ? new Date(fromParsed)
    : new Date(chartTo.getTime() - 24 * 3600 * 1000);
  const spanMs = Math.max(0, chartTo.getTime() - chartFrom.getTime());
  const grain: BucketGrain = spanMs > 48 * 3600 * 1000 ? 'day' : 'hour';

  return {
    from: fromParsed,
    to: toParsed,
    bounded: true,
    chartFrom,
    chartTo,
    grain,
  };
}

function formatHourBucket(date: Date): string {
  return date.toISOString().replace('T', ' ').substring(0, 16);
}

function formatDayBucket(date: Date): string {
  return date.toISOString().substring(0, 10);
}

export function buildEmpty24hBuckets(): { hour: string; count: number }[] {
  const buckets: { hour: string; count: number }[] = [];
  for (let i = 23; i >= 0; i--) {
    const d = new Date(Date.now() - i * 3600 * 1000);
    d.setUTCMinutes(0, 0, 0);
    buckets.push({ hour: formatHourBucket(d), count: 0 });
  }
  return buckets;
}

export function buildEmptyBuckets(range: ParsedStatsRange): { hour: string; count: number }[] {
  if (!range.bounded) return buildEmpty24hBuckets();

  const buckets: { hour: string; count: number }[] = [];
  if (range.grain === 'day') {
    const cursor = new Date(range.chartFrom);
    cursor.setUTCHours(0, 0, 0, 0);
    const end = new Date(range.chartTo);
    let guard = 0;
    while (cursor.getTime() <= end.getTime() && guard < 400) {
      buckets.push({ hour: formatDayBucket(cursor), count: 0 });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      guard += 1;
    }
    return buckets.length > 0 ? buckets : [{ hour: formatDayBucket(range.chartTo), count: 0 }];
  }

  const cursor = new Date(range.chartFrom);
  cursor.setUTCMinutes(0, 0, 0);
  const end = new Date(range.chartTo);
  let guard = 0;
  while (cursor.getTime() <= end.getTime() && guard < 80) {
    buckets.push({ hour: formatHourBucket(cursor), count: 0 });
    cursor.setUTCHours(cursor.getUTCHours() + 1);
    guard += 1;
  }
  return buckets.length > 0 ? buckets : [{ hour: formatHourBucket(range.chartTo), count: 0 }];
}

export function bucketSql(column: string, grain: BucketGrain): string {
  if (grain === 'day') {
    return `to_char(date_trunc('day', ${column} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`;
  }
  return `to_char(date_trunc('hour', ${column} AT TIME ZONE 'UTC'), 'YYYY-MM-DD HH24:00')`;
}

export function appendTimeFilter(column: string, range: ParsedStatsRange, params: unknown[]): string {
  let sql = '';
  if (range.from) {
    params.push(range.from);
    sql += ` AND ${column} >= $${params.length}::timestamptz`;
  }
  if (range.to) {
    params.push(range.to);
    sql += ` AND ${column} <= $${params.length}::timestamptz`;
  }
  return sql;
}

export function chartWindowFilter(column: string, range: ParsedStatsRange, params: unknown[]): string {
  if (!range.bounded) {
    params.push(range.chartFrom.toISOString());
    return ` AND ${column} >= $${params.length}::timestamptz`;
  }
  let sql = '';
  params.push(range.chartFrom.toISOString());
  sql += ` AND ${column} >= $${params.length}::timestamptz`;
  params.push(range.chartTo.toISOString());
  sql += ` AND ${column} <= $${params.length}::timestamptz`;
  return sql;
}

export function fillBuckets(
  buckets: { hour: string; count: number }[],
  rows: { hour_bucket: string; count: string | number }[],
): { hour: string; count: number }[] {
  for (const row of rows) {
    const match = buckets.find((bucket) => bucket.hour === row.hour_bucket);
    if (match) match.count = Number(row.count);
  }
  return buckets;
}
