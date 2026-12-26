import { nanoid } from 'nanoid';
import type { FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { OrganizationRole } from './organizations.js';

type Queryable = Pool | PoolClient;

export interface AuditLogInput {
  actorUserId?: string | null;
  impersonatedOrganizationId?: string | null;
  impersonatedRole?: OrganizationRole | null;
  targetOrganizationId?: string | null;
  action: string;
  resourceType?: string | null;
  resourceId?: string | null;
  metadata?: Record<string, unknown> | null;
  ip?: string | null;
}

export function buildAuditContext(request: FastifyRequest): {
  actorUserId: string | null;
  impersonatedOrganizationId: string | null;
  impersonatedRole: OrganizationRole | null;
  targetOrganizationId: string | null;
  ip: string | null;
} {
  const user = request.authUser;
  const imp = user?.impersonation;
  return {
    actorUserId: imp?.active ? imp.actor_user_id : (user?.id ?? null),
    impersonatedOrganizationId: imp?.active ? imp.target_organization_id : null,
    impersonatedRole: imp?.active ? imp.target_role : null,
    targetOrganizationId: user?.organization_id ?? null,
    ip: request.ip || null,
  };
}

export async function writeAuditLog(
  db: Queryable,
  input: AuditLogInput,
): Promise<void> {
  const id = `aud_${nanoid(14)}`;
  const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;
  try {
    await db.query(
      `INSERT INTO audit_logs (
         id, actor_user_id, impersonated_organization_id, impersonated_role,
         target_organization_id, action, resource_type, resource_id, metadata, ip
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        input.actorUserId ?? null,
        input.impersonatedOrganizationId ?? null,
        input.impersonatedRole ?? null,
        input.targetOrganizationId ?? null,
        input.action,
        input.resourceType ?? null,
        input.resourceId ?? null,
        metadataJson,
        input.ip ?? null,
      ],
    );
  } catch (err) {
    console.warn(`[hookrelay-audit] Failed to write audit log "${input.action}": ${(err as Error).message}`);
  }
}

export async function recordRequestAudit(
  db: Queryable,
  request: FastifyRequest,
  details: {
    action: string;
    targetOrganizationId?: string | null;
    resourceType?: string | null;
    resourceId?: string | null;
    metadata?: Record<string, unknown> | null;
  },
): Promise<void> {
  const ctx = buildAuditContext(request);
  await writeAuditLog(db, {
    ...ctx,
    targetOrganizationId:
      details.targetOrganizationId !== undefined ? details.targetOrganizationId : ctx.targetOrganizationId,
    action: details.action,
    resourceType: details.resourceType ?? null,
    resourceId: details.resourceId ?? null,
    metadata: details.metadata ?? null,
  });
}
