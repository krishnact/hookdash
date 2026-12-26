import React, { useEffect, useState } from 'react';
import {
  ActivityIcon,
  AlertTriangleIcon,
  BarChartIcon,
  ClockIcon,
  KeyIcon,
  PanelLeftIcon,
  PauseIcon,
  PlayIcon,
  PlugIcon,
  RefreshIcon,
  RouterIcon,
  SendIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SlidersIcon,
} from './Icons.tsx';
import { ThemeSelector } from './ThemeSelector.tsx';
import { TimeRangePicker } from './TimeRangePicker.tsx';
import type { TimeRangeState } from '../utils/timeRange.ts';

import type { AuthUserInfo } from './AccountSettings.tsx';
import type { WorkspaceSummary } from './WorkspaceSettings.tsx';

interface LayoutProps {
  currentPage: string;
  onNavigate: (page: string) => void;
  onOpenAccount?: () => void;
  onOpenWorkspaces?: () => void;
  onLogout?: () => void;
  currentUser?: AuthUserInfo | null;
  authEnabled?: boolean;
  workspaces?: WorkspaceSummary[];
  activeWorkspaceSlug?: string;
  onSwitchWorkspace?: (slug: string) => void;
  onSwitchOrganization?: (orgId: string) => void;
  onStopImpersonation?: () => void;
  sseConnected: boolean;
  updatesPaused: boolean;
  onTogglePause: () => void;
  onManualRefresh: () => void;
  systemStatus?: {
    status: string;
    ready: boolean;
    system?: { mode: string; reason?: string | null };
    checks?: {
      spool?: {
        pending_files?: number;
        rejected_files?: number;
        recycle_bin_files?: number;
        recycle_bin_non_empty?: boolean;
        counts_approximate?: boolean;
        warning?: boolean;
        warning_reasons?: string[];
      };
    };
  } | null;
  pageTitle: string;
  pageSubtitle: string;
  timeRange?: TimeRangeState;
  onTimeRangeChange?: (next: TimeRangeState) => void;
  children: React.ReactNode;
}

const NAV_GROUPS = [
  {
    label: 'Monitor',
    items: [
      { id: 'events', label: 'Events', icon: ActivityIcon },
      { id: 'stats', label: 'Analytics', icon: BarChartIcon },
    ],
  },
  {
    label: 'Routing & Automation',
    items: [
      { id: 'sources', label: 'Sources', icon: PlugIcon },
      { id: 'tokens', label: 'Auth Tokens', icon: KeyIcon },
      { id: 'routers', label: 'Routers', icon: RouterIcon },
      { id: 'endpoints', label: 'Endpoints', icon: SendIcon },
      { id: 'playground', label: 'Playground', icon: PlayIcon },
      { id: 'cron', label: 'Cron Jobs', icon: ClockIcon },
    ],
  },
  {
    label: 'Operations',
    items: [
      { id: 'diagnostics', label: 'Diagnostics', icon: AlertTriangleIcon },
      { id: 'settings', label: 'Settings', icon: SettingsIcon },
    ],
  },
] as const;

const ADMIN_NAV_ITEMS = [
  { id: 'platform', label: 'Platform Settings', icon: SlidersIcon, siteAdminOnly: false },
  { id: 'site-admin', label: 'Site Admin', icon: ShieldCheckIcon, siteAdminOnly: true },
] as const;

export function Layout({
  currentPage,
  onNavigate,
  onOpenAccount,
  onOpenWorkspaces,
  onLogout,
  currentUser,
  authEnabled,
  workspaces = [],
  activeWorkspaceSlug = 'default',
  onSwitchWorkspace,
  onSwitchOrganization,
  onStopImpersonation,
  sseConnected,
  updatesPaused,
  onTogglePause,
  onManualRefresh,
  systemStatus,
  pageTitle,
  pageSubtitle,
  timeRange,
  onTimeRangeChange,
  children,
}: LayoutProps) {
  const sysMode = systemStatus?.system?.mode;
  const isSystemDown = sysMode === 'draining' || sysMode === 'shutting_down' || systemStatus?.status === 'unhealthy';
  const feedLabel = updatesPaused ? 'Paused' : sseConnected ? 'Feed Connected' : 'Offline';
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem('hookrelay.sidebarCollapsed') === 'true';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem('hookrelay.sidebarCollapsed', String(sidebarCollapsed));
    } catch {
      // Ignore storage errors
    }
  }, [sidebarCollapsed]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100dvh' }}>
      {currentUser?.impersonation?.active && (
        <div
          role="alert"
          style={{
            background: 'var(--warning-color, #d97706)',
            color: '#fff',
            padding: '8px 16px',
            fontSize: '13px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            zIndex: 50,
          }}
        >
          <span>
            Impersonating <strong>{currentUser.impersonation.target_organization_name}</strong> (
            <code className="mono">{currentUser.impersonation.target_organization_domain_id}</code>) as{' '}
            <strong>{currentUser.impersonation.target_role}</strong>
            {' · '}expires {new Date(currentUser.impersonation.expires_at).toLocaleTimeString()}
          </span>
          {onStopImpersonation && (
            <button type="button" className="btn btn-secondary btn-xs" onClick={onStopImpersonation}>
              Exit Impersonation
            </button>
          )}
        </div>
      )}
      <div className={`app-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`} style={{ flex: 1 }}>
      <aside className="sidebar" aria-hidden={sidebarCollapsed} inert={sidebarCollapsed}>
        <div className="sidebar-brand">
          <img className="brand-mark" src="/logo.svg" alt="" />
          <div>
            <div className="brand-title">hookrelay</div>
            <div className="brand-subtitle">Webhook Gateway</div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-xs sidebar-collapse-btn"
            onClick={() => setSidebarCollapsed(true)}
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
          >
            <PanelLeftIcon size={15} />
          </button>
        </div>

        {currentUser?.memberships && currentUser.memberships.length > 1 && onSwitchOrganization && !currentUser.impersonation?.active && (
          <div style={{ padding: '0 12px 8px 12px' }}>
            <span
              style={{
                display: 'block',
                fontSize: '10px',
                textTransform: 'uppercase',
                letterSpacing: '0.06em',
                color: 'var(--text-muted)',
                fontWeight: 600,
                marginBottom: '4px',
              }}
            >
              Organization
            </span>
            <select
              aria-label="Active organization"
              className="input"
              value={currentUser.organization_id || ''}
              onChange={(e) => onSwitchOrganization(e.target.value)}
              style={{ width: '100%', padding: '6px 8px', fontSize: '12.5px', fontWeight: 500 }}
            >
              {currentUser.memberships.map((m) => (
                <option key={m.organization_id} value={m.organization_id}>
                  {m.organization_name} ({m.role})
                </option>
              ))}
            </select>
          </div>
        )}

        {workspaces.length > 0 && onSwitchWorkspace && (
          <div
            style={{
              padding: '0 12px 10px 12px',
              borderBottom: '1px solid var(--border-color)',
              marginBottom: '6px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: '4px',
              }}
            >
              <span
                style={{
                  fontSize: '10px',
                  textTransform: 'uppercase',
                  letterSpacing: '0.06em',
                  color: 'var(--text-muted)',
                  fontWeight: 600,
                }}
              >
                Workspace
              </span>
              {onOpenWorkspaces && (
                <button
                  type="button"
                  onClick={onOpenWorkspaces}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: 'var(--text-muted)',
                    fontSize: '10.5px',
                    cursor: 'pointer',
                    padding: 0,
                  }}
                >
                  Manage
                </button>
              )}
            </div>
            <select
              aria-label="Active workspace"
              className="input"
              value={activeWorkspaceSlug}
              onChange={(e) => onSwitchWorkspace(e.target.value)}
              style={{
                width: '100%',
                padding: '6px 8px',
                fontSize: '12.5px',
                fontWeight: 500,
              }}
            >
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.slug}>
                  {ws.name} ({ws.slug})
                </option>
              ))}
            </select>
          </div>
        )}

        <nav className="sidebar-nav" aria-label="Primary Navigation">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="nav-group">
              <div className="nav-section-label">{group.label}</div>
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = currentPage === item.id;
                const showAlertDot = item.id === 'diagnostics' && isSystemDown;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onNavigate(item.id)}
                    className={`nav-btn ${active ? 'nav-btn-active' : ''}`}
                    aria-current={active ? 'page' : undefined}
                  >
                    <Icon size={15} />
                    <span style={{ flex: 1, textAlign: 'left' }}>{item.label}</span>
                    {showAlertDot && (
                      <span
                        className="badge-dot"
                        style={{ background: 'var(--error-color)', flexShrink: 0 }}
                        title="Instance returning HTTP 503"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          ))}
          {(!authEnabled || currentUser?.is_site_admin_org) && (
            <div className="nav-group">
              <div className="nav-section-label">Administration</div>
              {ADMIN_NAV_ITEMS.filter((item) => !item.siteAdminOnly || currentUser?.is_site_admin_org).map((item) => {
                const Icon = item.icon;
                const active = currentPage === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onNavigate(item.id)}
                    className={`nav-btn ${active ? 'nav-btn-active' : ''}`}
                    aria-current={active ? 'page' : undefined}
                  >
                    <Icon size={15} />
                    <span style={{ flex: 1, textAlign: 'left' }}>{item.label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </nav>

        <div className="sidebar-status">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '7px',
              color: updatesPaused
                ? 'var(--warning-color)'
                : sseConnected
                  ? 'var(--text-primary)'
                  : 'var(--text-muted)',
              fontWeight: 500,
            }}
          >
            <span
              className={!updatesPaused && sseConnected ? 'live-indicator' : ''}
              style={
                updatesPaused || !sseConnected
                  ? {
                      width: '7px',
                      height: '7px',
                      borderRadius: '50%',
                      background: updatesPaused ? 'var(--warning-color)' : 'var(--inactive-dot)',
                      display: 'inline-block',
                      flexShrink: 0,
                    }
                  : undefined
              }
            />
            <span>
              {updatesPaused
                ? 'Updates Paused'
                : sseConnected
                  ? 'Live · 5s batch'
                  : 'Connecting...'}
            </span>
          </div>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              style={{ flex: 1 }}
              onClick={onTogglePause}
            >
              {updatesPaused ? <PlayIcon size={11} /> : <PauseIcon size={11} />}
              {updatesPaused ? 'Resume' : 'Pause'}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              style={{ flex: 1 }}
              onClick={onManualRefresh}
            >
              <RefreshIcon size={11} />
              Refresh
            </button>
          </div>
          {authEnabled && currentUser && (
            <div
              style={{
                borderTop: '1px solid var(--border-color)',
                paddingTop: '10px',
                marginTop: '4px',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                <button
                  type="button"
                  onClick={onOpenAccount}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--text-primary)',
                    padding: 0,
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: 500,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    textAlign: 'left',
                  }}
                  title="Open Account Settings"
                >
                  {currentUser.display_name || currentUser.username}
                </button>
                <span className={`badge ${currentUser.role === 'admin' ? 'badge-accent' : 'badge-neutral'}`} style={{ fontSize: '10px', padding: '0 6px' }}>
                  {currentUser.is_env_admin ? 'env admin' : currentUser.role}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                style={{ width: '100%', justifyContent: 'center' }}
                onClick={onLogout}
              >
                Sign out
              </button>
            </div>
          )}
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-heading">
            <button
              type="button"
              className="btn btn-ghost btn-xs sidebar-toggle-btn"
              onClick={() => setSidebarCollapsed((prev) => !prev)}
              aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              aria-expanded={!sidebarCollapsed}
              title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              <PanelLeftIcon size={15} />
            </button>
            <div>
              <h1 className="topbar-title">{pageTitle}</h1>
              <p className="topbar-subtitle">{pageSubtitle}</p>
            </div>
          </div>
          <div className="topbar-actions">
            {timeRange && onTimeRangeChange && (
              <TimeRangePicker value={timeRange} onChange={onTimeRangeChange} />
            )}
            <ThemeSelector />
            {isSystemDown && (
              <button
                type="button"
                onClick={() => onNavigate('diagnostics')}
                className="badge badge-failed"
                style={{ cursor: 'pointer' }}
                title={systemStatus?.system?.reason || 'Instance returning 503 to load balancers'}
              >
                <span className="badge-dot" />
                {sysMode === 'shutting_down'
                  ? 'Shutting Down (503)'
                  : sysMode === 'draining'
                    ? 'Draining (503)'
                    : 'Unhealthy (503)'}
              </button>
            )}
            <span
              className={`feed-status ${
                updatesPaused ? 'feed-status-paused' : sseConnected ? 'feed-status-connected' : 'feed-status-offline'
              }`}
              aria-label={feedLabel}
              tabIndex={0}
            >
              <span className="feed-status-dot" />
              <span className="feed-status-tooltip">{feedLabel}</span>
            </span>
          </div>
        </header>

        <main className="page-content">
          {currentUser?.must_change_password && (
            <div className="banner banner-warning">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangleIcon size={15} />
                <span>
                  <strong>Password change required:</strong> Please update your temporary password.
                </span>
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={onOpenAccount}
              >
                Change Password
              </button>
            </div>
          )}
          {sysMode === 'draining' && currentPage !== 'diagnostics' && (
            <div className="banner banner-error">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangleIcon size={15} />
                <span>
                  <strong>Instance is in draining mode (HTTP 503).</strong> Load balancers will stop routing new webhooks here.
                  {systemStatus?.system?.reason ? ` Reason: ${systemStatus.system.reason}` : ''}
                </span>
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => onNavigate('diagnostics')}
              >
                Manage
              </button>
            </div>
          )}
          {systemStatus?.checks?.spool?.warning && currentPage !== 'diagnostics' && (
            <div className="banner banner-warning">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangleIcon size={15} />
                <span>
                  <strong>Disk spool warning:</strong>{' '}
                  {Array.isArray(systemStatus.checks.spool.warning_reasons) &&
                  systemStatus.checks.spool.warning_reasons.length > 0
                    ? systemStatus.checks.spool.warning_reasons.join(' ')
                    : `Spool attention required (pending: ${Number(systemStatus.checks.spool.pending_files ?? 0).toLocaleString()}${systemStatus.checks.spool.counts_approximate ? '+' : ''}, rejected: ${Number(systemStatus.checks.spool.rejected_files ?? 0).toLocaleString()}${systemStatus.checks.spool.counts_approximate ? '+' : ''}, recycle bin: ${Number(systemStatus.checks.spool.recycle_bin_files ?? 0).toLocaleString()}${systemStatus.checks.spool.counts_approximate ? '+' : ''}).`}
                </span>
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => onNavigate('diagnostics')}
              >
                Inspect Spool
              </button>
            </div>
          )}
          {children}
        </main>
      </div>
      </div>
    </div>
  );
}
