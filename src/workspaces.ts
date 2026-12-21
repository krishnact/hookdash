import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { AuthenticatedUser } from './auth.js';

export const DEFAULT_WORKSPACE_ID = 'ws_default';
export const DEFAULT_WORKSPACE_SLUG = 'default';
export const WORKSPACE_HEADER = 'x-hookrelay-workspace';
export const WORKSPACE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,47}$/;

export interface Workspace {
  id: string;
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
    slug: row.slug,
    name: row.name,
    description: row.description ?? null,
    is_default: Number(row.is_default) === 1,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

const slugCache = new Map<string, { id: string; slug: string; expiresAt: number }>();
const SLUG_CACHE_TTL_MS = 10_000;

export function invalidateWorkspaceCache(): void {
  slugCache.clear();
}

export async function resolveWorkspaceBySlug(
  db: Pool,
  slug: string,
): Promise<{ id: string; slug: string } | null> {
  const normalized = (slug || DEFAULT_WORKSPACE_SLUG).trim().toLowerCase();
  const cached = slugCache.get(normalized);
  if (cached && Date.now() < cached.expiresAt) {
    return { id: cached.id, slug: cached.slug };
  }

  const res = await db.query<{ id: string; slug: string }>(
    'SELECT id, slug FROM workspaces WHERE slug = $1 OR id = $1 LIMIT 1',
    [normalized],
  );
  const row = res.rows[0];
  if (!row) return null;

  slugCache.set(normalized, { id: row.id, slug: row.slug, expiresAt: Date.now() + SLUG_CACHE_TTL_MS });
  slugCache.set(row.slug, { id: row.id, slug: row.slug, expiresAt: Date.now() + SLUG_CACHE_TTL_MS });
  return row;
}

/**
 * Fetch explicit workspace ID assignments for a local DB user.
 * Empty array means "unrestricted (all workspaces)".
 */
export async function getUserWorkspaceIds(db: Pool, userId: string): Promise<string[]> {
  if (!userId || userId === 'anon' || userId.startsWith('env:')) {
    return [];
  }
  const res = await db.query<{ workspace_id: string }>(
    'SELECT workspace_id FROM user_workspaces WHERE user_id = $1',
    [userId],
  );
  return res.rows.map((r) => r.workspace_id);
}

/**
 * Env-admin and admins always have access to all workspaces.
 * Operators with zero rows in user_workspaces have access to all workspaces.
 * Operators with one or more rows in user_workspaces can only access those assigned workspaces.
 */
export function hasWorkspaceAccess(user: AuthenticatedUser | undefined, workspaceId: string): boolean {
  if (!user) return true;
  if (user.is_env_admin || user.role === 'admin' || user.id === 'anon') return true;
  const assigned = user.workspace_ids;
  if (!assigned || assigned.length === 0) return true;
  return assigned.includes(workspaceId);
}

export async function getAccessibleWorkspaces(
  db: Pool,
  user: AuthenticatedUser | undefined,
): Promise<Workspace[]> {
  const res = await db.query<WorkspaceDbRow>(
    `SELECT id, slug, name, description, is_default, created_at, updated_at
     FROM workspaces
     ORDER BY is_default DESC, name ASC`,
  );
  const all = res.rows.map(serializeWorkspace);
  if (!user || user.is_env_admin || user.role === 'admin' || user.id === 'anon') {
    return all;
  }
  if (!user.workspace_ids || user.workspace_ids.length === 0) {
    return all;
  }
  return all.filter((w) => user.workspace_ids!.includes(w.id));
}

export function extractRequestedWorkspace(request: FastifyRequest): string | null {
  const header = request.headers[WORKSPACE_HEADER];
  if (typeof header === 'string' && header.trim()) {
    return header.trim().toLowerCase();
  }
  const query = request.query as Record<string, unknown> | undefined;
  if (query && typeof query.workspace === 'string' && query.workspace.trim()) {
    return query.workspace.trim().toLowerCase();
  }
  return null;
}

/**
 * Resolve the active workspace for an API request and enforce optional user assignment RBAC.
 * Sends 404/403 and returns null if invalid or forbidden.
 */
export async function requireWorkspace(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Pool,
): Promise<Workspace | null> {
  const requested = extractRequestedWorkspace(request);
  const user = request.authUser;
  const isRestrictedOperator = Boolean(
    user &&
      !user.is_env_admin &&
      user.role !== 'admin' &&
      user.id !== 'anon' &&
      user.workspace_ids &&
      user.workspace_ids.length > 0,
  );

  // Fast path: default workspace for unrestricted users needs zero extra DB queries
  if ((!requested || requested === DEFAULT_WORKSPACE_SLUG || requested === DEFAULT_WORKSPACE_ID) && !isRestrictedOperator) {
    return {
      id: DEFAULT_WORKSPACE_ID,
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
      `SELECT id, slug, name, description, is_default, created_at, updated_at
       FROM workspaces
       WHERE slug = $1 OR id = $1
       LIMIT 1`,
      [requested],
    );
    row = res.rows[0];
    if (!row) {
      await reply.status(404).send({ error: `Workspace "${requested}" not found.` });
      return null;
    }
  } else {
    // Restricted operator with no explicit header: default to their first assigned workspace
    const res = await db.query<WorkspaceDbRow>(
      `SELECT id, slug, name, description, is_default, created_at, updated_at
       FROM workspaces
       WHERE id = ANY($1::text[])
       ORDER BY is_default DESC, name ASC
       LIMIT 1`,
      [user!.workspace_ids],
    );
    row = res.rows[0];
    if (!row) {
      await reply.status(403).send({ error: 'No accessible workspace assigned to this user.' });
      return null;
    }
  }

  if (!hasWorkspaceAccess(user, row.id)) {
    await reply.status(403).send({ error: `You do not have access to workspace "${row.slug}".` });
    return null;
  }

  return serializeWorkspace(row);
}
