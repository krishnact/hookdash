import { ActivityIcon, AlertTriangleIcon, ClockIcon, TargetIcon } from './Icons.tsx';
import { ResizableCard, ResizableCardGrid } from './ResizableCardGrid.tsx';
import { formatBucketLabel } from '../utils/timeRange.ts';

interface StatsCardsProps {
  stats: any;
  expandedChart?: boolean;
  rangeLabel?: string;
}

export function StatsCards({ stats, expandedChart = false, rangeLabel }: StatsCardsProps) {
  if (!stats) return null;

  const events: { hour: string; count: number }[] = stats.events_per_hour || [];
  const counts = events.map((h) => h.count);
  const maxCount = Math.max(...counts, 1);
  const chartHeight = expandedChart ? 140 : 48;
  const chartWidth = expandedChart ? 640 : 280;
  const grain = stats.bucket === 'day' ? 'day' : 'hour';
  const volumeLabel = !rangeLabel || rangeLabel === 'All time'
    ? 'Volume (Last 24h)'
    : `Volume (${rangeLabel})`;
  const peakUnit = grain === 'day' ? '/day' : '/hr';

  const points = events
    .map((h, i) => {
      const x = (i / Math.max(events.length - 1, 1)) * chartWidth;
      const y = chartHeight - (h.count / maxCount) * (chartHeight - 8) - 2;
      return `${x},${y}`;
    })
    .join(' ');

  const filledPoints = events.length > 0 ? `0,${chartHeight} ${points} ${chartWidth},${chartHeight}` : '';

  const chartCard = events.length > 0 && (
    <ResizableCard id="stats.volume" defaultCols={12} className="stats-volume-card">
    <div className={`stat-card ${expandedChart ? '' : 'kpi-strip-chart'}`} style={{ gap: '8px' }}>
      <div className="stat-label">
        <span>{volumeLabel}</span>
        <span className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
          Peak {maxCount}{peakUnit}
        </span>
      </div>
      <div style={{ width: '100%', height: expandedChart ? '150px' : '50px' }}>
        <svg viewBox={`0 0 ${chartWidth} ${chartHeight}`} width="100%" height="100%" preserveAspectRatio="none">
          <defs>
            <linearGradient id={expandedChart ? 'chartGradFull' : 'chartGradCompact'} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent-color)" stopOpacity="0.32" />
              <stop offset="100%" stopColor="var(--accent-color)" stopOpacity="0.0" />
            </linearGradient>
          </defs>
          <line x1="0" y1={chartHeight / 2} x2={chartWidth} y2={chartHeight / 2} stroke="var(--chart-grid)" strokeWidth="1" />
          <line x1="0" y1={chartHeight - 1} x2={chartWidth} y2={chartHeight - 1} stroke="var(--chart-grid-strong)" strokeWidth="1" />
          {points && (
            <polygon
              points={filledPoints}
              fill={`url(#${expandedChart ? 'chartGradFull' : 'chartGradCompact'})`}
            />
          )}
          {points && (
            <polyline
              points={points}
              fill="none"
              stroke="var(--accent-color)"
              strokeWidth={expandedChart ? '2' : '1.75'}
              strokeLinejoin="round"
            />
          )}
        </svg>
      </div>
      {expandedChart && (
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'var(--text-muted)' }}>
          <span>{formatBucketLabel(events[0]?.hour) || 'Start'}</span>
          <span>{formatBucketLabel(events[Math.floor(events.length / 2)]?.hour) || ''}</span>
          <span>Now</span>
        </div>
      )}
    </div>
    </ResizableCard>
  );

  const cards = (
    <>
      <ResizableCard id="stats.total" defaultCols={3}>
      <div className="stat-card animate-fade-in">
        <div className="stat-label">
          <span>Total Webhooks</span>
          <ActivityIcon size={14} style={{ color: 'var(--text-muted)' }} />
        </div>
        <div className="stat-value">{stats.total_events.toLocaleString()}</div>
        <div className="stat-meta" style={{ color: 'var(--success-text)' }}>
          {rangeLabel && rangeLabel !== 'All time'
            ? rangeLabel
            : `+${stats.events_today.toLocaleString()} today`}
        </div>
      </div>
      </ResizableCard>

      <ResizableCard id="stats.delivery" defaultCols={3}>
      <div className="stat-card animate-fade-in">
        <div className="stat-label">
          <span>Delivery Rate</span>
          <TargetIcon size={14} style={{ color: 'var(--text-muted)' }} />
        </div>
        <div
          className="stat-value"
          style={{ color: stats.success_rate >= 95 ? 'var(--success-text)' : stats.success_rate >= 80 ? 'var(--warning-text)' : 'var(--error-text)' }}
        >
          {stats.success_rate}%
        </div>
        <div className="stat-meta">
          {stats.successful_deliveries.toLocaleString()} / {stats.total_deliveries.toLocaleString()} deliveries
        </div>
      </div>
      </ResizableCard>

      <ResizableCard id="stats.pending" defaultCols={3}>
      <div className="stat-card animate-fade-in">
        <div className="stat-label">
          <span>Pending Queue</span>
          <ClockIcon size={14} style={{ color: 'var(--text-muted)' }} />
        </div>
        <div
          className="stat-value"
          style={{ color: stats.pending_deliveries > 0 ? 'var(--warning-text)' : 'var(--text-primary)' }}
        >
          {stats.pending_deliveries.toLocaleString()}
        </div>
        <div className="stat-meta">Awaiting dispatch / retry</div>
      </div>
      </ResizableCard>

      <ResizableCard id="stats.dead" defaultCols={3}>
      <div className="stat-card animate-fade-in">
        <div className="stat-label">
          <span>Dead Letter</span>
          <AlertTriangleIcon size={14} style={{ color: 'var(--text-muted)' }} />
        </div>
        <div
          className="stat-value"
          style={{ color: stats.dead_deliveries > 0 ? 'var(--error-text)' : 'var(--text-primary)' }}
        >
          {stats.dead_deliveries.toLocaleString()}
        </div>
        <div className="stat-meta">Exceeded max retries</div>
      </div>
      </ResizableCard>
    </>
  );

  return (
    <ResizableCardGrid>
      {cards}
      {chartCard}
    </ResizableCardGrid>
  );
}
