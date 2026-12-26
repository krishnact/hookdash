import { nanoid } from 'nanoid';
import type { Pool, PoolClient } from 'pg';
import { invalidateRouteCache } from './routing.js';

export type Queryable = Pool | PoolClient;

export const DEFAULT_ROUTER_NAME = 'default';

export async function ensureDefaultRouter(
  db: Queryable,
  workspaceId: string,
  organizationId?: string,
): Promise<string> {
  const existing = await db.query<{ id: string }>(
    'SELECT id FROM routers WHERE workspace_id = $1 AND is_default = 1',
    [workspaceId],
  );
  if (existing.rows[0]) return existing.rows[0].id;

  let resolvedOrgId = organizationId;
  if (!resolvedOrgId) {
    const wsRes = await db.query<{ organization_id?: string }>(
      'SELECT organization_id FROM workspaces WHERE id = $1 LIMIT 1',
      [workspaceId],
    );
    resolvedOrgId = wsRes.rows[0]?.organization_id ?? 'org_default';
  }

  const id = `rtr_${nanoid(12)}`;
  try {
    await db.query(
      `INSERT INTO routers (id, organization_id, workspace_id, name, notes, is_default, active)
       VALUES ($1, $2, $3, $4, $5, 1, 1)`,
      [id, resolvedOrgId, workspaceId, DEFAULT_ROUTER_NAME, 'Default router. New sources and endpoints join this router automatically.'],
    );
    return id;
  } catch (err) {
    const again = await db.query<{ id: string }>(
      'SELECT id FROM routers WHERE workspace_id = $1 AND is_default = 1',
      [workspaceId],
    );
    if (again.rows[0]) return again.rows[0].id;
    throw err;
  }
}

export async function attachSourceToDefaultRouter(
  db: Queryable,
  workspaceId: string,
  sourceId: string,
): Promise<void> {
  const routerId = await ensureDefaultRouter(db, workspaceId);
  await db.query(
    `INSERT INTO router_sources (router_id, source_id)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [routerId, sourceId],
  );
  await invalidateRouteCache(workspaceId);
}

export async function attachEndpointToDefaultRouter(
  db: Queryable,
  workspaceId: string,
  endpointId: string,
): Promise<void> {
  const routerId = await ensureDefaultRouter(db, workspaceId);
  await db.query(
    `INSERT INTO router_endpoints (router_id, endpoint_id)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [routerId, endpointId],
  );
  await invalidateRouteCache(workspaceId);
}
