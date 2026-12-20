import { useState, useEffect, useRef, useCallback } from 'react';
import { Layout } from './components/Layout.tsx';
import { StatsCards } from './components/StatsCards.tsx';
import { EventList } from './components/EventList.tsx';
import { EventDetail } from './components/EventDetail.tsx';
import { SourceList } from './components/SourceList.tsx';
import { EndpointList } from './components/EndpointList.tsx';
import { RetrySettings } from './components/RetrySettings.tsx';
import { api, connectSSE } from './api/client.ts';

const PAUSED_STORAGE_KEY = 'hookdash.updatesPaused';

export default function App() {
  const [currentPage, setCurrentPage] = useState('events'); // events | sources | endpoints | retry | stats
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);

  // SSE Connection & Pause toggle (persisted to save bandwidth)
  const [sseConnected, setSseConnected] = useState(false);
  const [updatesPaused, setUpdatesPaused] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(PAUSED_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });

  // Shared Data States
  const [sources, setSources] = useState<any[]>([]);
  const [stats, setStats] = useState<any>(null);
  
  // Events pagination & filters
  const [events, setEvents] = useState<any[]>([]);
  const [totalEvents, setTotalEvents] = useState(0);
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({
    search: '',
    source: '',
    status: '',
    event_type: '',
  });

  const pageRef = useRef(page);
  const filtersRef = useRef(filters);
  pageRef.current = page;
  filtersRef.current = filters;

  // Load basic components context
  const loadSharedData = useCallback(async () => {
    try {
      const [statsRes, sourcesRes] = await Promise.all([
        api.getStats(),
        api.getSources(),
      ]);
      setStats(statsRes);
      setSources(sourcesRes);
    } catch (err) {
      console.error('Failed to load dashboard context data:', err);
    }
  }, []);

  // Load events list on page/filter change
  const loadEvents = useCallback(async (overridePage?: number, overrideFilters?: typeof filters) => {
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
  }, []);

  useEffect(() => {
    loadSharedData();
  }, [loadSharedData]);

  useEffect(() => {
    loadEvents(page, filters);
  }, [page, filters, loadEvents]);

  // Connect SSE for batched 5-second updates; disconnects completely when paused to save bandwidth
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

      // Legacy fallback: coalesce individual events into a 5s client window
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

  const handleNavigate = (page: string) => {
    setSelectedEventId(null);
    setCurrentPage(page);
  };

  return (
    <Layout
      currentPage={selectedEventId ? 'events' : currentPage}
      onNavigate={handleNavigate}
      sseConnected={sseConnected}
      updatesPaused={updatesPaused}
      onTogglePause={handleTogglePause}
      onManualRefresh={handleManualRefresh}
    >
      {/* 1. Event Detail View */}
      {selectedEventId && (
        <EventDetail eventId={selectedEventId} onBack={handleBackToEvents} />
      )}

      {/* 2. Primary Dashboard Landing */}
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
          />
        </>
      )}

      {/* 3. Source Configuration Panel */}
      {!selectedEventId && currentPage === 'sources' && (
        <SourceList onSourcesChange={loadSharedData} />
      )}

      {/* 4. Endpoint Configuration Panel */}
      {!selectedEventId && currentPage === 'endpoints' && (
        <EndpointList sources={sources} onNavigateToSources={() => handleNavigate('sources')} />
      )}

      {/* 5. Retry Policy Settings */}
      {!selectedEventId && currentPage === 'retry' && (
        <RetrySettings />
      )}

      {/* 6. Deep Metrics panel */}
      {!selectedEventId && currentPage === 'stats' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
          <StatsCards stats={stats} />
          
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '24px' }}>
            {/* Top Sources */}
            <div className="glass" style={{ padding: '24px', borderRadius: '12px' }}>
              <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '20px' }}>Top Sources</h3>
              {stats?.top_sources.length === 0 ? (
                <div style={{ color: 'var(--text-muted)' }}>No source data available.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                  {stats?.top_sources.map((s: any, i: number) => (
                    <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '14px' }}>
                      <span style={{ background: 'rgba(255,255,255,0.05)', padding: '2px 8px', borderRadius: '4px', border: '1px solid var(--border-color)' }}>
                        {s.name}
                      </span>
                      <strong style={{ fontFamily: 'var(--font-mono)' }}>{s.count}</strong>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Top Event Types */}
            <div className="glass" style={{ padding: '24px', borderRadius: '12px' }}>
              <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '20px' }}>Top Event Types</h3>
              {stats?.top_event_types.length === 0 ? (
                <div style={{ color: 'var(--text-muted)' }}>No event type data available.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  {stats?.top_event_types.map((et: any, i: number) => (
                    <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '14px' }}>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '75%' }}>
                        {et.type}
                      </span>
                      <strong style={{ fontFamily: 'var(--font-mono)' }}>{et.count}</strong>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}
