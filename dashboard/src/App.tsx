import { useState, useEffect, useRef, useCallback } from 'react';
import { Layout } from './components/Layout.tsx';
import { StatsCards } from './components/StatsCards.tsx';
import { EventList } from './components/EventList.tsx';
import { EventDetail } from './components/EventDetail.tsx';
import { SourceList } from './components/SourceList.tsx';
import { AuthTokens } from './components/AuthTokens.tsx';
import { EndpointList } from './components/EndpointList.tsx';
import { Playground } from './components/Playground.tsx';
import { CronJobs } from './components/CronJobs.tsx';
import { Diagnostics } from './components/Diagnostics.tsx';
import { RetrySettings } from './components/RetrySettings.tsx';
import { api, connectSSE } from './api/client.ts';

const PAUSED_STORAGE_KEY = 'hookdash.updatesPaused';

const PAGE_META: Record<string, { title: string; subtitle: string }> = {
  events: {
    title: 'Events',
    subtitle: 'Monitor incoming webhooks and delivery status in real time',
  },
  'event-detail': {
    title: 'Event Detail',
    subtitle: 'Inspect payload, headers, signature verification, and delivery timeline',
  },
  sources: {
    title: 'Sources',
    subtitle: 'Create and configure webhook ingestion sources without YAML editing',
  },
  tokens: {
    title: 'Auth Tokens',
    subtitle: 'Create named bearer/API tokens and share them across multiple sources',
  },
  endpoints: {
    title: 'Endpoints',
    subtitle: 'Manage targets, event filters, rate limits, batching, and payload transforms',
  },
  playground: {
    title: 'Playground',
    subtitle: 'Send signed test webhooks through the live ingestion pipeline',
  },
  cron: {
    title: 'Cron Jobs',
    subtitle: 'Schedule HTTP calls, webhook triggers, and PostgreSQL scripts',
  },
  diagnostics: {
    title: 'Diagnostics',
    subtitle: 'Load balancer drain control, worker pods, disk spool, and queue blockers',
  },
  stats: {
    title: 'Analytics',
    subtitle: '24-hour ingestion volume, top sources, and event type breakdown',
  },
  retry: {
    title: 'Settings',
    subtitle: 'Retry backoff, worker concurrency, circuit breaker, and PostgreSQL 19 retention',
  },
};

export default function App() {
  const [currentPage, setCurrentPage] = useState('events');
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);

  const [sseConnected, setSseConnected] = useState(false);
  const [updatesPaused, setUpdatesPaused] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(PAUSED_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });

  const [sources, setSources] = useState<any[]>([]);
  const [stats, setStats] = useState<any>(null);
  const [systemStatus, setSystemStatus] = useState<any>(null);

  const [events, setEvents] = useState<any[]>([]);
  const [totalEvents, setTotalEvents] = useState(0);
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({
    search: '',
    source: '',
    status: '',
    event_type: '',
    from: '',
    to: '',
    payload_filter: '',
  });

  const pageRef = useRef(page);
  const filtersRef = useRef(filters);
  pageRef.current = page;
  filtersRef.current = filters;

  const loadSharedData = useCallback(async () => {
    try {
      const [statsRes, sourcesRes, sysRes] = await Promise.all([
        api.getStats(),
        api.getSources(),
        api.getSystemStatus().catch(() => null),
      ]);
      setStats(statsRes);
      setSources(sourcesRes);
      if (sysRes) setSystemStatus(sysRes);
    } catch (err) {
      console.error('Failed to load dashboard context data:', err);
    }
  }, []);

  const loadEvents = useCallback(
    async (overridePage?: number, overrideFilters?: typeof filters) => {
      try {
        const activePage = overridePage ?? pageRef.current;
        const activeFilters = overrideFilters ?? filtersRef.current;
        const res = await api.getEvents({
          page: activePage,
          per_page: 20,
          ...activeFilters,
        });
        setEvents(res.data);
        setTotalEvents(res.total);
      } catch (err) {
        console.error('Failed to fetch events:', err);
      }
    },
    [],
  );

  useEffect(() => {
    loadSharedData();
  }, [loadSharedData]);

  useEffect(() => {
    loadEvents(page, filters);
  }, [page, filters, loadEvents]);

  useEffect(() => {
    if (updatesPaused) {
      setSseConnected(false);
      return;
    }

    let pendingTimer: number | null = null;
    let pendingNewEvents = false;
    let pendingDeliveryUpdate = false;

    const flushPending = () => {
      pendingTimer = null;
      const hasNew = pendingNewEvents;
      const hasDelivery = pendingDeliveryUpdate;
      pendingNewEvents = false;
      pendingDeliveryUpdate = false;

      if (!hasNew && !hasDelivery) return;
      loadSharedData();
      if (hasDelivery || (hasNew && pageRef.current === 1)) {
        loadEvents();
      }
    };

    const disconnect = connectSSE((event, data) => {
      if (event === 'connected') {
        setSseConnected(true);
        return;
      }

      if (event === 'batch:update') {
        const hasNew = Boolean(data?.new_events);
        const hasDelivery = Boolean(data?.delivery_updates);
        if (hasNew || hasDelivery) {
          loadSharedData();
          if (hasDelivery || (hasNew && pageRef.current === 1)) {
            loadEvents();
          }
        }
        return;
      }

      if (event === 'event:new') {
        pendingNewEvents = true;
      } else if (event === 'delivery:update') {
        pendingDeliveryUpdate = true;
      }

      if (pendingTimer === null && (pendingNewEvents || pendingDeliveryUpdate)) {
        pendingTimer = window.setTimeout(flushPending, 5000);
      }
    });

    return () => {
      if (pendingTimer !== null) {
        window.clearTimeout(pendingTimer);
      }
      disconnect();
      setSseConnected(false);
    };
  }, [updatesPaused, loadSharedData, loadEvents]);

  const handleTogglePause = () => {
    setUpdatesPaused((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(PAUSED_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage errors
      }
      if (!next) {
        loadSharedData();
        loadEvents();
      }
      return next;
    });
  };

  const handleManualRefresh = () => {
    loadSharedData();
    loadEvents();
  };

  const handleSelectEvent = (id: string) => {
    setSelectedEventId(id);
    setCurrentPage('event-detail');
  };

  const handleBackToEvents = () => {
    setSelectedEventId(null);
    setCurrentPage('events');
  };

  const handleNavigate = (nextPage: string) => {
    setSelectedEventId(null);
    setCurrentPage(nextPage);
  };

  const activeKey = selectedEventId ? 'event-detail' : currentPage;
  const meta = PAGE_META[activeKey] ?? PAGE_META.events;

  const topSources: { name: string; count: number }[] = stats?.top_sources || [];
  const maxSourceCount = Math.max(...topSources.map((s) => s.count), 1);
  const topEventTypes: { type: string; count: number }[] = stats?.top_event_types || [];
  const maxTypeCount = Math.max(...topEventTypes.map((t) => t.count), 1);

  return (
    <Layout
      currentPage={selectedEventId ? 'events' : currentPage}
      onNavigate={handleNavigate}
      sseConnected={sseConnected}
      updatesPaused={updatesPaused}
      onTogglePause={handleTogglePause}
      onManualRefresh={handleManualRefresh}
      systemStatus={systemStatus}
      pageTitle={meta.title}
      pageSubtitle={meta.subtitle}
    >
      {selectedEventId && <EventDetail eventId={selectedEventId} onBack={handleBackToEvents} />}

      {!selectedEventId && currentPage === 'events' && (
        <>
          <StatsCards stats={stats} />
          <EventList
            events={events}
            total={totalEvents}
            page={page}
            perPage={20}
            sources={sources}
            onPageChange={setPage}
            onFilterChange={setFilters}
            onSelectEvent={handleSelectEvent}
            onEventsChanged={() => {
              loadSharedData();
              loadEvents();
            }}
          />
        </>
      )}

      {!selectedEventId && currentPage === 'sources' && <SourceList onSourcesChange={loadSharedData} />}

      {!selectedEventId && currentPage === 'tokens' && (
        <AuthTokens sources={sources} onChanged={loadSharedData} />
      )}

      {!selectedEventId && currentPage === 'endpoints' && (
        <EndpointList sources={sources} onNavigateToSources={() => handleNavigate('sources')} />
      )}

      {!selectedEventId && currentPage === 'playground' && (
        <Playground
          sources={sources}
          onInspectEvent={handleSelectEvent}
          onNavigateToSources={() => handleNavigate('sources')}
        />
      )}

      {!selectedEventId && currentPage === 'cron' && <CronJobs sources={sources} />}

      {!selectedEventId && currentPage === 'diagnostics' && (
        <Diagnostics onSystemStatusChange={setSystemStatus} />
      )}

      {!selectedEventId && currentPage === 'retry' && <RetrySettings />}

      {!selectedEventId && currentPage === 'stats' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
          <StatsCards stats={stats} expandedChart />

          <div className="split-layout-even">
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Top Sources</h3>
                <span className="badge badge-neutral mono">{topSources.length}</span>
              </div>
              <div className="card-body">
                {topSources.length === 0 ? (
                  <div className="empty-state" style={{ padding: '18px' }}>No source data available yet.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    {topSources.map((s) => (
                      <div key={s.name} style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '12.5px' }}>
                          <span className="badge badge-neutral">{s.name}</span>
                          <strong className="mono">{s.count.toLocaleString()}</strong>
                        </div>
                        <div style={{ height: '5px', background: 'var(--surface-3)', borderRadius: '999px', overflow: 'hidden' }}>
                          <div
                            style={{
                              height: '100%',
                              width: `${(s.count / maxSourceCount) * 100}%`,
                              background: 'linear-gradient(90deg, #3b82f6, #60a5fa)',
                              borderRadius: '999px',
                            }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Top Event Types</h3>
                <span className="badge badge-neutral mono">{topEventTypes.length}</span>
              </div>
              <div className="card-body">
                {topEventTypes.length === 0 ? (
                  <div className="empty-state" style={{ padding: '18px' }}>No event type data available yet.</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    {topEventTypes.map((et) => (
                      <div key={et.type} style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', fontSize: '12.5px' }}>
                          <span className="mono" style={{ fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {et.type}
                          </span>
                          <strong className="mono">{et.count.toLocaleString()}</strong>
                        </div>
                        <div style={{ height: '5px', background: 'var(--surface-3)', borderRadius: '999px', overflow: 'hidden' }}>
                          <div
                            style={{
                              height: '100%',
                              width: `${(et.count / maxTypeCount) * 100}%`,
                              background: 'linear-gradient(90deg, #10b981, #34d399)',
                              borderRadius: '999px',
                            }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}
