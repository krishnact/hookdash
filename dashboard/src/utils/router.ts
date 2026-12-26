export type PageId =
  | 'events'
  | 'sources'
  | 'tokens'
  | 'routers'
  | 'endpoints'
  | 'playground'
  | 'cron'
  | 'diagnostics'
  | 'stats'
  | 'settings'
  | 'platform'
  | 'site-admin';

export type DiagnosticsTab = 'overview' | 'queue' | 'workers';
export type SettingsTab = 'organization' | 'workspaces' | 'backup' | 'account' | 'about';
export type PlatformTab = 'retry' | 'worker' | 'limits' | 'kafka' | 'retention' | 'transforms' | 'smtp' | 'sso';
export type SiteAdminTab = 'organizations' | 'pool' | 'users' | 'audit';

export const DIAGNOSTICS_TABS: readonly DiagnosticsTab[] = ['overview', 'queue', 'workers'];
export const SETTINGS_TABS: readonly SettingsTab[] = ['organization', 'workspaces', 'backup', 'account', 'about'];
export const PLATFORM_TABS: readonly PlatformTab[] = ['retry', 'worker', 'limits', 'kafka', 'retention', 'transforms', 'smtp', 'sso'];
export const SITE_ADMIN_TABS: readonly SiteAdminTab[] = ['organizations', 'pool', 'users', 'audit'];

export interface ParsedRoute {
  page: PageId;
  eventId: string | null;
  subTab: string | null;
}

export function parseLocation(pathname: string): ParsedRoute {
  const clean = pathname.replace(/\/+$/, '') || '/';
  const segments = clean.split('/').filter(Boolean);

  if (segments.length === 0 || segments[0] === 'events') {
    if (segments.length >= 2) {
      try {
        return { page: 'events', eventId: decodeURIComponent(segments[1]), subTab: null };
      } catch {
        return { page: 'events', eventId: segments[1], subTab: null };
      }
    }
    return { page: 'events', eventId: null, subTab: null };
  }

  switch (segments[0]) {
    case 'analytics':
    case 'stats':
      return { page: 'stats', eventId: null, subTab: null };
    case 'sources': {
      const sourceKey = segments[1];
      if (!sourceKey) return { page: 'sources', eventId: null, subTab: null };
      try {
        return { page: 'sources', eventId: null, subTab: decodeURIComponent(sourceKey) };
      } catch {
        return { page: 'sources', eventId: null, subTab: sourceKey };
      }
    }
    case 'tokens':
      return { page: 'tokens', eventId: null, subTab: null };
    case 'routers': {
      const routerKey = segments[1];
      if (!routerKey) return { page: 'routers', eventId: null, subTab: null };
      try {
        return { page: 'routers', eventId: null, subTab: decodeURIComponent(routerKey) };
      } catch {
        return { page: 'routers', eventId: null, subTab: routerKey };
      }
    }
    case 'endpoints': {
      const endpointKey = segments[1];
      if (!endpointKey) return { page: 'endpoints', eventId: null, subTab: null };
      try {
        return { page: 'endpoints', eventId: null, subTab: decodeURIComponent(endpointKey) };
      } catch {
        return { page: 'endpoints', eventId: null, subTab: endpointKey };
      }
    }
    case 'playground':
      return { page: 'playground', eventId: null, subTab: null };
    case 'cron':
      return { page: 'cron', eventId: null, subTab: null };
    case 'diagnostics': {
      const tab = segments[1] as DiagnosticsTab | undefined;
      return {
        page: 'diagnostics',
        eventId: null,
        subTab: tab && DIAGNOSTICS_TABS.includes(tab) ? tab : 'overview',
      };
    }
    case 'settings': {
      const tab = segments[1] as SettingsTab | undefined;
      return {
        page: 'settings',
        eventId: null,
        subTab: tab && SETTINGS_TABS.includes(tab) ? tab : null,
      };
    }
    case 'platform': {
      const tab = segments[1] as PlatformTab | undefined;
      return {
        page: 'platform',
        eventId: null,
        subTab: tab && PLATFORM_TABS.includes(tab) ? tab : 'retry',
      };
    }
    case 'site-admin': {
      const tab = segments[1] as SiteAdminTab | undefined;
      return {
        page: 'site-admin',
        eventId: null,
        subTab: tab && SITE_ADMIN_TABS.includes(tab) ? tab : 'organizations',
      };
    }
    default:
      return { page: 'events', eventId: null, subTab: null };
  }
}

export function buildPath(route: {
  page: PageId;
  eventId?: string | null;
  subTab?: string | null;
}): string {
  if (route.page === 'events') {
    return route.eventId ? `/events/${encodeURIComponent(route.eventId)}` : '/events';
  }
  if (route.page === 'stats') {
    return '/analytics';
  }
  if (route.page === 'diagnostics') {
    return route.subTab && route.subTab !== 'overview'
      ? `/diagnostics/${route.subTab}`
      : '/diagnostics';
  }
  if (route.page === 'settings') {
    return route.subTab ? `/settings/${route.subTab}` : '/settings';
  }
  if (route.page === 'platform') {
    return route.subTab && route.subTab !== 'retry'
      ? `/platform/${route.subTab}`
      : '/platform';
  }
  if (route.page === 'site-admin') {
    return route.subTab && route.subTab !== 'organizations'
      ? `/site-admin/${route.subTab}`
      : '/site-admin';
  }
  if (route.page === 'endpoints') {
    return route.subTab ? `/endpoints/${encodeURIComponent(route.subTab)}` : '/endpoints';
  }
  if (route.page === 'sources') {
    return route.subTab ? `/sources/${encodeURIComponent(route.subTab)}` : '/sources';
  }
  if (route.page === 'routers') {
    return route.subTab ? `/routers/${encodeURIComponent(route.subTab)}` : '/routers';
  }
  return `/${route.page}`;
}
