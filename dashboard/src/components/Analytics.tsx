import { useState, useEffect, useMemo, useCallback } from 'react';
import { api } from '../api/client.ts';
import { StatsCards } from './StatsCards.tsx';
import { SideDrawer } from './SideDrawer.tsx';
import { StatusBadge } from './StatusBadge.tsx';
import { PlugIcon, RefreshIcon, SearchIcon, SendIcon, XIcon } from './Icons.tsx';
import { endpointLabel } from '../utils/artifact-label.ts';
import {
  formatBucketLabel,
  timeRangeLabel,
  timeRangeQuery,
  type TimeRangeState,
} from '../utils/timeRange.ts';

interface AnalyticsProps {
  stats: any;
  timeRange: TimeRangeState;
  onSelectEvent?: (id: string) => void;
}

type TypeFilter = 'all' | 'source' | 'endpoint';
type SortBy = 'volume' | 'success_rate' | 'pending' | 'errors' | 'name';

interface HourlyPoint {
  hour: string;
  count: number;
}

function formatAge(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const diff = Date.now() - Date.parse(iso);
  if (Number.isNaN(diff)) return iso;
  if (diff < 1000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(iso).toLocaleDateString();
}

function rateColor(rate: number): string {
  if (rate >= 95) return 'var(--success-text)';
  if (rate >= 80) return 'var(--warning-text)';
  return 'var(--error-text)';
}

function MiniSparkline({ points, color = 'var(--accent-color)' }: { points: HourlyPoint[]; color?: string }) {
  const w = 160;
  const h = 30;
  const max = Math.max(...points.map((p) => p.count), 1);
  const poly = points
    .map((p, idx) => {
      const x = (idx / Math.max(points.length - 1, 1)) * w;
      const y = h - (p.count / max) * (h - 5) - 2;
      return `${x},${y}`;
    })
    .join(' ');
  const fill = `0,${h} ${poly} ${w},${h}`;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} width="100%" height={h} preserveAspectRatio="none" aria-hidden="true">
      <polygon points={fill} fill={color} fillOpacity="0.14" />
      <polyline points={poly} fill="none" stroke={color} strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}

function HourlyAreaChart({ points, label }: { points: HourlyPoint[]; label: string }) {
  const w = 600;
  const h = 130;
  const max = Math.max(...points.map((p) => p.count), 1);
  const grain = points[0]?.hour && points[0].hour.length <= 10 ? 'day' : 'hour';
  const poly = points
    .map((p, idx) => {
      const x = (idx / Math.max(points.length - 1, 1)) * w;
      const y = h - (p.count / max) * (h - 12) - 4;
      return `${x},${y}`;
    })
    .join(' ');
  const fill = `0,${h} ${poly} ${w},${h}`;

  return (
    <div style={{ background: 'var(--surface-2)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '12px 14px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
        <span>{label}</span>
        <span className="mono" style={{ color: 'var(--text-muted)' }}>Peak {max}/{grain === 'day' ? 'day' : 'hr'}</span>
      </div>
      <div style={{ width: '100%', height: '130px' }}>
        <svg viewBox={`0 0 ${w} ${h}`} width="100%" height="100%" preserveAspectRatio="none">
          <line x1="0" y1={h / 2} x2={w} y2={h / 2} stroke="var(--chart-grid)" strokeWidth="1" />
          <line x1="0" y1={h - 1} x2={w} y2={h - 1} stroke="var(--chart-grid-strong)" strokeWidth="1" />
          <polygon points={fill} fill="var(--accent-soft)" />
          <polyline points={poly} fill="none" stroke="var(--accent-color)" strokeWidth="2" strokeLinejoin="round" />
        </svg>
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
        <span>{formatBucketLabel(points[0]?.hour) || 'Start'} UTC</span>
        <span>{formatBucketLabel(points[Math.floor(points.length / 2)]?.hour) || ''} UTC</span>
        <span>Now</span>
      </div>
    </div>
  );
}

function StatusStackedBar({
  success,
  pending,
  retrying,
  failed,
  dead,
  showLegend = false,
}: {
  success: number;
  pending: number;
  retrying: number;
  failed: number;
  dead: number;
  showLegend?: boolean;
}) {
  const total = success + pending + retrying + failed + dead;
  const pct = (n: number) => (total > 0 ? (n / total) * 100 : 0);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: showLegend ? '8px' : '0' }}>
      <div
        style={{
          height: '6px',
          width: '100%',
          background: 'var(--surface-3)',
          borderRadius: '999px',
          overflow: 'hidden',
          display: 'flex',
        }}
        title={`Success: ${success}, Pending: ${pending}, Retrying: ${retrying}, Failed: ${failed}, Dead: ${dead}`}
      >
        {success > 0 && <div style={{ width: `${pct(success)}%`, background: 'var(--success-color)' }} />}
        {pending > 0 && <div style={{ width: `${pct(pending)}%`, background: 'var(--warning-color)' }} />}
        {retrying > 0 && <div style={{ width: `${pct(retrying)}%`, background: 'var(--accent-color)' }} />}
        {failed > 0 && <div style={{ width: `${pct(failed)}%`, background: 'var(--error-color)' }} />}
        {dead > 0 && <div style={{ width: `${pct(dead)}%`, background: 'var(--dead-color)' }} />}
      </div>
      {showLegend && (
        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', fontSize: '11.5px', color: 'var(--text-secondary)' }}>
          <span><span style={{ color: 'var(--success-color)' }}>●</span> Success <strong className="mono">{success.toLocaleString()}</strong></span>
          <span><span style={{ color: 'var(--warning-color)' }}>●</span> Pending <strong className="mono">{pending.toLocaleString()}</strong></span>
          <span><span style={{ color: 'var(--accent-color)' }}>●</span> Retrying <strong className="mono">{retrying.toLocaleString()}</strong></span>
          <span><span style={{ color: 'var(--error-color)' }}>●</span> Failed <strong className="mono">{failed.toLocaleString()}</strong></span>
          <span><span style={{ color: 'var(--dead-color)' }}>●</span> Dead <strong className="mono">{dead.toLocaleString()}</strong></span>
        </div>
      )}
    </div>
  );
}

export function Analytics({ stats, timeRange, onSelectEvent }: AnalyticsProps) {
  const rangeLabel = timeRangeLabel(timeRange);
  const [breakdown, setBreakdown] = useState<{ sources: any[]; endpoints: any[] }>({
    sources: [],
    endpoints: [],
  });
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [sortBy, setSortBy] = useState<SortBy>('volume');

  const [selected, setSelected] = useState<{ kind: 'source' | 'endpoint'; id: string; label: string } | null>(null);
  const [detail, setDetail] = useState<any | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const loadBreakdown = useCallback(async () => {
    try {
      setLoading(true);
      const res = await api.getStatsBreakdown(timeRangeQuery(timeRange));
      setBreakdown({
        sources: Array.isArray(res?.sources) ? res.sources : [],
        endpoints: Array.isArray(res?.endpoints) ? res.endpoints : [],
      });
    } catch (err) {
      console.error('Failed to load analytics breakdown:', err);
    } finally {
      setLoading(false);
    }
  }, [timeRange.preset, timeRange.fromIso, timeRange.toIso]);

  useEffect(() => {
    loadBreakdown();
  }, [loadBreakdown]);

  const openDetail = (kind: 'source' | 'endpoint', id: string, label: string) => {
    setSelected({ kind, id, label });
  };

  useEffect(() => {
    if (!selected) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetail(null);
    setDetailLoading(true);
    const query = timeRangeQuery(timeRange);
    const request =
      selected.kind === 'source'
        ? api.getSourceStatsDetail(selected.id, query)
        : api.getEndpointStatsDetail(selected.id, query);
    request
      .then((data) => {
        if (!cancelled) setDetail(data);
      })
      .catch((err) => {
        console.error('Failed to load stats detail:', err);
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selected, timeRange.preset, timeRange.fromIso, timeRange.toIso]);

  const filteredSources = useMemo(() => {
    if (typeFilter === 'endpoint') return [];
    const q = search.trim().toLowerCase();
    const rows = breakdown.sources.filter(
      (s) => !q || s.name.toLowerCase().includes(q) || s.provider.toLowerCase().includes(q),
    );
    return [...rows].sort((a, b) => {
      if (sortBy === 'success_rate') return b.success_rate - a.success_rate;
      if (sortBy === 'pending') return (b.pending_count + b.retrying_count) - (a.pending_count + a.retrying_count);
      if (sortBy === 'errors') return (b.failed_count + b.dead_count) - (a.failed_count + a.dead_count);
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      return b.total_events - a.total_events;
    });
  }, [breakdown.sources, search, typeFilter, sortBy]);

  const filteredEndpoints = useMemo(() => {
    if (typeFilter === 'source') return [];
    const q = search.trim().toLowerCase();
    const rows = breakdown.endpoints.filter(
      (ep) =>
        !q ||
        ep.url.toLowerCase().includes(q) ||
        (ep.name ?? '').toLowerCase().includes(q) ||
        (ep.notes ?? '').toLowerCase().includes(q) ||
        (ep.source_name ?? '').toLowerCase().includes(q) ||
        (ep.drain_policy ?? '').toLowerCase().includes(q),
    );
    return [...rows].sort((a, b) => {
      if (sortBy === 'success_rate') return b.success_rate - a.success_rate;
      if (sortBy === 'pending') return (b.pending_count + b.retrying_count) - (a.pending_count + a.retrying_count);
      if (sortBy === 'errors') return (b.failed_count + b.dead_count) - (a.failed_count + a.dead_count);
      if (sortBy === 'name') return endpointLabel(a).localeCompare(endpointLabel(b));
      return b.total_deliveries - a.total_deliveries;
    });
  }, [breakdown.endpoints, search, typeFilter, sortBy]);

  const topEventTypes: { type: string; count: number }[] = stats?.top_event_types || [];
  const maxTypeCount = Math.max(...topEventTypes.map((t) => t.count), 1);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
      <StatsCards stats={stats} rangeLabel={rangeLabel} />

      {/* Filter & Sort Toolbar */}
      <div className="card">
        <div
          className="card-body"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
            padding: '12px 16px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', flex: 1 }}>
            <div style={{ position: 'relative', minWidth: '220px', flex: '1 1 240px', maxWidth: '380px' }}>
              <SearchIcon
                size={13}
                style={{
                  position: 'absolute',
                  left: '10px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-muted)',
                  pointerEvents: 'none',
                }}
              />
              <input
                type="text"
                className="input"
                style={{ paddingLeft: '30px' }}
                placeholder="Filter by source name, provider, or endpoint URL..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            <div className="settings-tabs" role="tablist" aria-label="Filter analytics by type">
              {(['all', 'source', 'endpoint'] as TypeFilter[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  aria-selected={typeFilter === t}
                  className={`settings-tab ${typeFilter === t ? 'settings-tab-active' : ''}`}
                  onClick={() => setTypeFilter(t)}
                  style={{ padding: '5px 12px' }}
                >
                  {t === 'all'
                    ? `All (${breakdown.sources.length + breakdown.endpoints.length})`
                    : t === 'source'
                      ? `Sources (${breakdown.sources.length})`
                      : `Endpoints (${breakdown.endpoints.length})`}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <select
              className="input"
              style={{ width: 'auto', fontSize: '12px', padding: '5px 10px' }}
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortBy)}
              aria-label="Sort analytics cards"
            >
              <option value="volume">Sort: Volume</option>
              <option value="success_rate">Sort: Success Rate</option>
              <option value="pending">Sort: Pending Queue</option>
              <option value="errors">Sort: Failed / Dead</option>
              <option value="name">Sort: Name</option>
            </select>
            {search && (
              <button type="button" className="btn btn-ghost btn-xs" onClick={() => setSearch('')}>
                <XIcon size={12} /> Clear
              </button>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={loadBreakdown} disabled={loading}>
              <RefreshIcon size={12} /> Refresh
            </button>
          </div>
        </div>
      </div>

      {/* Sources Breakdown Grid */}
      {typeFilter !== 'endpoint' && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h2 style={{ fontSize: '13.5px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
              <PlugIcon size={14} style={{ color: 'var(--accent-icon)' }} />
              Sources
              <span className="badge badge-neutral mono" style={{ fontSize: '10.5px' }}>{filteredSources.length}</span>
            </h2>
            <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>Click any card for detailed breakdown</span>
          </div>

          {loading ? (
            <div className="card card-body" style={{ color: 'var(--text-muted)', fontSize: '13px' }}>Loading source stats...</div>
          ) : filteredSources.length === 0 ? (
            <div className="card empty-state">No sources match your filter.</div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))',
                gap: '12px',
              }}
            >
              {filteredSources.map((src) => (
                <button
                  key={src.id}
                  type="button"
                  onClick={() => openDetail('source', src.id, src.name)}
                  className="stat-card"
                  style={{
                    textAlign: 'left',
                    cursor: 'pointer',
                    gap: '10px',
                    opacity: src.active ? 1 : 0.65,
                    transition: 'border-color 0.15s ease, transform 0.12s ease',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', width: '100%' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: '14px', color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {src.name}
                      </div>
                      <div style={{ display: 'flex', gap: '5px', marginTop: '4px', flexWrap: 'wrap' }}>
                        <span className="badge badge-accent" style={{ fontSize: '10px', padding: '0 6px', textTransform: 'capitalize' }}>
                          {src.provider}
                        </span>
                        {!src.active && (
                          <span className="badge badge-neutral" style={{ fontSize: '10px', padding: '0 6px' }}>Disabled</span>
                        )}
                      </div>
                    </div>
                    <span className="mono" style={{ fontSize: '14px', fontWeight: 700, color: rateColor(src.success_rate) }}>
                      {src.success_rate}%
                    </span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', width: '100%' }}>
                    <span className="mono" style={{ fontSize: '20px', fontWeight: 700, color: 'var(--text-primary)' }}>
                      {src.total_events.toLocaleString()}
                      <span style={{ fontSize: '11.5px', fontWeight: 400, color: 'var(--text-muted)', marginLeft: '5px' }}>events</span>
                    </span>
                    <span style={{ fontSize: '11px', color: 'var(--success-text)' }}>+{src.events_24h} / {rangeLabel}</span>
                  </div>

                  <div style={{ width: '100%' }}>
                    <MiniSparkline points={src.sparkline_24h} color="var(--accent-color)" />
                  </div>

                  <div style={{ width: '100%' }}>
                    <StatusStackedBar
                      success={src.success_count}
                      pending={src.pending_count}
                      retrying={src.retrying_count}
                      failed={src.failed_count}
                      dead={src.dead_count}
                    />
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', fontSize: '11px', color: 'var(--text-muted)' }}>
                    <span>
                      {src.endpoint_count} ep
                      {src.invalid_signatures > 0 && (
                        <span style={{ color: 'var(--error-text)', marginLeft: '6px' }}>· {src.invalid_signatures} bad sig</span>
                      )}
                    </span>
                    <span>Last: {formatAge(src.last_event_at)}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Endpoints Breakdown Grid */}
      {typeFilter !== 'source' && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h2 style={{ fontSize: '13.5px', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
              <SendIcon size={14} style={{ color: 'var(--success-text)' }} />
              Endpoints
              <span className="badge badge-neutral mono" style={{ fontSize: '10.5px' }}>{filteredEndpoints.length}</span>
            </h2>
            <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>Click any card for HTTP status codes &amp; deliveries</span>
          </div>

          {loading ? (
            <div className="card card-body" style={{ color: 'var(--text-muted)', fontSize: '13px' }}>Loading endpoint stats...</div>
          ) : filteredEndpoints.length === 0 ? (
            <div className="card empty-state">No endpoints match your filter.</div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(310px, 1fr))',
                gap: '12px',
              }}
            >
              {filteredEndpoints.map((ep) => (
                <button
                  key={ep.id}
                  type="button"
                  onClick={() => openDetail('endpoint', ep.id, endpointLabel(ep))}
                  className="stat-card"
                  style={{
                    textAlign: 'left',
                    cursor: 'pointer',
                    gap: '10px',
                    opacity: ep.active ? 1 : 0.65,
                    transition: 'border-color 0.15s ease, transform 0.12s ease',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', width: '100%' }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        className={ep.name?.trim() ? undefined : 'mono'}
                        style={{ fontWeight: 600, fontSize: '12.5px', color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                        title={ep.name?.trim() ? `${ep.name} · ${ep.url}` : ep.url}
                      >
                        {endpointLabel(ep)}
                      </div>
                      {ep.name?.trim() && (
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={ep.url}>
                          {ep.url}
                        </div>
                      )}
                      <div style={{ display: 'flex', gap: '5px', marginTop: '4px', flexWrap: 'wrap' }}>
                        <span className="badge badge-neutral mono" style={{ fontSize: '10px', padding: '0 6px', textTransform: 'uppercase' }}>
                          {ep.drain_policy}
                        </span>
                        {ep.circuit_state !== 'closed' && (
                          <span className={`badge ${ep.circuit_state === 'open' ? 'badge-failed' : 'badge-pending'}`} style={{ fontSize: '10px', padding: '0 6px' }}>
                            {ep.circuit_state}
                          </span>
                        )}
                      </div>
                    </div>
                    <span className="mono" style={{ fontSize: '14px', fontWeight: 700, color: rateColor(ep.success_rate) }}>
                      {ep.success_rate}%
                    </span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', width: '100%' }}>
                    <span className="mono" style={{ fontSize: '20px', fontWeight: 700, color: 'var(--text-primary)' }}>
                      {ep.total_deliveries.toLocaleString()}
                      <span style={{ fontSize: '11.5px', fontWeight: 400, color: 'var(--text-muted)', marginLeft: '5px' }}>deliveries</span>
                    </span>
                    <span style={{ fontSize: '11px', color: 'var(--accent-icon)' }}>{ep.deliveries_24h} / {rangeLabel}</span>
                  </div>

                  <div style={{ width: '100%' }}>
                    <MiniSparkline points={ep.sparkline_24h} color="var(--success-color)" />
                  </div>

                  <div style={{ width: '100%' }}>
                    <StatusStackedBar
                      success={ep.success_count}
                      pending={ep.pending_count}
                      retrying={ep.retrying_count}
                      failed={ep.failed_count}
                      dead={ep.dead_count}
                    />
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', fontSize: '11px', color: 'var(--text-muted)' }}>
                    <span>
                      {ep.pending_count + ep.retrying_count > 0 ? `${ep.pending_count + ep.retrying_count} queued` : '0 queued'}
                      {ep.dead_count > 0 && (
                        <span style={{ color: 'var(--dead-text)', marginLeft: '6px' }}>· {ep.dead_count} dead</span>
                      )}
                    </span>
                    <span>Last: {formatAge(ep.last_delivery_at)}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Top Event Types Overview */}
      {topEventTypes.length > 0 && (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">Global Top Event Types</h3>
            <span className="badge badge-neutral mono">{topEventTypes.length}</span>
          </div>
          <div className="card-body">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: '12px' }}>
              {topEventTypes.map((et) => (
                <div key={et.type} style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', fontSize: '12px' }}>
                    <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{et.type}</span>
                    <strong className="mono">{et.count.toLocaleString()}</strong>
                  </div>
                  <div style={{ height: '5px', background: 'var(--surface-3)', borderRadius: '999px', overflow: 'hidden' }}>
                    <div
                      style={{
                        height: '100%',
                        width: `${(et.count / maxTypeCount) * 100}%`,
                        background: 'linear-gradient(90deg, var(--success-color), var(--success-text))',
                        borderRadius: '999px',
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Drill-Down Detail SideDrawer */}
      <SideDrawer
        open={Boolean(selected)}
        onClose={() => {
          setSelected(null);
          setDetail(null);
        }}
        title={selected?.kind === 'source' ? `Source: ${selected.label}` : 'Endpoint Analytics'}
        subtitle={selected?.kind === 'endpoint' ? selected.label : 'Detailed ingestion & delivery breakdown'}
        width="680px"
        resizable
        storageKey="hookrelay.analyticsDrawerWidth"
      >
        <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {detailLoading || !detail ? (
            <div style={{ color: 'var(--text-muted)', fontSize: '13px' }}>Loading detailed analytics...</div>
          ) : selected?.kind === 'source' ? (
            <>
              <div className="kpi-grid-4">
                <div className="stat-card">
                  <span className="stat-label">Events</span>
                  <span className="stat-value" style={{ fontSize: '18px' }}>{detail.summary.total_events.toLocaleString()}</span>
                  <span className="stat-meta">{detail.summary.events_24h} / {rangeLabel}</span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">Success Rate</span>
                  <span className="stat-value" style={{ fontSize: '18px', color: rateColor(detail.summary.success_rate) }}>
                    {detail.summary.success_rate}%
                  </span>
                  <span className="stat-meta">{detail.summary.total_deliveries} deliveries</span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">Queued</span>
                  <span className="stat-value" style={{ fontSize: '18px' }}>
                    {(detail.summary.pending_count + detail.summary.retrying_count).toLocaleString()}
                  </span>
                  <span className="stat-meta">{detail.summary.dead_count} dead</span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">Bad Sigs</span>
                  <span className="stat-value" style={{ fontSize: '18px', color: detail.summary.invalid_signatures > 0 ? 'var(--error-text)' : 'var(--text-primary)' }}>
                    {detail.summary.invalid_signatures}
                  </span>
                  <span className="stat-meta">{detail.source.provider}</span>
                </div>
              </div>

              <HourlyAreaChart points={detail.events_per_hour} label={`Incoming Events (${rangeLabel})`} />

              <div className="card card-body">
                <StatusStackedBar
                  success={detail.summary.success_count}
                  pending={detail.summary.pending_count}
                  retrying={detail.summary.retrying_count}
                  failed={detail.summary.failed_count}
                  dead={detail.summary.dead_count}
                  showLegend
                />
              </div>

              {detail.top_event_types?.length > 0 && (
                <div className="card">
                  <div className="card-header"><h4 className="card-title">Top Event Types</h4></div>
                  <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {detail.top_event_types.map((t: any) => {
                      const mx = Math.max(...detail.top_event_types.map((x: any) => x.count), 1);
                      return (
                        <div key={t.type} style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px' }}>
                            <span className="mono">{t.type}</span>
                            <strong className="mono">{t.count}</strong>
                          </div>
                          <div style={{ height: '4px', background: 'var(--surface-3)', borderRadius: '999px', overflow: 'hidden' }}>
                            <div style={{ height: '100%', width: `${(t.count / mx) * 100}%`, background: 'var(--accent-color)' }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {detail.endpoints?.length > 0 && (
                <div className="card">
                  <div className="card-header">
                    <h4 className="card-title">Linked Endpoints ({detail.endpoints.length})</h4>
                    <span className="badge badge-neutral">{rangeLabel}</span>
                  </div>
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr><th>URL</th><th>Total</th><th>Queued</th><th>Errors</th></tr>
                      </thead>
                      <tbody>
                        {detail.endpoints.map((ep: any) => (
                          <tr key={ep.id} className="clickable" onClick={() => openDetail('endpoint', ep.id, endpointLabel(ep))}>
                            <td style={{ fontSize: '12px' }}>
                              <div style={{ fontWeight: 500 }}>{endpointLabel(ep)}</div>
                              {ep.name?.trim() && (
                                <div className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)', wordBreak: 'break-all' }}>{ep.url}</div>
                              )}
                            </td>
                            <td className="mono">{ep.total_deliveries}</td>
                            <td className="mono">{ep.queued_count}</td>
                            <td className="mono" style={{ color: ep.error_count > 0 ? 'var(--error-text)' : 'var(--text-muted)' }}>{ep.error_count}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {detail.recent_events?.length > 0 && (
                <div className="card">
                  <div className="card-header"><h4 className="card-title">Recent Events</h4></div>
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead><tr><th>ID</th><th>Type</th><th style={{ textAlign: 'right' }}>Received</th></tr></thead>
                      <tbody>
                        {detail.recent_events.map((ev: any) => (
                          <tr
                            key={ev.id}
                            className={onSelectEvent ? 'clickable' : undefined}
                            onClick={() => onSelectEvent?.(ev.id)}
                          >
                            <td className="mono" style={{ fontSize: '11.5px' }}>{ev.id}</td>
                            <td className="mono" style={{ fontSize: '11.5px' }}>{ev.event_type || '—'}</td>
                            <td style={{ textAlign: 'right', fontSize: '11.5px', color: 'var(--text-muted)' }}>{formatAge(ev.received_at)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="kpi-grid-4">
                <div className="stat-card">
                  <span className="stat-label">Deliveries</span>
                  <span className="stat-value" style={{ fontSize: '18px' }}>{detail.summary.total_deliveries.toLocaleString()}</span>
                  <span className="stat-meta">{detail.summary.deliveries_24h} / {rangeLabel}</span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">Success Rate</span>
                  <span className="stat-value" style={{ fontSize: '18px', color: rateColor(detail.summary.success_rate) }}>
                    {detail.summary.success_rate}%
                  </span>
                  <span className="stat-meta">{detail.endpoint.circuit_state}</span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">Queued</span>
                  <span className="stat-value" style={{ fontSize: '18px' }}>
                    {(detail.summary.pending_count + detail.summary.retrying_count).toLocaleString()}
                  </span>
                  <span className="stat-meta">{detail.endpoint.drain_policy.toUpperCase()}</span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">Dead / Failed</span>
                  <span className="stat-value" style={{ fontSize: '18px', color: detail.summary.dead_count + detail.summary.failed_count > 0 ? 'var(--error-text)' : 'var(--text-primary)' }}>
                    {(detail.summary.dead_count + detail.summary.failed_count).toLocaleString()}
                  </span>
                  <span className="stat-meta">Cap: {detail.endpoint.max_in_flight ?? 'def'}</span>
                </div>
              </div>

              <HourlyAreaChart points={detail.deliveries_per_hour} label={`Deliveries (${rangeLabel})`} />

              <div className="card card-body">
                <StatusStackedBar
                  success={detail.summary.success_count}
                  pending={detail.summary.pending_count}
                  retrying={detail.summary.retrying_count}
                  failed={detail.summary.failed_count}
                  dead={detail.summary.dead_count}
                  showLegend
                />
              </div>

              {detail.status_codes?.length > 0 && (
                <div className="card">
                  <div className="card-header"><h4 className="card-title">HTTP Status Code Distribution</h4></div>
                  <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {detail.status_codes.map((sc: any) => {
                      const mx = Math.max(...detail.status_codes.map((x: any) => x.count), 1);
                      const isOk = /^2\d\d$/.test(sc.code);
                      return (
                        <div key={sc.code} style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px' }}>
                            <span className="mono">{sc.code === 'no_response' ? 'No response / timeout' : `HTTP ${sc.code}`}</span>
                            <strong className="mono">{sc.count}</strong>
                          </div>
                          <div style={{ height: '4px', background: 'var(--surface-3)', borderRadius: '999px', overflow: 'hidden' }}>
                            <div style={{ height: '100%', width: `${(sc.count / mx) * 100}%`, background: isOk ? 'var(--success-color)' : 'var(--error-text)' }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {detail.recent_deliveries?.length > 0 && (
                <div className="card">
                  <div className="card-header"><h4 className="card-title">Recent Deliveries</h4></div>
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead><tr><th>Status</th><th>Code</th><th>Tries</th><th>Error</th><th style={{ textAlign: 'right' }}>Time</th></tr></thead>
                      <tbody>
                        {detail.recent_deliveries.map((d: any) => (
                          <tr
                            key={d.id}
                            className={onSelectEvent ? 'clickable' : undefined}
                            onClick={() => onSelectEvent?.(d.event_id)}
                          >
                            <td><StatusBadge status={d.status} /></td>
                            <td className="mono" style={{ fontSize: '11.5px' }}>{d.last_status_code ?? '—'}</td>
                            <td className="mono" style={{ fontSize: '11.5px' }}>{d.attempts}</td>
                            <td style={{ fontSize: '11px', color: d.last_error ? 'var(--error-text-strong)' : 'var(--text-muted)', maxWidth: '180px', wordBreak: 'break-word' }}>
                              {d.last_error || '—'}
                            </td>
                            <td style={{ textAlign: 'right', fontSize: '11px', color: 'var(--text-muted)' }}>
                              {formatAge(d.completed_at || d.created_at)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </SideDrawer>
    </div>
  );
}
