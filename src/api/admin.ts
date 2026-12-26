import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { recordRequestAudit } from '../audit.js';
import { SESSION_COOKIE_NAME, sha256Hex } from '../auth.js';
import { DOMAIN_ID_REGEX, SOURCE_NAME_REGEX, SUPPORTED_PROVIDERS } from '../config/schema.js';
import { ensureDefaultRouter } from '../default-router.js';
import {
  getTransformPoolStats,
  getTransformSandboxConfig,
  saveTransformSandboxConfig,
} from '../delivery/transform-runner.js';
import {
  DEFAULT_ORG_ID,
  generateOrganizationDomainId,
  getOrganizationByIdOrSlug,
  invalidateOrganizationCache,
  ORG_SLUG_REGEX,
  SITE_ADMIN_ORG_ID,
  serializeOrganization,
  type OrganizationDbRow,
} from '../organizations.js';
import { invalidateRouteCache } from '../routing.js';
import { getSmtpPublicConfig, saveSmtpConfig, smtpSettingsSchema, testSmtpConnection } from '../smtp.js';
import { invalidateWorkspaceCache } from '../workspaces.js';

const createOrgSchema = z.object({
  slug: z.string().trim().toLowerCase().min(1).max(48).regex(ORG_SLUG_REGEX),
  name: z.string().trim().min(1).max(80),
  domain_id: z.string().trim().min(1).max(64).regex(DOMAIN_ID_REGEX).optional(),
  transform_mode: z.enum(['disabled', 'vm', 'vm-pool', 'isolated']).nullable().optional(),
});

const updateOrgSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  domain_id: z.string().trim().min(1).max(64).regex(DOMAIN_ID_REGEX).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  transform_mode: z.enum(['disabled', 'vm', 'vm-pool', 'isolated']).nullable().optional(),
});

const startImpersonationSchema = z.object({
  organization_id: z.string().trim().min(1),
  role: z.enum(['admin', 'operator']),
  reason: z.string().trim().max(300).optional(),
  ttl_minutes: z.number().int().min(5).max(240).default(60),
});

const createPoolSourceSchema = z.object({
  name: z.string().trim().min(1).regex(SOURCE_NAME_REGEX),
  provider: z.enum(SUPPORTED_PROVIDERS).default('generic'),
  notes: z.string().max(4000).nullable().optional(),
  signing_secret: z.string().nullable().optional(),
  allow_get: z.boolean().optional(),
  active: z.boolean().optional(),
});

const updateTransformSettingsSchema = z.object({
  default_mode: z.enum(['disabled', 'vm', 'vm-pool', 'isolated']).optional(),
  vm_pool_max_per_org: z.number().int().min(1).max(64).optional(),
  vm_pool_max_uses: z.number().int().min(1).max(100_000).optional(),
  vm_pool_idle_ttl_ms: z.number().int().min(5_000).max(3_600_000).optional(),
});

interface OrgCountRow extends OrganizationDbRow {
  member_count: string | number;
  workspace_count: string | number;
  source_count: string | number;
  endpoint_count: string | number;
  event_count: string | number;
}

const ORG_LIST_SQL = `
  SELECT o.*,
    (SELECT COUNT(*)::text FROM organization_memberships m WHERE m.organization_id = o.id) AS member_count,
    (SELECT COUNT(*)::text FROM workspaces w WHERE w.organization_id = o.id) AS workspace_count,
    (SELECT COUNT(*)::text FROM sources s WHERE s.organization_id = o.id) AS source_count,
    (SELECT COUNT(*)::text FROM endpoints e WHERE e.organization_id = o.id) AS endpoint_count,
    (SELECT COUNT(*)::text FROM events ev WHERE ev.organization_id = o.id) AS event_count
  FROM organizations o
`;

function serializeOrgWithCounts(row: OrgCountRow) {
  return {
    ...serializeOrganization(row),
    member_count: Number(row.member_count ?? 0),
    workspace_count: Number(row.workspace_count ?? 0),
    source_count: Number(row.source_count ?? 0),
    endpoint_count: Number(row.endpoint_count ?? 0),
    event_count: Number(row.event_count ?? 0),
  };
}

export const adminRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // ─── Organizations CRUD ───────────────────────────────
  fastify.get('/organizations', async () => {
    const res = await db.query<OrgCountRow>(
      `${ORG_LIST_SQL} ORDER BY o.is_site_admin DESC, o.name ASC`,
    );
    return { organizations: res.rows.map(serializeOrgWithCounts) };
  });

  fastify.post('/organizations', async (request, reply) => {
    const parsed = createOrgSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const { slug, name, transform_mode } = parsed.data;
    const explicitDomainId = parsed.data.domain_id?.toLowerCase() ?? null;
    const id = `org_${nanoid(12)}`;
    const defaultWsId = `ws_${nanoid(12)}`;

    let domainId = explicitDomainId ?? generateOrganizationDomainId();
    try {
      let inserted = false;
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          await db.query(
            `INSERT INTO organizations (id, slug, name, domain_id, is_site_admin, status, transform_mode)
             VALUES ($1, $2, $3, $4, 0, 'active', $5)`,
            [id, slug, name, domainId, transform_mode ?? null],
          );
          inserted = true;
          break;
        } catch (err: any) {
          const isDomainConflict =
            err?.code === '23505' &&
            !explicitDomainId &&
            String(err?.constraint ?? err?.detail ?? '').toLowerCase().includes('domain_id');
          if (!isDomainConflict || attempt === 9) throw err;
          domainId = generateOrganizationDomainId();
        }
      }
      if (!inserted) {
        return reply.status(409).send({ error: 'Could not allocate a unique domain_id. Please specify one.' });
      }
      await db.query(
        `INSERT INTO workspaces (id, organization_id, slug, name, description, is_default)
         VALUES ($1, $2, 'default', 'Default', 'Default workspace.', 1)`,
        [defaultWsId, id],
      );
      await ensureDefaultRouter(db, defaultWsId, id);
      invalidateOrganizationCache();
      invalidateWorkspaceCache();
      await recordRequestAudit(db, request, {
        action: 'organization.create',
        targetOrganizationId: id,
        resourceType: 'organization',
        resourceId: id,
        metadata: { slug, name, domain_id: domainId },
      });
      const created = await db.query<OrgCountRow>(`${ORG_LIST_SQL} WHERE o.id = $1`, [id]);
      return reply.status(201).send(serializeOrgWithCounts(created.rows[0]));
    } catch (err: any) {
      if (err?.code === '23505') {
        return reply.status(409).send({ error: 'An organization with that slug or domain_id already exists.' });
      }
      throw err;
    }
  });

  fastify.put<{ Params: { id: string } }>('/organizations/:id', async (request, reply) => {
    const parsed = updateOrgSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const existing = await getOrganizationByIdOrSlug(db, request.params.id);
    if (!existing) {
      return reply.status(404).send({ error: 'Organization not found.' });
    }
    if (existing.is_site_admin && parsed.data.status === 'suspended') {
      return reply.status(400).send({ error: 'The Site Admin organization cannot be suspended.' });
    }

    const nextName = parsed.data.name ?? existing.name;
    const nextDomainId = parsed.data.domain_id ? parsed.data.domain_id.toLowerCase() : existing.domain_id;
    const nextStatus = parsed.data.status ?? existing.status;
    const nextTransformMode =
      'transform_mode' in parsed.data ? (parsed.data.transform_mode ?? null) : existing.transform_mode;

    try {
      await db.query(
        `UPDATE organizations
         SET name = $1, domain_id = $2, status = $3, transform_mode = $4, updated_at = NOW()
         WHERE id = $5`,
        [nextName, nextDomainId, nextStatus, nextTransformMode, existing.id],
      );
    } catch (err: any) {
      if (err?.code === '23505') {
        return reply.status(409).send({ error: `Domain ID "${nextDomainId}" is already in use.` });
      }
      throw err;
    }

    invalidateOrganizationCache();
    await invalidateRouteCache(existing.id);

    if (nextStatus === 'suspended') {
      await db.query(
        `UPDATE user_sessions
         SET impersonated_organization_id = NULL,
             impersonated_role = NULL,
             impersonation_expires_at = NULL
         WHERE impersonated_organization_id = $1`,
        [existing.id],
      );
    }

    await recordRequestAudit(db, request, {
      action:
        nextStatus !== existing.status
          ? nextStatus === 'suspended'
            ? 'organization.suspend'
            : 'organization.activate'
          : 'organization.update',
      targetOrganizationId: existing.id,
      resourceType: 'organization',
      resourceId: existing.id,
      metadata: { name: nextName, domain_id: nextDomainId, status: nextStatus, transform_mode: nextTransformMode },
    });

    const updated = await db.query<OrgCountRow>(`${ORG_LIST_SQL} WHERE o.id = $1`, [existing.id]);
    return serializeOrgWithCounts(updated.rows[0]);
  });

  fastify.delete<{ Params: { id: string } }>('/organizations/:id', async (request, reply) => {
    const existing = await getOrganizationByIdOrSlug(db, request.params.id);
    if (!existing) {
      return reply.status(404).send({ error: 'Organization not found.' });
    }
    if (existing.is_site_admin || existing.id === SITE_ADMIN_ORG_ID) {
      return reply.status(400).send({ error: 'The Site Admin organization cannot be deleted.' });
    }
    if (existing.id === DEFAULT_ORG_ID) {
      return reply.status(400).send({ error: 'The default organization cannot be deleted.' });
    }

    await db.query('DELETE FROM organizations WHERE id = $1', [existing.id]);
    invalidateOrganizationCache();
    invalidateWorkspaceCache();
    await recordRequestAudit(db, request, {
      action: 'organization.delete',
      targetOrganizationId: null,
      resourceType: 'organization',
      resourceId: existing.id,
      metadata: { slug: existing.slug, domain_id: existing.domain_id },
    });
    return { deleted: true, id: existing.id };
  });

  // ─── Impersonation ────────────────────────────────────
  fastify.post('/impersonation', async (request, reply) => {
    const user = request.authUser;
    if (!user?.is_site_admin_org) {
      return reply.status(403).send({ error: 'Site Admin organization access required to impersonate.' });
    }
    if (user.impersonation?.active) {
      return reply.status(409).send({ error: 'Already impersonating. Exit current impersonation first.' });
    }

    const cookieToken = (request as typeof request & { cookies?: Record<string, string | undefined> })
      .cookies?.[SESSION_COOKIE_NAME];
    if (!cookieToken || !cookieToken.startsWith('u.')) {
      return reply.status(400).send({
        error: 'Impersonation requires a local Site Admin DB session (not env Basic Auth).',
      });
    }

    const parsed = startImpersonationSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const target = await getOrganizationByIdOrSlug(db, parsed.data.organization_id);
    if (!target) {
      return reply.status(404).send({ error: 'Target organization not found.' });
    }
    if (target.is_site_admin) {
      return reply.status(400).send({ error: 'Cannot impersonate the Site Admin organization.' });
    }

    const expiresAt = new Date(Date.now() + parsed.data.ttl_minutes * 60_000).toISOString();
    await db.query(
      `UPDATE user_sessions
       SET impersonated_organization_id = $1,
           impersonated_role = $2,
           impersonation_started_at = NOW(),
           impersonation_expires_at = $3::timestamptz,
           impersonation_reason = $4
       WHERE token_hash = $5 AND user_id = $6`,
      [target.id, parsed.data.role, expiresAt, parsed.data.reason ?? null, sha256Hex(cookieToken), user.id],
    );

    await recordRequestAudit(db, request, {
      action: 'impersonation.start',
      targetOrganizationId: target.id,
      resourceType: 'organization',
      resourceId: target.id,
      metadata: {
        target_role: parsed.data.role,
        reason: parsed.data.reason ?? null,
        expires_at: expiresAt,
      },
    });

    return {
      ok: true,
      target_organization_id: target.id,
      target_organization_slug: target.slug,
      target_organization_name: target.name,
      target_organization_domain_id: target.domain_id,
      target_role: parsed.data.role,
      expires_at: expiresAt,
    };
  });

  fastify.delete('/impersonation', async (request) => {
    const cookieToken = (request as typeof request & { cookies?: Record<string, string | undefined> })
      .cookies?.[SESSION_COOKIE_NAME];
    const imp = request.authUser?.impersonation;
    if (cookieToken && cookieToken.startsWith('u.')) {
      await db.query(
        `UPDATE user_sessions
         SET impersonated_organization_id = NULL,
             impersonated_role = NULL,
             impersonation_started_at = NULL,
             impersonation_expires_at = NULL,
             impersonation_reason = NULL
         WHERE token_hash = $1`,
        [sha256Hex(cookieToken)],
      );
    }
    if (imp?.active) {
      await recordRequestAudit(db, request, {
        action: 'impersonation.stop',
        targetOrganizationId: imp.target_organization_id,
        resourceType: 'organization',
        resourceId: imp.target_organization_id,
        metadata: { target_role: imp.target_role },
      });
    }
    return { ok: true };
  });

  // ─── Common Pool Management ───────────────────────────
  fastify.get('/pool-sources', async () => {
    const res = await db.query(
      `SELECT s.id, s.name, s.provider, s.notes, s.allow_get, s.active, s.created_at,
              (s.signing_secret IS NOT NULL AND s.signing_secret <> '') AS has_signing_secret,
              (SELECT COUNT(*)::int FROM organization_pool_subscriptions ps WHERE ps.pool_source_id = s.id AND ps.active = 1) AS subscription_count
       FROM sources s
       WHERE s.visibility = 'pool'
       ORDER BY s.name ASC`,
    );
    return { sources: res.rows };
  });

  fastify.post('/pool-sources', async (request, reply) => {
    const parsed = createPoolSourceSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const id = `src_${nanoid(12)}`;
    const wsRes = await db.query<{ id: string }>(
      `SELECT id FROM workspaces WHERE organization_id = $1 ORDER BY is_default DESC LIMIT 1`,
      [SITE_ADMIN_ORG_ID],
    );
    const poolWsId = wsRes.rows[0]?.id ?? 'ws_site_admin';
    try {
      await db.query(
        `INSERT INTO sources (id, organization_id, workspace_id, name, notes, provider, visibility, signing_secret, allow_get, active)
         VALUES ($1, $2, $3, $4, $5, $6, 'pool', $7, $8, $9)`,
        [
          id,
          SITE_ADMIN_ORG_ID,
          poolWsId,
          parsed.data.name,
          parsed.data.notes ?? null,
          parsed.data.provider,
          parsed.data.signing_secret || null,
          parsed.data.allow_get ? 1 : 0,
          parsed.data.active === false ? 0 : 1,
        ],
      );
    } catch (err: any) {
      if (err?.code === '23505') {
        return reply.status(409).send({ error: `A pool source named "${parsed.data.name}" already exists.` });
      }
      throw err;
    }
    await recordRequestAudit(db, request, {
      action: 'pool.source.create',
      targetOrganizationId: SITE_ADMIN_ORG_ID,
      resourceType: 'source',
      resourceId: id,
      metadata: { name: parsed.data.name, provider: parsed.data.provider },
    });
    return reply.status(201).send({
      id,
      name: parsed.data.name,
      provider: parsed.data.provider,
      visibility: 'pool',
      webhook_path: `/webhook/pool/${parsed.data.name}`,
    });
  });

  fastify.get('/pool-events', async (request) => {
    const query = (request.query ?? {}) as { status?: string; limit?: string };
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    const params: unknown[] = [];
    let statusClause = '';
    if (query.status === 'routed' || query.status === 'unrouted') {
      params.push(query.status);
      statusClause = `AND e.pool_routing_status = $${params.length}`;
    }
    params.push(limit);
    const res = await db.query(
      `SELECT e.id, s.name AS source_name, e.event_type, e.query, e.pool_routing_status,
              e.pool_routing_note, e.signature_valid, e.auth_token_valid, e.received_at,
              (SELECT COUNT(*)::int FROM events c WHERE c.origin_pool_event_id = e.id) AS fanout_count
       FROM events e
       JOIN sources s ON s.id = e.source_id
       WHERE s.visibility = 'pool' AND e.origin_pool_event_id IS NULL ${statusClause}
       ORDER BY e.received_at DESC
       LIMIT $${params.length}`,
      params,
    );
    return {
      events: res.rows.map((r: any) => ({
        ...r,
        received_at: r.received_at instanceof Date ? r.received_at.toISOString() : String(r.received_at),
      })),
    };
  });

  // ─── Audit Logs (Global) ──────────────────────────────
  fastify.get('/audit-logs', async (request) => {
    const query = (request.query ?? {}) as {
      organization_id?: string;
      actor_user_id?: string;
      action?: string;
      limit?: string;
    };
    const limit = Math.min(500, Math.max(1, Number(query.limit) || 100));
    const conds: string[] = [];
    const params: unknown[] = [];
    if (query.organization_id) {
      params.push(query.organization_id);
      conds.push(`a.target_organization_id = $${params.length}`);
    }
    if (query.actor_user_id) {
      params.push(query.actor_user_id);
      conds.push(`a.actor_user_id = $${params.length}`);
    }
    if (query.action) {
      params.push(`${query.action}%`);
      conds.push(`a.action LIKE $${params.length}`);
    }
    params.push(limit);
    const res = await db.query(
      `SELECT a.id, a.actor_user_id, u.username AS actor_username,
              a.impersonated_organization_id, a.impersonated_role,
              a.target_organization_id, o.name AS target_organization_name, o.slug AS target_organization_slug,
              a.action, a.resource_type, a.resource_id, a.metadata, a.ip, a.created_at
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
       LEFT JOIN organizations o ON o.id = a.target_organization_id
       ${conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : ''}
       ORDER BY a.created_at DESC
       LIMIT $${params.length}`,
      params,
    );
    return {
      logs: res.rows.map((r: any) => ({
        ...r,
        metadata: r.metadata ? JSON.parse(r.metadata) : null,
        created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      })),
    };
  });

  // ─── SMTP Settings ────────────────────────────────────
  fastify.get('/smtp', async () => getSmtpPublicConfig(db));

  fastify.put('/smtp', async (request, reply) => {
    const parsed = smtpSettingsSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const saved = await saveSmtpConfig(db, parsed.data);
    await recordRequestAudit(db, request, {
      action: 'settings.smtp.update',
      targetOrganizationId: SITE_ADMIN_ORG_ID,
      resourceType: 'settings',
      resourceId: 'smtp',
      metadata: { enabled: saved.enabled, host: saved.host, port: saved.port, from_email: saved.from_email },
    });
    return saved;
  });

  fastify.post('/smtp/test', async (request, reply) => {
    const body = (request.body ?? {}) as { to?: string };
    const result = await testSmtpConnection(db, body.to);
    if (!result.ok) {
      return reply.status(400).send(result);
    }
    return result;
  });

  // ─── Transform Sandbox Settings & VM Pool Stats ───────
  fastify.get('/transform-settings', async () => ({
    settings: getTransformSandboxConfig(),
    pool_stats: getTransformPoolStats(),
  }));

  fastify.put('/transform-settings', async (request, reply) => {
    const parsed = updateTransformSettingsSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const saved = await saveTransformSandboxConfig(db, parsed.data);
    await recordRequestAudit(db, request, {
      action: 'settings.transform.update',
      targetOrganizationId: SITE_ADMIN_ORG_ID,
      resourceType: 'settings',
      resourceId: 'transform',
      metadata: saved as unknown as Record<string, unknown>,
    });
    return { settings: saved, pool_stats: getTransformPoolStats() };
  });
};
