import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { AuthenticatedUser } from './auth.js';
import { DEFAULT_ORG_ID } from './organizations.js';

export const DEFAULT_WORKSPACE_ID = 'ws_default';
export const DEFAULT_WORKSPACE_SLUG = 'default';
export const WORKSPACE_HEADER = 'x-hookrelay-workspace';
export const WORKSPACE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,47}$/;

export interface Workspace {
  id: string;
  organization_id: string;
  slug: string;
  name: string;
  description: string | null;
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceWithCounts extends Workspace {
  source_count: number;
  endpoint_count: number;
  event_count: number;
  auth_token_count: number;
  cron_job_count: number;
}

interface WorkspaceDbRow {
  id: string;
  organization_id?: string;
  slug: string;
  name: string;
  description: string | null;
  is_default: number;
  created_at: Date | string;
  updated_at: Date | string;
}

export function serializeWorkspace(row: WorkspaceDbRow): Workspace {
  return {
    id: row.id,
    organization_id: row.organization_id ?? DEFAULT_ORG_ID,
    slug: row.slug,
    name: row.name,
    description: row.description ?? null,
    is_default: Number(row.is_default) === 1,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

const slugCache = new Map<string, { id: string; slug: string; organization_id: string; expiresAt: number }>();
const SLUG_CACHE_TTL_MS = 10_000;

export function invalidateWorkspaceCache(): void {
  slugCache.clear();
}

export async function resolveWorkspaceBySlug(
  db: Pool,
  slug: string,
  organizationId?: string,
): Promise<{ id: string; slug: string; organization_id: string } | null> {
  const normalized = (slug || DEFAULT_WORKSPACE_SLUG).trim().toLowerCase();
  const orgKey = organizationId ?? DEFAULT_ORG_ID;
  const cacheKey = `${orgKey}:${normalized}`;
  const cached = slugCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return { id: cached.id, slug: cached.slug, organization_id: cached.organization_id };
  }

  const res = organizationId
    ? await db.query<{ id: string; slug: string; organization_id: string }>(
        `SELECT id, slug, organization_id
         FROM workspaces
         WHERE organization_id = $1 AND (LOWER(slug) = $2 OR LOWER(id) = $2)
         LIMIT 1`,
        [organizationId, normalized],
      )
    : await db.query<{ id: string; slug: string; organization_id: string }>(
        `SELECT id, slug, organization_id
         FROM workspaces
         WHERE LOWER(slug) = $1 OR LOWER(id) = $1
         ORDER BY CASE WHEN organization_id = $2 THEN 0 ELSE 1 END
         LIMIT 1`,
        [normalized, DEFAULT_ORG_ID],
      );
  const row = res.rows[0];
  if (!row) return null;

  const entry = {
    id: row.id,
    slug: row.slug,
    organization_id: row.organization_id ?? DEFAULT_ORG_ID,
    expiresAt: Date.now() + SLUG_CACHE_TTL_MS,
  };
  slugCache.set(cacheKey, entry);
  return { id: entry.id, slug: entry.slug, organization_id: entry.organization_id };
}

/**
 * Legacy helper retained for compatibility.
 * Within the active organization, all members (admins and operators) access all workspaces.
 */
export async function getUserWorkspaceIds(_db: Pool, _userId: string): Promise<string[]> {
  return [];
}

/**
 * Within the active organization, all members can access every house-cleaning workspace.
 * Cross-organization isolation is enforced via organization_id checks.
 */
export function hasWorkspaceAccess(
  user: AuthenticatedUser | undefined,
  workspaceId: string,
  workspaceOrganizationId?: string,
): boolean {
  if (!user) return true;
  if (workspaceOrganizationId && !user.is_site_admin_org && workspaceOrganizationId !== user.organization_id) {
    return false;
  }
  if (user.is_env_admin || user.role === 'admin' || user.id === 'anon') return true;
  const assigned = user.workspace_ids;
  if (!assigned || assigned.length === 0) return true;
  return assigned.includes(workspaceId);
}

export async function getAccessibleWorkspaces(
  db: Pool,
  user: AuthenticatedUser | undefined,
): Promise<Workspace[]> {
  const orgId = user?.organization_id ?? DEFAULT_ORG_ID;
  const res = await db.query<WorkspaceDbRow>(
    `SELECT id, organization_id, slug, name, description, is_default, created_at, updated_at
     FROM workspaces
     WHERE organization_id = $1
     ORDER BY is_default DESC, name ASC`,
    [orgId],
  );
  return res.rows.map(serializeWorkspace);
}

/**
 * Parse comma-separated workspace slugs/IDs from header or query param.
 * Returns null when "all" or omitted (meaning all workspaces in the active organization).
 */
export function extractRequestedWorkspaces(request: FastifyRequest): string[] | null {
  const header = request.headers[WORKSPACE_HEADER];
  const query = request.query as Record<string, unknown> | undefined;
  const raw =
    typeof header === 'string' && header.trim()
      ? header.trim()
      : query && typeof query.workspace === 'string' && query.workspace.trim()
        ? query.workspace.trim()
        : '';
  if (!raw || raw.toLowerCase() === 'all' || raw === '*') return null;
  const parts = [...new Set(raw.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean))];
  return parts.length > 0 ? parts : null;
}

export function extractRequestedWorkspace(request: FastifyRequest): string | null {
  const list = extractRequestedWorkspaces(request);
  return list && list.length > 0 ? list[0] : null;
}

/**
 * Resolve one or more workspaces inside the active organization (for multi-workspace filtering).
 * Returns workspaceIds: null when all workspaces of the active organization are selected.
 */
export async function requireWorkspaceFilter(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Pool,
): Promise<{ organizationId: string; workspaces: Workspace[]; workspaceIds: string[] | null } | null> {
  const user = request.authUser;
  const orgId = user?.organization_id ?? DEFAULT_ORG_ID;
  const requested = extractRequestedWorkspaces(request);

  if (!requested) {
    const res = await db.query<WorkspaceDbRow>(
      `SELECT id, organization_id, slug, name, description, is_default, created_at, updated_at
       FROM workspaces
       WHERE organization_id = $1
       ORDER BY is_default DESC, name ASC`,
      [orgId],
    );
    return { organizationId: orgId, workspaces: res.rows.map(serializeWorkspace), workspaceIds: null };
  }

  const res = await db.query<WorkspaceDbRow>(
    `SELECT id, organization_id, slug, name, description, is_default, created_at, updated_at
     FROM workspaces
     WHERE organization_id = $1
       AND (LOWER(slug) = ANY($2::text[]) OR LOWER(id) = ANY($2::text[]))
     ORDER BY is_default DESC, name ASC`,
    [orgId, requested],
  );
  if (res.rows.length === 0) {
    await reply.status(404).send({ error: `Workspace "${requested.join(', ')}" not found in active organization.` });
    return null;
  }
  const workspaces = res.rows.map(serializeWorkspace);
  return {
    organizationId: orgId,
    workspaces,
    workspaceIds: workspaces.map((w) => w.id),
  };
}

/**
 * Resolve the primary active workspace for an API request, strictly scoped to the active organization.
 * When multiple or "all" workspaces are selected, resolves the organization's default workspace.
 */
export async function requireWorkspace(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Pool,
): Promise<Workspace | null> {
  const requested = extractRequestedWorkspace(request);
  const user = request.authUser;
  const orgId = user?.organization_id ?? DEFAULT_ORG_ID;

  // Fast path: default organization + default/unspecified workspace
  if (
    orgId === DEFAULT_ORG_ID &&
    (!requested || requested === DEFAULT_WORKSPACE_SLUG || requested === DEFAULT_WORKSPACE_ID) &&
    !(user && !user.is_env_admin && user.role !== 'admin' && user.id !== 'anon' && user.workspace_ids && user.workspace_ids.length > 0)
  ) {
    return {
      id: DEFAULT_WORKSPACE_ID,
      organization_id: DEFAULT_ORG_ID,
      slug: DEFAULT_WORKSPACE_SLUG,
      name: 'Default',
      description: null,
      is_default: true,
      created_at: '',
      updated_at: '',
    };
  }

  let row: WorkspaceDbRow | undefined;
  if (requested) {
    const res = await db.query<WorkspaceDbRow>(
      `SELECT id, organization_id, slug, name, description, is_default, created_at, updated_at
       FROM workspaces
       WHERE organization_id = $1 AND (LOWER(slug) = $2 OR LOWER(id) = $2)
       LIMIT 1`,
      [orgId, requested],
    );
    row = res.rows[0];
    if (!row) {
      // Also check if the user requested a workspace belonging to another org -> 403/404.
      const other = await db.query<{ slug: string; organization_id: string }>(
        `SELECT slug, organization_id FROM workspaces WHERE LOWER(slug) = $1 OR LOWER(id) = $1 LIMIT 1`,
        [requested],
      );
      if (other.rows[0] && other.rows[0].organization_id !== orgId) {
        await reply.status(403).send({ error: `You do not have access to workspace "${requested}".` });
        return null;
      }
      await reply.status(404).send({ error: `Workspace "${requested}" not found.` });
      return null;
    }
  } else {
    const res = await db.query<WorkspaceDbRow>(
      `SELECT id, organization_id, slug, name, description, is_default, created_at, updated_at
       FROM workspaces
       WHERE organization_id = $1
       ORDER BY is_default DESC, name ASC
       LIMIT 1`,
      [orgId],
    );
    row = res.rows[0];
    if (!row) {
      await reply.status(404).send({ error: 'No workspace configured for active organization.' });
      return null;
    }
  }

  if (!hasWorkspaceAccess(user, row.id, row.organization_id)) {
    await reply.status(403).send({ error: `You do not have access to workspace "${row.slug}".` });
    return null;
  }

  return serializeWorkspace(row);
}
