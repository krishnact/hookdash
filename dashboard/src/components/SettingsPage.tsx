import { AboutSettings } from './AboutSettings.tsx';
import { AccountSettings, type AuthUserInfo } from './AccountSettings.tsx';
import { BackupSettings } from './BackupSettings.tsx';
import { OrganizationSettings } from './OrganizationSettings.tsx';
import { WorkspaceSettings } from './WorkspaceSettings.tsx';
import type { SettingsTab } from '../utils/router.ts';

interface SettingsPageProps {
  activeTab?: SettingsTab | null;
  onTabChange: (tab: SettingsTab) => void;
  currentUser?: AuthUserInfo | null;
  authEnabled?: boolean;
  activeWorkspaceSlug?: string;
  onWorkspacesChanged?: (nextSlug?: string) => void;
  onProfileChanged?: () => void;
}

export function SettingsPage({
  activeTab,
  onTabChange,
  currentUser,
  authEnabled,
  activeWorkspaceSlug = 'default',
  onWorkspacesChanged,
  onProfileChanged,
}: SettingsPageProps) {
  const tabs: { id: SettingsTab; label: string }[] = [
    ...(authEnabled ? [{ id: 'organization' as SettingsTab, label: 'Organization' }] : []),
    { id: 'workspaces', label: 'Workspaces' },
    { id: 'backup', label: 'Backup & Restore' },
    ...(authEnabled ? [{ id: 'account' as SettingsTab, label: 'Account' }] : []),
    { id: 'about', label: 'About' },
  ];

  const defaultTab: SettingsTab = authEnabled ? 'organization' : 'workspaces';
  const resolvedTab = activeTab && tabs.some((t) => t.id === activeTab) ? activeTab : defaultTab;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
      <div className="settings-tabs" role="tablist" aria-label="Settings sections">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={resolvedTab === tab.id}
            className={`settings-tab ${resolvedTab === tab.id ? 'settings-tab-active' : ''}`}
            onClick={() => onTabChange(tab.id)}
          >
            <span>{tab.label}</span>
          </button>
        ))}
      </div>

      {resolvedTab === 'organization' && authEnabled && (
        <OrganizationSettings user={currentUser ?? null} onChanged={onProfileChanged} />
      )}

      {resolvedTab === 'workspaces' && (
        <WorkspaceSettings
          activeWorkspaceSlug={activeWorkspaceSlug}
          isAdmin={!authEnabled || currentUser?.role === 'admin'}
          onWorkspacesChanged={(nextSlug) => onWorkspacesChanged?.(nextSlug)}
        />
      )}

      {resolvedTab === 'backup' && <BackupSettings key={activeWorkspaceSlug} />}

      {resolvedTab === 'account' && authEnabled && (
        <AccountSettings user={currentUser ?? null} onPasswordChanged={onProfileChanged} />
      )}

      {resolvedTab === 'about' && <AboutSettings />}
    </div>
  );
}
