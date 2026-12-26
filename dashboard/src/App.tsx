import { useState, useEffect, useRef, useCallback } from 'react';
import { Layout } from './components/Layout.tsx';
import { StatsCards } from './components/StatsCards.tsx';
import {
  DEFAULT_EVENT_FILTER_STATE,
  EVENT_PAGE_SIZE_OPTIONS,
  EventList,
  type EventFilterState,
} from './components/EventList.tsx';
import { EventDetail } from './components/EventDetail.tsx';
import { SourceList } from './components/SourceList.tsx';
import { SourceForm } from './components/SourceForm.tsx';
import { AuthTokens } from './components/AuthTokens.tsx';
import { EndpointList } from './components/EndpointList.tsx';
import { EndpointForm } from './components/EndpointForm.tsx';
import { RouterList } from './components/RouterList.tsx';
import { RouterForm } from './components/RouterForm.tsx';
import { Playground } from './components/Playground.tsx';
import { CronJobs } from './components/CronJobs.tsx';
import { Diagnostics } from './components/Diagnostics.tsx';
import { SettingsPage } from './components/SettingsPage.tsx';
import { PlatformSettings } from './components/PlatformSettings.tsx';
import { SiteAdminConsole } from './components/SiteAdminConsole.tsx';
import { Analytics } from './components/Analytics.tsx';
import { LoginPage } from './components/LoginPage.tsx';
import { InviteAcceptPage } from './components/InviteAcceptPage.tsx';
import type { AuthUserInfo } from './components/AccountSettings.tsx';
import type { WorkspaceSummary } from './components/WorkspaceSettings.tsx';
import {
  api,
  connectSSE,
  getActiveWorkspace,
  setActiveWorkspace,
  setUnauthorizedHandler,
} from './api/client.ts';
import {
  buildPath,
  parseLocation,
  type DiagnosticsTab,
  type PageId,
  type PlatformTab,
  type SettingsTab,
  type SiteAdminTab,
} from './utils/router.ts';
import {
  loadTimeRange,
  persistTimeRange,
  resolveTimeRange,
  timeRangeLabel,
  timeRangeQuery,
  type TimeRangeState,
} from './utils/timeRange.ts';

const PAUSED_STORAGE_KEY = 'hookrelay.updatesPaused';
const EVENT_PAGE_SIZE_STORAGE_KEY = 'hookrelay.eventPageSize';
const DEFAULT_EVENT_PAGE_SIZE = 20;

function loadEventPageSize() {
  try {
    const savedPageSize = Number(window.localStorage.getItem(EVENT_PAGE_SIZE_STORAGE_KEY));
    return EVENT_PAGE_SIZE_OPTIONS.find((size) => size === savedPageSize) ?? DEFAULT_EVENT_PAGE_SIZE;
  } catch {
    return DEFAULT_EVENT_PAGE_SIZE;
  }
}

const PAGE_META: Record<string, { title: string; subtitle: string }> = {
  events: {
    title: 'Events',
    subtitle: 'Monitor incoming webhooks and delivery status in real time',
  },
  'event-detail': {
    title: 'Event Detail',
    subtitle: 'Inspect the timeline, input, transformation, and delivery attempts',
  },
  sources: {
    title: 'Sources',
    subtitle: 'Create and configure webhook ingestion sources without YAML editing',
  },
  'source-new': {
    title: 'New Source',
    subtitle: 'Create a webhook ingestion source',
  },
  'source-edit': {
    title: 'Edit Source',
    subtitle: 'Update the provider, signing, and ingestion settings',
  },
  tokens: {
    title: 'Auth Tokens',
    subtitle: 'Create named bearer/API tokens and share them across multiple sources',
  },
  routers: {
    title: 'Routers',
    subtitle: 'Map sources to endpoints and apply the first payload transform',
  },
  'router-new': {
    title: 'New Router',
    subtitle: 'Choose sources, endpoints, filters, and an optional transform',
  },
  'router-edit': {
    title: 'Edit Router',
    subtitle: 'Update membership, filters, and the router transform',
  },
  endpoints: {
    title: 'Endpoints',
    subtitle: 'Manage targets, event filters, rate limits, batching, and payload transforms',
  },
  'endpoint-new': {
    title: 'New Endpoint',
    subtitle: 'Route webhooks to an HTTP target',
  },
  'endpoint-edit': {
    title: 'Edit Endpoint',
    subtitle: 'Update the destination, HTTP client, and delivery behavior',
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
    subtitle: 'Ingestion volume, top sources, and event type breakdown for the selected time range',
  },
  settings: {
    title: 'Settings',
    subtitle: 'Active organization, workspaces, backups, account, and instance info',
  },
  platform: {
    title: 'Platform Settings',
    subtitle: 'Global retry backoff, worker concurrency, runtime limits, Kafka reply, retention, transform sandbox, SMTP, and SSO',
  },
  'site-admin': {
    title: 'Site Admin',
    subtitle: 'Manage organizations, common pool sources, global users, and cross-organization audit logs',
  },
};

export default function App() {
  const initialRoute = parseLocation(window.location.pathname);
  const [currentPage, setCurrentPage] = useState<PageId>(initialRoute.page);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(initialRoute.eventId);
  const [subTab, setSubTab] = useState<string | null>(initialRoute.subTab);

  const [authChecked, setAuthChecked] = useState(false);
  const [authEnabled, setAuthEnabled] = useState(false);
  const [currentUser, setCurrentUser] = useState<AuthUserInfo | null>(null);

  const [sseConnected, setSseConnected] = useState(false);
  const [updatesPaused, setUpdatesPaused] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(PAUSED_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });

  const [sources, setSources] = useState<any[]>([]);
  const [endpoints, setEndpoints] = useState<any[]>([]);
  const [stats, setStats] = useState<any>(null);
  const [systemStatus, setSystemStatus] = useState<any>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [activeWorkspaceSlug, setActiveWorkspaceSlugState] = useState<string>(() => getActiveWorkspace());

  const [events, setEvents] = useState<any[]>([]);
  const [totalEvents, setTotalEvents] = useState(0);
  const [page, setPage] = useState(1);
  const [eventPageSize, setEventPageSize] = useState<number>(loadEventPageSize);
  const [timeRange, setTimeRange] = useState<TimeRangeState>(() => loadTimeRange());
  const initialResolvedRange = resolveTimeRange(timeRange);
  const [eventFilterState, setEventFilterState] = useState<EventFilterState>({
    ...DEFAULT_EVENT_FILTER_STATE,
    datePreset: initialResolvedRange.preset,
    fromLocal: initialResolvedRange.fromLocal,
    toLocal: initialResolvedRange.toLocal,
    fromIso: initialResolvedRange.fromIso,
    toIso: initialResolvedRange.toIso,
  });
  const [filters, setFilters] = useState({
    search: '',
    source: '',
    endpoint_id: '',
    status: '',
    event_type: '',
    from: initialResolvedRange.fromIso,
    to: initialResolvedRange.toIso,
    payload_filter: '',
  });

  const pageRef = useRef(page);
  const eventPageSizeRef = useRef(eventPageSize);
  const filtersRef = useRef(filters);
  const timeRangeRef = useRef(timeRange);
  pageRef.current = page;
  eventPageSizeRef.current = eventPageSize;
  filtersRef.current = filters;
  timeRangeRef.current = timeRange;

  const loadWorkspaces = useCallback(async (preferredSlug?: string) => {
    try {
      const list = await api.getWorkspaces();
      const arr: WorkspaceSummary[] = Array.isArray(list) ? list : [];
      setWorkspaces(arr);
      if (arr.length === 0) return;
      const desired = preferredSlug || getActiveWorkspace();
      const exists = arr.find((w) => w.slug === desired);
      const nextSlug = exists ? exists.slug : arr[0].slug;
      if (nextSlug !== getActiveWorkspace()) {
        setActiveWorkspace(nextSlug);
      }
      setActiveWorkspaceSlugState(nextSlug);
    } catch (err) {
      console.error('Failed to load workspaces:', err);
    }
  }, []);

  const loadSharedData = useCallback(async () => {
    try {
      const rangeQuery = timeRangeQuery(timeRangeRef.current);
      if (rangeQuery.from && rangeQuery.to && Date.parse(rangeQuery.from) > Date.parse(rangeQuery.to)) {
        return;
      }
      const [statsRes, sourcesRes, endpointsRes, sysRes] = await Promise.all([
        api.getStats(rangeQuery),
        api.getSources(),
        api.getEndpoints().catch(() => []),
        api.getSystemStatus().catch(() => null),
      ]);
      setStats(statsRes);
      setSources(sourcesRes);
      setEndpoints(endpointsRes);
      if (sysRes) setSystemStatus(sysRes);
    } catch (err) {
      console.error('Failed to load dashboard context data:', err);
    }
  }, []);

  const loadEvents = useCallback(
    async (overridePage?: number, overrideFilters?: typeof filters, overridePageSize?: number) => {
      try {
        const activePage = overridePage ?? pageRef.current;
        const activePageSize = overridePageSize ?? eventPageSizeRef.current;
        const activeFilters = overrideFilters ?? filtersRef.current;
        const rangeQuery = timeRangeQuery(timeRangeRef.current);
        if (rangeQuery.from && rangeQuery.to && Date.parse(rangeQuery.from) > Date.parse(rangeQuery.to)) {
          return;
        }
        const res = await api.getEvents({
          page: activePage,
          per_page: activePageSize,
          ...activeFilters,
          from: rangeQuery.from ?? '',
          to: rangeQuery.to ?? '',
        });
        setEvents(res.data);
        setTotalEvents(res.total);
      } catch (err) {
        console.error('Failed to fetch events:', err);
      }
    },
    [],
  );

  const checkAuth = useCallback(async () => {
    try {
      const me = await api.getAuthMe();
      setAuthEnabled(Boolean(me?.auth_enabled));
      setCurrentUser(me?.authenticated ? (me.user ?? null) : null);
    } catch {
      setCurrentUser(null);
    } finally {
      setAuthChecked(true);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setCurrentUser(null);
      setAuthEnabled(true);
    });
    void checkAuth();
    return () => setUnauthorizedHandler(null);
  }, [checkAuth]);

  const isAuthenticated = authChecked && (!authEnabled || Boolean(currentUser));

  useEffect(() => {
    if (!isAuthenticated) return;
    void loadWorkspaces();
  }, [isAuthenticated, loadWorkspaces]);

  useEffect(() => {
    if (!isAuthenticated) return;
    loadSharedData();
  }, [isAuthenticated, activeWorkspaceSlug, loadSharedData, timeRange]);

  useEffect(() => {
    if (!isAuthenticated) return;
    loadEvents(page, filters, eventPageSize);
  }, [isAuthenticated, activeWorkspaceSlug, page, eventPageSize, filters, loadEvents, timeRange]);

  useEffect(() => {
    if (!isAuthenticated || updatesPaused) {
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
    }, activeWorkspaceSlug);

    return () => {
      if (pendingTimer !== null) {
        window.clearTimeout(pendingTimer);
      }
      disconnect();
      setSseConnected(false);
    };
  }, [isAuthenticated, updatesPaused, activeWorkspaceSlug, loadSharedData, loadEvents]);

  const resetEventFilters = useCallback(() => {
    const resolved = resolveTimeRange(timeRangeRef.current);
    setEventFilterState({
      ...DEFAULT_EVENT_FILTER_STATE,
      datePreset: resolved.preset,
      fromLocal: resolved.fromLocal,
      toLocal: resolved.toLocal,
      fromIso: resolved.fromIso,
      toIso: resolved.toIso,
    });
    setFilters({
      search: '',
      source: '',
      endpoint_id: '',
      status: '',
      event_type: '',
      from: resolved.fromIso,
      to: resolved.toIso,
      payload_filter: '',
    });
  }, []);

  const handleTimeRangeChange = useCallback((next: TimeRangeState) => {
    persistTimeRange(next);
    setTimeRange(next);
    setPage(1);
  }, []);

  const handleSwitchWorkspace = useCallback((slug: string) => {
    const normalized = (slug || 'default').trim().toLowerCase();
    setActiveWorkspace(normalized);
    setActiveWorkspaceSlugState(normalized);
    setSelectedEventId(null);
    resetEventFilters();
    setPage(1);
    setEvents([]);
    setTotalEvents(0);
  }, [resetEventFilters]);

  const handleWorkspacesChanged = useCallback(
    (nextSlug?: string) => {
      if (nextSlug) {
        handleSwitchWorkspace(nextSlug);
      }
      void loadWorkspaces(nextSlug);
    },
    [handleSwitchWorkspace, loadWorkspaces],
  );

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

  const navigate = useCallback(
    (next: { page: PageId; eventId?: string | null; subTab?: string | null }, replace = false) => {
      const normalizedEventId = next.page === 'events' ? (next.eventId ?? null) : null;
      const normalizedSubTab = next.subTab ?? null;
      setCurrentPage(next.page);
      setSelectedEventId(normalizedEventId);
      setSubTab(normalizedSubTab);

      const targetPath = buildPath({
        page: next.page,
        eventId: normalizedEventId,
        subTab: normalizedSubTab,
      });
      if (window.location.pathname !== targetPath) {
        if (replace) {
          window.history.replaceState(null, '', targetPath);
        } else {
          window.history.pushState(null, '', targetPath);
        }
      }
    },
    [],
  );

  // Sync URL on initial load (normalize aliases like `/` or `/stats`) and browser Back/Forward
  useEffect(() => {
    const syncFromLocation = () => {
      const parsed = parseLocation(window.location.pathname);
      setCurrentPage(parsed.page);
      setSelectedEventId(parsed.eventId);
      setSubTab(parsed.subTab);
    };

    const canonical = buildPath(parseLocation(window.location.pathname));
    if (window.location.pathname !== canonical && window.location.pathname !== '/') {
      window.history.replaceState(null, '', canonical);
    }

    window.addEventListener('popstate', syncFromLocation);
    return () => window.removeEventListener('popstate', syncFromLocation);
  }, []);

  const handleSelectEvent = (id: string) => {
    navigate({ page: 'events', eventId: id });
  };

  const handleBackToEvents = () => {
    navigate({ page: 'events', eventId: null });
  };

  const handleNavigate = (nextPage: string) => {
    navigate({ page: nextPage as PageId, eventId: null, subTab: null });
  };

  const handleDiagnosticsTabChange = (tab: DiagnosticsTab) => {
    navigate({ page: 'diagnostics', subTab: tab });
  };

  const handleSettingsTabChange = (tab: SettingsTab) => {
    navigate({ page: 'settings', subTab: tab });
  };

  const handlePlatformTabChange = (tab: PlatformTab) => {
    navigate({ page: 'platform', subTab: tab });
  };

  const handleSiteAdminTabChange = (tab: SiteAdminTab) => {
    navigate({ page: 'site-admin', subTab: tab });
  };

  const handleLoginSuccess = (user: AuthUserInfo) => {
    setCurrentUser(user);
    setAuthEnabled(true);
    resetEventFilters();
    setPage(1);
    if (user.must_change_password) {
      navigate({ page: 'settings', subTab: 'account' }, true);
    }
  };

  const handleLogout = async () => {
    try {
      await api.logout();
    } catch {
      // Clear local state regardless
    }
    setCurrentUser(null);
    setEvents([]);
    setTotalEvents(0);
    resetEventFilters();
    setPage(1);
  };

  const inviteMatch = /^\/invite\/([^/]+)\/?$/.exec(window.location.pathname);
  if (inviteMatch) {
    return (
      <InviteAcceptPage
        token={decodeURIComponent(inviteMatch[1])}
        onAccepted={() => {
          window.location.href = '/';
        }}
      />
    );
  }

  if (!authChecked) {
    return (
      <div style={{ minHeight: '100dvh', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)' }}>
        Loading hookrelay...
      </div>
    );
  }

  if (authEnabled && !currentUser) {
    return <LoginPage onSuccess={handleLoginSuccess} />;
  }

  const endpointFormKey = !selectedEventId && currentPage === 'endpoints' ? subTab : null;
  const sourceFormKey = !selectedEventId && currentPage === 'sources' ? subTab : null;
  const routerFormKey = !selectedEventId && currentPage === 'routers' ? subTab : null;
  const activeKey = selectedEventId
    ? 'event-detail'
    : endpointFormKey === 'new'
      ? 'endpoint-new'
      : endpointFormKey
        ? 'endpoint-edit'
        : sourceFormKey === 'new'
          ? 'source-new'
          : sourceFormKey
            ? 'source-edit'
            : routerFormKey === 'new'
              ? 'router-new'
              : routerFormKey
                ? 'router-edit'
                : currentPage;
  const meta = PAGE_META[activeKey] ?? PAGE_META.events;

  return (
    <Layout
      currentPage={selectedEventId ? 'events' : currentPage}
      onNavigate={handleNavigate}
      onOpenAccount={() => navigate({ page: 'settings', subTab: 'account' })}
      onOpenWorkspaces={() => navigate({ page: 'settings', subTab: 'workspaces' })}
      onSwitchOrganization={async (orgId) => {
        try {
          await api.switchOrganization(orgId);
          window.location.href = '/';
        } catch {
          // Ignore error; state remains unchanged
        }
      }}
      onStopImpersonation={async () => {
        try {
          await api.stopImpersonation();
          window.location.href = '/';
        } catch {
          // Ignore error
        }
      }}
      onLogout={handleLogout}
      currentUser={currentUser}
      authEnabled={authEnabled}
      workspaces={workspaces}
      activeWorkspaceSlug={activeWorkspaceSlug}
      onSwitchWorkspace={handleSwitchWorkspace}
      sseConnected={sseConnected}
      updatesPaused={updatesPaused}
      onTogglePause={handleTogglePause}
      onManualRefresh={handleManualRefresh}
      systemStatus={systemStatus}
      pageTitle={meta.title}
      pageSubtitle={meta.subtitle}
      timeRange={!selectedEventId && (currentPage === 'events' || currentPage === 'stats') ? timeRange : undefined}
      onTimeRangeChange={!selectedEventId && (currentPage === 'events' || currentPage === 'stats') ? handleTimeRangeChange : undefined}
    >
      {selectedEventId && <EventDetail key={`${activeWorkspaceSlug}:${selectedEventId}`} eventId={selectedEventId} onBack={handleBackToEvents} />}

      {!selectedEventId && currentPage === 'events' && (
        <>
          <StatsCards stats={stats} rangeLabel={timeRangeLabel(timeRange)} />
          <EventList
            key={activeWorkspaceSlug}
            events={events}
            total={totalEvents}
            page={page}
            perPage={eventPageSize}
            sources={sources}
            endpoints={endpoints}
            initialFilterState={eventFilterState}
            timeRange={timeRange}
            onTimeRangeChange={handleTimeRangeChange}
            onFilterStateChange={setEventFilterState}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setEventPageSize(size);
              try {
                window.localStorage.setItem(EVENT_PAGE_SIZE_STORAGE_KEY, String(size));
              } catch {
                // Ignore storage errors
              }
              setPage(1);
            }}
            onFilterChange={setFilters}
            onSelectEvent={handleSelectEvent}
            onEventsChanged={() => {
              loadSharedData();
              loadEvents();
            }}
          />
        </>
      )}

      {!selectedEventId && currentPage === 'sources' && !sourceFormKey && (
        <SourceList
          key={activeWorkspaceSlug}
          onSourcesChange={loadSharedData}
          onCreate={() => navigate({ page: 'sources', subTab: 'new' })}
          onEdit={(id) => navigate({ page: 'sources', subTab: id })}
          isAdmin={!authEnabled || currentUser?.role === 'admin'}
        />
      )}

      {!selectedEventId && currentPage === 'sources' && sourceFormKey && (
        <SourceForm
          key={`${activeWorkspaceSlug}:${sourceFormKey}`}
          sourceId={sourceFormKey === 'new' ? null : sourceFormKey}
          onBack={() => navigate({ page: 'sources', subTab: null })}
          onSaved={loadSharedData}
        />
      )}

      {!selectedEventId && currentPage === 'tokens' && (
        <AuthTokens key={activeWorkspaceSlug} sources={sources} onChanged={loadSharedData} />
      )}

      {!selectedEventId && currentPage === 'routers' && !routerFormKey && (
        <RouterList
          key={activeWorkspaceSlug}
          onCreate={() => navigate({ page: 'routers', subTab: 'new' })}
          onEdit={(id) => navigate({ page: 'routers', subTab: id })}
          onImported={loadSharedData}
          isAdmin={!authEnabled || currentUser?.role === 'admin'}
        />
      )}

      {!selectedEventId && currentPage === 'routers' && routerFormKey && (
        <RouterForm
          key={`${activeWorkspaceSlug}:${routerFormKey}`}
          routerId={routerFormKey === 'new' ? null : routerFormKey}
          onBack={() => navigate({ page: 'routers', subTab: null })}
        />
      )}

      {!selectedEventId && currentPage === 'endpoints' && !endpointFormKey && (
        <EndpointList
          key={activeWorkspaceSlug}
          onCreate={() => navigate({ page: 'endpoints', subTab: 'new' })}
          onEdit={(id) => navigate({ page: 'endpoints', subTab: id })}
          isAdmin={!authEnabled || currentUser?.role === 'admin'}
        />
      )}

      {!selectedEventId && currentPage === 'endpoints' && endpointFormKey && (
        <EndpointForm
          key={`${activeWorkspaceSlug}:${endpointFormKey}`}
          endpointId={endpointFormKey === 'new' ? null : endpointFormKey}
          onBack={() => navigate({ page: 'endpoints', subTab: null })}
        />
      )}

      {!selectedEventId && currentPage === 'playground' && (
        <Playground
          key={activeWorkspaceSlug}
          sources={sources}
          onInspectEvent={handleSelectEvent}
          onNavigateToSources={() => handleNavigate('sources')}
        />
      )}

      {!selectedEventId && currentPage === 'cron' && <CronJobs key={activeWorkspaceSlug} sources={sources} />}

      {!selectedEventId && currentPage === 'diagnostics' && (
        <Diagnostics
          key={activeWorkspaceSlug}
          onSystemStatusChange={setSystemStatus}
          activeTab={(subTab as DiagnosticsTab) || 'overview'}
          onTabChange={handleDiagnosticsTabChange}
          updatesPaused={updatesPaused}
        />
      )}

      {!selectedEventId && currentPage === 'settings' && (
        <SettingsPage
          activeTab={(subTab as SettingsTab) || null}
          onTabChange={handleSettingsTabChange}
          currentUser={currentUser}
          authEnabled={authEnabled}
          activeWorkspaceSlug={activeWorkspaceSlug}
          onWorkspacesChanged={handleWorkspacesChanged}
          onProfileChanged={checkAuth}
        />
      )}

      {!selectedEventId && currentPage === 'platform' && (
        <PlatformSettings
          activeTab={(subTab as PlatformTab) || 'retry'}
          onTabChange={handlePlatformTabChange}
          currentUser={currentUser}
          authEnabled={authEnabled}
        />
      )}

      {!selectedEventId && currentPage === 'site-admin' && (
        currentUser?.is_site_admin_org ? (
          <SiteAdminConsole
            user={currentUser}
            activeTab={(subTab as SiteAdminTab) || 'organizations'}
            onTabChange={handleSiteAdminTabChange}
            onImpersonationChanged={checkAuth}
          />
        ) : (
          <div className="banner banner-error">
            <span>Site Admin is restricted to the Site Admin organization.</span>
          </div>
        )
      )}

      {!selectedEventId && currentPage === 'stats' && (
        <Analytics
          key={activeWorkspaceSlug}
          stats={stats}
          timeRange={timeRange}
          onSelectEvent={handleSelectEvent}
        />
      )}
    </Layout>
  );
}
