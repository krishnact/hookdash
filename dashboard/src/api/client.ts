const WORKSPACE_STORAGE_KEY = 'hookrelay.activeWorkspace';
let activeWorkspaceSlug = (() => {
  try {
    return window.localStorage.getItem(WORKSPACE_STORAGE_KEY) || 'default';
  } catch {
    return 'default';
  }
})();

export function getActiveWorkspace(): string {
  return activeWorkspaceSlug;
}

export function setActiveWorkspace(slug: string): void {
  const normalized = (slug || 'default').trim().toLowerCase();
  activeWorkspaceSlug = normalized;
  try {
    window.localStorage.setItem(WORKSPACE_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage errors
  }
}

export function connectSSE(
  onMessage: (event: string, data: any) => void,
  workspaceSlug?: string,
): () => void {
  const ws = encodeURIComponent(workspaceSlug || activeWorkspaceSlug || 'default');
  const url = (import.meta as any).env.DEV
    ? `http://localhost:9090/api/stream?workspace=${ws}`
    : `/api/stream?workspace=${ws}`;
  const eventSource = new EventSource(url, { withCredentials: true });

  eventSource.addEventListener('connected', (e: MessageEvent) => {
    onMessage('connected', JSON.parse(e.data));
  });

  eventSource.addEventListener('batch:update', (e: MessageEvent) => {
    onMessage('batch:update', JSON.parse(e.data));
  });

  eventSource.addEventListener('event:new', (e: MessageEvent) => {
    onMessage('event:new', JSON.parse(e.data));
  });

  eventSource.addEventListener('delivery:update', (e: MessageEvent) => {
    onMessage('delivery:update', JSON.parse(e.data));
  });

  eventSource.onerror = (err) => {
    console.error('SSE Error:', err);
  };

  return () => {
    eventSource.close();
  };
}

let unauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

async function request(path: string, options: RequestInit = {}) {
  const prefix = (import.meta as any).env.DEV ? 'http://localhost:9090' : '';
  const isWriteMethod = options.method === 'POST' || options.method === 'PUT';
  const body = isWriteMethod && !options.body ? '{}' : options.body;

  const headers: Record<string, string> = {
    'X-HookRelay-Workspace': activeWorkspaceSlug,
  };
  if (body !== undefined && body !== null) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(`${prefix}${path}`, {
    ...options,
    body,
    credentials: 'same-origin',
    headers: {
      ...headers,
      ...options.headers,
    },
  });

  if (response.status === 401 && !path.startsWith('/api/auth/')) {
    unauthorizedHandler?.();
  }

  if (!response.ok) {
    const err = await response.json().catch(() => ({ error: 'Unknown API error' }));
    throw new Error(err.error || `HTTP ${response.status}`);
  }

  return response.json();
}

export const api = {
  // Events
  getEvents: (params: Record<string, any> = {}) => {
    const searchParams = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        searchParams.append(k, v.toString());
      }
    }
    return request(`/api/events?${searchParams.toString()}`);
  },
  
  getEvent: (id: string) => request(`/api/events/${encodeURIComponent(id)}`),
  replayEvent: (id: string) => request(`/api/events/${encodeURIComponent(id)}/replay`, { method: 'POST' }),
  deleteEvent: (id: string) => request(`/api/events/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  bulkCancelEvents: (data: {
    ids?: string[];
    all_matching?: boolean;
    filters?: Record<string, any>;
    mode?: 'mark_dead' | 'delete_deliveries' | 'delete_events';
  }) => request('/api/events/bulk/cancel', { method: 'POST', body: JSON.stringify(data) }),
  bulkRetryEvents: (data: {
    ids?: string[];
    all_matching?: boolean;
    filters?: Record<string, any>;
  }) => request('/api/events/bulk/retry', { method: 'POST', body: JSON.stringify(data) }),
  reprocessTransformFailedEvents: (data: {
    ids?: string[];
    all_matching?: boolean;
    filters?: Record<string, any>;
  } = {}) => request('/api/events/bulk/reprocess-transform-failed', { method: 'POST', body: JSON.stringify(data) }),
  reprocessEventTransformFailed: (id: string) =>
    request(`/api/events/${encodeURIComponent(id)}/reprocess-transform-failed`, { method: 'POST' }),

  // Sources
  getSources: () => request('/api/sources'),
  createSource: (data: {
    name: string;
    notes?: string | null;
    provider: string;
    signing_secret?: string | null;
    rate_limit_count?: number | null;
    rate_limit_window_sec?: number | null;
    allow_get?: boolean;
    active?: boolean;
  }) => request('/api/sources', { method: 'POST', body: JSON.stringify(data) }),
  updateSource: (
    id: string,
    data: {
      name?: string;
      notes?: string | null;
      provider?: string;
      signing_secret?: string | null;
      rate_limit_count?: number | null;
      rate_limit_window_sec?: number | null;
      allow_get?: boolean;
      active?: boolean;
    },
  ) => request(`/api/sources/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteSource: (id: string) => request(`/api/sources/${id}`, { method: 'DELETE' }),
  lockSource: (id: string) => request(`/api/sources/${id}/lock`, { method: 'POST' }),
  unlockSource: (id: string, data: { duration_hours?: number; permanent?: boolean } = { duration_hours: 4 }) =>
    request(`/api/sources/${id}/unlock`, { method: 'POST', body: JSON.stringify(data) }),
  exportSources: (includeSecrets = false) =>
    request(`/api/sources/export${includeSecrets ? '?include_secrets=true' : ''}`),
  importSources: (data: unknown) =>
    request('/api/sources/import', { method: 'POST', body: JSON.stringify(data) }),

  // Source Auth Tokens (many-to-many with sources)
  getAuthTokens: () => request('/api/auth-tokens'),
  createAuthToken: (data: {
    name: string;
    token?: string;
    source_ids?: string[];
    expires_at?: string | null;
    active?: boolean;
  }) => request('/api/auth-tokens', { method: 'POST', body: JSON.stringify(data) }),
  updateAuthToken: (
    id: string,
    data: {
      name?: string;
      source_ids?: string[];
      expires_at?: string | null;
      active?: boolean;
    },
  ) => request(`/api/auth-tokens/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  rotateAuthToken: (id: string) => request(`/api/auth-tokens/${id}/rotate`, { method: 'POST' }),
  deleteAuthToken: (id: string) => request(`/api/auth-tokens/${id}`, { method: 'DELETE' }),

  // Routers
  getRouters: () => request('/api/routers'),
  getRouter: (id: string) => request(`/api/routers/${id}`),
  createRouter: (data: {
    name: string;
    notes?: string | null;
    event_filter?: string[] | null;
    transform_script?: string | null;
    transform_failure_policy?: 'passthrough' | 'park';
    source_ids?: string[];
    endpoint_ids?: string[];
    active?: boolean;
  }) => request('/api/routers', { method: 'POST', body: JSON.stringify(data) }),
  updateRouter: (
    id: string,
    data: {
      name?: string;
      notes?: string | null;
      event_filter?: string[] | null;
      transform_script?: string | null;
      transform_failure_policy?: 'passthrough' | 'park';
      source_ids?: string[];
      endpoint_ids?: string[];
      active?: boolean;
    },
  ) => request(`/api/routers/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteRouter: (id: string) => request(`/api/routers/${id}`, { method: 'DELETE' }),
  lockRouter: (id: string) => request(`/api/routers/${id}/lock`, { method: 'POST' }),
  unlockRouter: (id: string, data: { duration_hours?: number; permanent?: boolean } = { duration_hours: 4 }) =>
    request(`/api/routers/${id}/unlock`, { method: 'POST', body: JSON.stringify(data) }),
  exportRouters: () => request('/api/routers/export'),
  exportRouter: (id: string) => request(`/api/routers/${id}/export`),
  importRouters: (data: unknown) =>
    request('/api/routers/import', { method: 'POST', body: JSON.stringify(data) }),
  reprocessRouterTransformFailed: (id: string) =>
    request(`/api/routers/${id}/reprocess-transform-failed`, { method: 'POST' }),

  // Endpoints
  getEndpoints: () => request('/api/endpoints'),
  createEndpoint: (data: any) => request('/api/endpoints', { method: 'POST', body: JSON.stringify(data) }),
  updateEndpoint: (id: string, data: any) => request(`/api/endpoints/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteEndpoint: (id: string) => request(`/api/endpoints/${id}`, { method: 'DELETE' }),
  lockEndpoint: (id: string) => request(`/api/endpoints/${id}/lock`, { method: 'POST' }),
  unlockEndpoint: (id: string, data: { duration_hours?: number; permanent?: boolean } = { duration_hours: 4 }) =>
    request(`/api/endpoints/${id}/unlock`, { method: 'POST', body: JSON.stringify(data) }),
  exportEndpoints: () => request('/api/endpoints/export'),
  importEndpoints: (data: unknown) =>
    request('/api/endpoints/import', { method: 'POST', body: JSON.stringify(data) }),
  testEndpoint: (id: string) => request(`/api/endpoints/${id}/test`, { method: 'POST' }),
  reprocessEndpointTransformFailed: (id: string) =>
    request(`/api/endpoints/${id}/reprocess-transform-failed`, { method: 'POST' }),
  previewTransform: (data: {
    script: string;
    payload: unknown;
    headers?: Record<string, string>;
    query?: string;
    event_type?: string | null;
    source_name?: string;
    source?: { id?: string | null; name?: string; provider?: string };
    endpoint?: { id?: string; url?: string; drain_policy?: string; batch_size?: number | null; batch_window_ms?: number | null };
    router?: { id?: string | null; name?: string; endpoints?: Array<{ id: string; name: string | null; url: string }> };
    workspace?: { id?: string; slug?: string };
    event_id?: string;
    received_at?: string | null;
    signature_valid?: boolean | number | null;
  }) => request('/api/endpoints/transform/preview', { method: 'POST', body: JSON.stringify(data) }),

  // Retry & Delivery Settings
  getRetrySettings: () => request('/api/settings/retry'),
  updateRetrySettings: (data: Record<string, number>) =>
    request('/api/settings/retry', { method: 'PUT', body: JSON.stringify(data) }),
  resetRetrySettings: () => request('/api/settings/retry', { method: 'DELETE' }),

  // Data Retention Settings
  getRetentionSettings: () => request('/api/settings/retention'),
  updateRetentionSettings: (data: Record<string, number | boolean>) =>
    request('/api/settings/retention', { method: 'PUT', body: JSON.stringify(data) }),
  resetRetentionSettings: () => request('/api/settings/retention', { method: 'DELETE' }),
  runRetentionCleanup: (vacuum = false) =>
    request('/api/settings/retention/run', { method: 'POST', body: JSON.stringify({ vacuum }) }),

  // Live Runtime Limits
  getRuntimeLimits: () => request('/api/settings/limits'),
  saveRuntimeLimits: (data: Record<string, any>) =>
    request('/api/settings/limits', { method: 'PUT', body: JSON.stringify(data) }),
  resetRuntimeLimits: () => request('/api/settings/limits', { method: 'DELETE' }),

  getKafkaReplySettings: () => request('/api/settings/kafka-reply'),
  saveKafkaReplySettings: (data: Record<string, any>) =>
    request('/api/settings/kafka-reply', { method: 'PUT', body: JSON.stringify(data) }),
  resetKafkaReplySettings: () => request('/api/settings/kafka-reply', { method: 'DELETE' }),
  testKafkaReplySettings: (data: Record<string, any>) =>
    request('/api/settings/kafka-reply/test', { method: 'POST', body: JSON.stringify(data) }),

  // Saved Event Log Filters (PostgreSQL-backed)
  getSavedEventFilters: () => request('/api/settings/saved-filters'),
  saveEventFilter: (data: { id?: string; name: string; state: Record<string, any> }) =>
    request('/api/settings/saved-filters', { method: 'POST', body: JSON.stringify(data) }),
  deleteEventFilter: (id: string) =>
    request(`/api/settings/saved-filters/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Webhook Playground
  sendPlaygroundEvent: (data: {
    source: string;
    payload: unknown;
    event_type?: string;
    headers?: Record<string, string>;
    auto_sign?: boolean;
  }) => request('/api/playground/send', { method: 'POST', body: JSON.stringify(data) }),

  // Cron Jobs
  getCronJobs: () => request('/api/cron-jobs'),
  createCronJob: (data: Record<string, any>) =>
    request('/api/cron-jobs', { method: 'POST', body: JSON.stringify(data) }),
  updateCronJob: (id: string, data: Record<string, any>) =>
    request(`/api/cron-jobs/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteCronJob: (id: string) => request(`/api/cron-jobs/${id}`, { method: 'DELETE' }),
  runCronJob: (id: string) => request(`/api/cron-jobs/${id}/run`, { method: 'POST' }),
  getCronRuns: (id: string) => request(`/api/cron-jobs/${id}/runs`),
  validateCron: (schedule: string) =>
    request('/api/cron-jobs/validate', { method: 'POST', body: JSON.stringify({ schedule }) }),

  // Diagnostics
  getDiagnostics: () => request('/api/diagnostics'),
  wakeWorker: () => request('/api/diagnostics/wake', { method: 'POST' }),
  resetEndpointCircuit: (id: string) =>
    request(`/api/diagnostics/endpoints/${id}/reset-circuit`, { method: 'POST' }),
  releaseDeferred: (includeRetrying = false) =>
    request('/api/diagnostics/release-deferred', {
      method: 'POST',
      body: JSON.stringify({ include_retrying: includeRetrying }),
    }),

  // Backup & Restore (all configuration + optional pending events only)
  exportBackup: (options: { includePendingEvents?: boolean; includeSecrets?: boolean } = {}) => {
    const params = new URLSearchParams();
    if (options.includePendingEvents) params.set('include_pending_events', 'true');
    if (options.includeSecrets) params.set('include_secrets', 'true');
    const qs = params.toString();
    return request(`/api/backup/export${qs ? `?${qs}` : ''}`);
  },
  importBackup: (backup: unknown, importPendingEvents = false) =>
    request('/api/backup/import', {
      method: 'POST',
      body: JSON.stringify({ backup, import_pending_events: importPendingEvents }),
    }),

  // System Traffic Control & Health
  getSystemStatus: () => request('/api/system/status'),
  drainSystem: (reason?: string) =>
    request('/api/system/drain', {
      method: 'POST',
      body: JSON.stringify(reason ? { reason } : {}),
    }),
  resumeSystem: () => request('/api/system/resume', { method: 'POST' }),
  clearRejectedSpool: () => request('/api/system/spool/clear-rejected', { method: 'POST' }),
  emptyRecycleBin: () =>
    request('/api/system/spool/empty-recycle-bin', {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    }),

  // Stats & Health
  getStats: (params: { from?: string; to?: string } = {}) => {
    const sp = new URLSearchParams();
    if (params.from) sp.set('from', params.from);
    if (params.to) sp.set('to', params.to);
    const qs = sp.toString();
    return request(`/api/stats${qs ? `?${qs}` : ''}`);
  },
  getStatsBreakdown: (params: { search?: string; type?: 'all' | 'source' | 'endpoint'; from?: string; to?: string } = {}) => {
    const sp = new URLSearchParams();
    if (params.search) sp.set('search', params.search);
    if (params.type && params.type !== 'all') sp.set('type', params.type);
    if (params.from) sp.set('from', params.from);
    if (params.to) sp.set('to', params.to);
    const qs = sp.toString();
    return request(`/api/stats/breakdown${qs ? `?${qs}` : ''}`);
  },
  getSourceStatsDetail: (id: string, params: { from?: string; to?: string } = {}) => {
    const sp = new URLSearchParams();
    if (params.from) sp.set('from', params.from);
    if (params.to) sp.set('to', params.to);
    const qs = sp.toString();
    return request(`/api/stats/sources/${id}${qs ? `?${qs}` : ''}`);
  },
  getEndpointStatsDetail: (id: string, params: { from?: string; to?: string } = {}) => {
    const sp = new URLSearchParams();
    if (params.from) sp.set('from', params.from);
    if (params.to) sp.set('to', params.to);
    const qs = sp.toString();
    return request(`/api/stats/endpoints/${id}${qs ? `?${qs}` : ''}`);
  },
  getHealth: () => request('/api/health'),

  // Auth & Local Users
  getAuthMe: () => request('/api/auth/me'),
  getDomainProfiles: () => request('/api/auth/domain-profiles'),
  updateProfile: (data: { domain_id: string }) =>
    request('/api/auth/profile', { method: 'PUT', body: JSON.stringify(data) }),
  login: (username: string, password: string) =>
    request('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  logout: () => request('/api/auth/logout', { method: 'POST' }),
  changePassword: (current_password: string, new_password: string) =>
    request('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ current_password, new_password }),
    }),
  getUsers: () => request('/api/users'),
  // Workspaces / Projects
  getWorkspaces: () => request('/api/workspaces'),
  createWorkspace: (data: { slug: string; name: string; description?: string | null }) =>
    request('/api/workspaces', { method: 'POST', body: JSON.stringify(data) }),
  updateWorkspace: (id: string, data: { name?: string; description?: string | null }) =>
    request(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteWorkspace: (id: string) =>
    request(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  createUser: (data: {
    username: string;
    display_name?: string | null;
    password: string;
    role: 'operator' | 'admin';
    must_change_password?: boolean;
    workspace_ids?: string[];
  }) => request('/api/users', { method: 'POST', body: JSON.stringify(data) }),
  updateUser: (
    id: string,
    data: {
      display_name?: string | null;
      role?: 'operator' | 'admin';
      active?: boolean;
      must_change_password?: boolean;
      workspace_ids?: string[];
    },
  ) => request(`/api/users/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
  resetUserPassword: (
    id: string,
    data: { new_password: string; must_change_password?: boolean },
  ) =>
    request(`/api/users/${encodeURIComponent(id)}/reset-password`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  deleteUser: (id: string) =>
    request(`/api/users/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // OIDC / SSO Providers (Zitadel, Authentik, Keycloak, Google, Microsoft, Okta, Auth0, GitLab, generic)
  getPublicOidcProviders: () => request('/api/auth/oidc/providers'),
  getOidcProviders: () => request('/api/oidc-providers'),
  createOidcProvider: (data: Record<string, any>) =>
    request('/api/oidc-providers', { method: 'POST', body: JSON.stringify(data) }),
  updateOidcProvider: (id: string, data: Record<string, any>) =>
    request(`/api/oidc-providers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteOidcProvider: (id: string) =>
    request(`/api/oidc-providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testOidcProvider: (id: string) =>
    request(`/api/oidc-providers/${encodeURIComponent(id)}/test`, { method: 'POST' }),

  // Organizations, Members, Invitations, Pool Subscriptions & Site Admin
  switchOrganization: (organization_id: string) =>
    request('/api/auth/switch-organization', {
      method: 'POST',
      body: JSON.stringify({ organization_id }),
    }),
  getOrganization: (orgId: string) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}`),
  updateOrganization: (orgId: string, data: { name: string }) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  getOrganizationMembers: (orgId: string) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}/members`),
  updateOrganizationMemberRole: (orgId: string, userId: string, role: string) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`, {
      method: 'PUT',
      body: JSON.stringify({ role }),
    }),
  removeOrganizationMember: (orgId: string, userId: string) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
    }),
  getOrganizationInvitations: (orgId: string) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}/invitations`),
  createOrganizationInvitation: (orgId: string, data: { email: string; role: string; expires_in_hours?: number }) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}/invitations`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  resendOrganizationInvitation: (orgId: string, inviteId: string) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}/invitations/${encodeURIComponent(inviteId)}/resend`, {
      method: 'POST',
    }),
  revokeOrganizationInvitation: (orgId: string, inviteId: string) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}/invitations/${encodeURIComponent(inviteId)}/revoke`, {
      method: 'POST',
    }),
  getOrganizationPoolSubscriptions: (orgId: string) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}/pool-subscriptions`),
  createOrganizationPoolSubscription: (
    orgId: string,
    data: { pool_source_id: string; event_type: string; endpoint_id?: string | null; router_id?: string | null },
  ) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}/pool-subscriptions`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  deleteOrganizationPoolSubscription: (orgId: string, subId: string) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}/pool-subscriptions/${encodeURIComponent(subId)}`, {
      method: 'DELETE',
    }),
  getOrganizationAuditLogs: (orgId: string, limit = 50) =>
    request(`/api/organizations/${encodeURIComponent(orgId)}/audit-logs?limit=${limit}`),

  // Public Invitation Acceptance
  getInvitationPreview: (token: string) =>
    request(`/api/invitations/${encodeURIComponent(token)}`),
  acceptInvitation: (token: string, data: { username?: string; display_name?: string; password?: string }) =>
    request(`/api/invitations/${encodeURIComponent(token)}/accept`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  // Site Admin Console
  getAdminOrganizations: () => request('/api/admin/organizations'),
  createAdminOrganization: (data: {
    slug: string;
    name: string;
    domain_id?: string;
    transform_mode?: string | null;
  }) => request('/api/admin/organizations', { method: 'POST', body: JSON.stringify(data) }),
  updateAdminOrganization: (
    id: string,
    data: { name?: string; domain_id?: string; status?: 'active' | 'suspended'; transform_mode?: string | null },
  ) => request(`/api/admin/organizations/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteAdminOrganization: (id: string) =>
    request(`/api/admin/organizations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  startImpersonation: (data: { organization_id: string; role: 'admin' | 'operator'; reason?: string; ttl_minutes?: number }) =>
    request('/api/admin/impersonation', { method: 'POST', body: JSON.stringify(data) }),
  stopImpersonation: () =>
    request('/api/admin/impersonation', { method: 'DELETE' }),
  getAdminPoolSources: () => request('/api/admin/pool-sources'),
  createAdminPoolSource: (data: { name: string; provider?: string; signing_secret?: string | null; notes?: string | null }) =>
    request('/api/admin/pool-sources', { method: 'POST', body: JSON.stringify(data) }),
  getAdminPoolEvents: (status?: string) =>
    request(`/api/admin/pool-events${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  getAdminAuditLogs: (params: { organization_id?: string; action?: string; limit?: number } = {}) => {
    const sp = new URLSearchParams();
    if (params.organization_id) sp.set('organization_id', params.organization_id);
    if (params.action) sp.set('action', params.action);
    if (params.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return request(`/api/admin/audit-logs${qs ? `?${qs}` : ''}`);
  },
  getSmtpSettings: () => request('/api/admin/smtp'),
  saveSmtpSettings: (data: Record<string, any>) =>
    request('/api/admin/smtp', { method: 'PUT', body: JSON.stringify(data) }),
  testSmtpSettings: (to?: string) =>
    request('/api/admin/smtp/test', { method: 'POST', body: JSON.stringify({ to }) }),
  getTransformSettings: () => request('/api/admin/transform-settings'),
  saveTransformSettings: (data: Record<string, any>) =>
    request('/api/admin/transform-settings', { method: 'PUT', body: JSON.stringify(data) }),
};
