import React from 'react';
import {
  ActivityIcon,
  AlertTriangleIcon,
  BarChartIcon,
  ClockIcon,
  PauseIcon,
  PlayIcon,
  PlugIcon,
  RefreshIcon,
  SendIcon,
  SettingsIcon,
} from './Icons.tsx';

interface LayoutProps {
  currentPage: string;
  onNavigate: (page: string) => void;
  sseConnected: boolean;
  updatesPaused: boolean;
  onTogglePause: () => void;
  onManualRefresh: () => void;
  systemStatus?: { status: string; ready: boolean; system?: { mode: string; reason?: string | null } } | null;
  pageTitle: string;
  pageSubtitle: string;
  children: React.ReactNode;
}

const NAV_ITEMS = [
  { id: 'events', label: 'Events', icon: ActivityIcon },
  { id: 'sources', label: 'Sources', icon: PlugIcon },
  { id: 'endpoints', label: 'Endpoints', icon: SendIcon },
  { id: 'playground', label: 'Playground', icon: PlayIcon },
  { id: 'cron', label: 'Cron Jobs', icon: ClockIcon },
  { id: 'diagnostics', label: 'Diagnostics', icon: AlertTriangleIcon },
  { id: 'stats', label: 'Analytics', icon: BarChartIcon },
  { id: 'retry', label: 'Settings', icon: SettingsIcon },
] as const;

export function Layout({
  currentPage,
  onNavigate,
  sseConnected,
  updatesPaused,
  onTogglePause,
  onManualRefresh,
  systemStatus,
  pageTitle,
  pageSubtitle,
  children,
}: LayoutProps) {
  const sysMode = systemStatus?.system?.mode;
  const isSystemDown = sysMode === 'draining' || sysMode === 'shutting_down' || systemStatus?.status === 'unhealthy';
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <div className="brand-mark">∿</div>
          <div>
            <div className="brand-title">hookdash</div>
            <div className="brand-subtitle">Webhook Gateway</div>
          </div>
        </div>

        <nav className="sidebar-nav" aria-label="Primary Navigation">
          <div className="nav-section-label">Workspace</div>
          {NAV_ITEMS.map((item) => {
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
                <span>{item.label}</span>
              </button>
            );
          })}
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
                      background: updatesPaused ? 'var(--warning-color)' : '#52525b',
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
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div>
            <h1 className="topbar-title">{pageTitle}</h1>
            <p className="topbar-subtitle">{pageSubtitle}</p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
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
              className={`badge ${
                updatesPaused ? 'badge-pending' : sseConnected ? 'badge-success' : 'badge-neutral'
              }`}
            >
              <span className="badge-dot" />
              {updatesPaused ? 'Paused' : sseConnected ? 'Feed Connected' : 'Offline'}
            </span>
          </div>
        </header>

        <main className="page-content">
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
          {children}
        </main>
      </div>
    </div>
  );
}
