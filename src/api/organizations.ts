import { randomBytes } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { sha256Hex } from '../auth.js';
import { recordRequestAudit } from '../audit.js';
import {
  countRoleInOrganization,
  getOrganizationByIdOrSlug,
  isValidRoleForOrganization,
  showImpersonationToOrganizations,
  type Organization,
} from '../organizations.js';
import { invalidateRouteCache } from '../routing.js';
import { getSmtpConfig, sendInvitationEmail } from '../smtp.js';

const updateOrgSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
});

const updateMemberRoleSchema = z.object({
  role: z.enum(['super_admin', 'admin', 'support', 'operator']),
});

const createInviteSchema = z.object({
  email: z.string().trim().email('A valid email address is required.').max(200),
  role: z.enum(['super_admin', 'admin', 'support', 'operator']),
  expires_in_hours: z.number().int().min(1).max(24 * 30).default(24 * 7),
});

const poolSubscriptionSchema = z.object({
  pool_source_id: z.string().trim().min(1),
  event_type: z.string().trim().min(1).max(200),
  endpoint_id: z.string().trim().min(1).nullable().optional(),
  router_id: z.string().trim().min(1).nullable().optional(),
  active: z.boolean().optional(),
});

function buildAcceptUrl(request: FastifyRequest, baseOverride: string, token: string): string {
  const base =
    baseOverride ||
    `${String(request.headers['x-forwarded-proto'] || request.protocol || 'http').split(',')[0].trim()}://${request.headers.host || 'localhost:3000'}`;
  return `${base.replace(/\/+$/, '')}/invite/${token}`;
}

async function resolveOrgAccess(
  db: any,
  request: FastifyRequest,
  reply: FastifyReply,
  orgIdParam: string,
  requireWrite: boolean,
): Promise<Organization | null> {
  const user = request.authUser;
  if (!user) {
    await reply.status(401).send({ error: 'Authentication required.' });
    return null;
  }

  const org = await getOrganizationByIdOrSlug(db, orgIdParam);
  if (!org) {
    await reply.status(404).send({ error: 'Organization not found.' });
    return null;
  }

  const isSiteAdmin = user.is_site_admin_org;
  const isMemberOfOrg = user.organization_id === org.id;

  if (!isSiteAdmin && !isMemberOfOrg) {
    await reply.status(403).send({ error: 'You do not have access to this organization.' });
    return null;
  }

  if (requireWrite) {
    if (isSiteAdmin) {
      if (user.org_role === 'support') {
        await reply.status(403).send({ error: 'Support role is read-only. Impersonate the organization to make changes.' });
        return null;
      }
      if (org.is_site_admin && user.org_role !== 'super_admin') {
        await reply.status(403).send({ error: 'Only a Site Admin Super Admin can modify Site Admin organization members or invitations.' });
        return null;
      }
    } else if (user.org_role !== 'admin') {
      await reply.status(403).send({ error: 'Organization admin role required.' });
      return null;
    }
  }

  return org;
}

export const organizationRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/organizations/:orgId
  fastify.get<{ Params: { orgId: string } }>('/:orgId', async (request, reply) => {
    const org = await resolveOrgAccess(db, request, reply, request.params.orgId, false);
    if (!org) return;
    return org;
  });

  // PUT /api/organizations/:orgId — org admin can update display name only (domain_id is Site Admin only).
  fastify.put<{ Params: { orgId: string } }>('/:orgId', async (request, reply) => {
    const org = await resolveOrgAccess(db, request, reply, request.params.orgId, true);
    if (!org) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    if ('domain_id' in body && !request.authUser?.is_site_admin_org) {
      return reply.status(403).send({ error: 'Domain ID can only be modified by Site Admin.' });
    }
    const parsed = updateOrgSchema.safeParse(body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    if (!parsed.data.name) {
      return org;
    }
    await db.query('UPDATE organizations SET name = $1, updated_at = NOW() WHERE id = $2', [
      parsed.data.name,
      org.id,
    ]);
    await recordRequestAudit(db, request, {
      action: 'organization.update',
      targetOrganizationId: org.id,
      resourceType: 'organization',
      resourceId: org.id,
      metadata: { name: parsed.data.name },
    });
    const updated = await getOrganizationByIdOrSlug(db, org.id);
    return updated ?? org;
  });

  // ─── Members ──────────────────────────────────────────
  fastify.get<{ Params: { orgId: string } }>('/:orgId/members', async (request, reply) => {
    const org = await resolveOrgAccess(db, request, reply, request.params.orgId, false);
    if (!org) return;
    const res = await db.query(
      `SELECT m.user_id, u.username, u.email, u.display_name, u.active, u.last_login_at,
              m.role, m.created_at, m.updated_at
       FROM organization_memberships m
       JOIN users u ON u.id = m.user_id
       WHERE m.organization_id = $1
       ORDER BY m.created_at ASC`,
      [org.id],
    );
    return {
      members: res.rows.map((r: any) => ({
        user_id: r.user_id,
        username: r.username,
        email: r.email ?? null,
        display_name: r.display_name ?? null,
        active: Number(r.active) === 1,
        role: r.role,
        last_login_at: r.last_login_at instanceof Date ? r.last_login_at.toISOString() : r.last_login_at ?? null,
        created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      })),
    };
  });

  fastify.put<{ Params: { orgId: string; userId: string } }>(
    '/:orgId/members/:userId',
    async (request, reply) => {
      const org = await resolveOrgAccess(db, request, reply, request.params.orgId, true);
      if (!org) return;
      const parsed = updateMemberRoleSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
      }
      if (!isValidRoleForOrganization(parsed.data.role, org.is_site_admin)) {
        return reply.status(400).send({
          error: org.is_site_admin
            ? 'Site Admin organization roles must be super_admin, admin, or support.'
            : 'Organization roles must be admin or operator.',
        });
      }

      const currentRes = await db.query<{ role: string }>(
        'SELECT role FROM organization_memberships WHERE organization_id = $1 AND user_id = $2',
        [org.id, request.params.userId],
      );
      const current = currentRes.rows[0];
      if (!current) {
        return reply.status(404).send({ error: 'Member not found in this organization.' });
      }

      if (org.is_site_admin && current.role === 'super_admin' && parsed.data.role !== 'super_admin') {
        const remaining = await countRoleInOrganization(db, org.id, 'super_admin', request.params.userId);
        if (remaining === 0) {
          return reply.status(400).send({ error: 'Cannot demote the last active Super Admin.' });
        }
      }
      if (!org.is_site_admin && current.role === 'admin' && parsed.data.role !== 'admin' && !request.authUser?.is_site_admin_org) {
        const remaining = await countRoleInOrganization(db, org.id, 'admin', request.params.userId);
        if (remaining === 0) {
          return reply.status(400).send({ error: 'Cannot demote the last active Organization Admin.' });
        }
      }

      await db.query(
        `UPDATE organization_memberships
         SET role = $1, updated_at = NOW()
         WHERE organization_id = $2 AND user_id = $3`,
        [parsed.data.role, org.id, request.params.userId],
      );
      await recordRequestAudit(db, request, {
        action: 'member.role_change',
        targetOrganizationId: org.id,
        resourceType: 'member',
        resourceId: request.params.userId,
        metadata: { from: current.role, to: parsed.data.role },
      });
      return { ok: true, user_id: request.params.userId, role: parsed.data.role };
    },
  );

  fastify.delete<{ Params: { orgId: string; userId: string } }>(
    '/:orgId/members/:userId',
    async (request, reply) => {
      const org = await resolveOrgAccess(db, request, reply, request.params.orgId, true);
      if (!org) return;

      const currentRes = await db.query<{ role: string }>(
        'SELECT role FROM organization_memberships WHERE organization_id = $1 AND user_id = $2',
        [org.id, request.params.userId],
      );
      const current = currentRes.rows[0];
      if (!current) {
        return reply.status(404).send({ error: 'Member not found in this organization.' });
      }

      if (org.is_site_admin && current.role === 'super_admin') {
        const remaining = await countRoleInOrganization(db, org.id, 'super_admin', request.params.userId);
        if (remaining === 0) {
          return reply.status(400).send({ error: 'Cannot remove the last active Super Admin.' });
        }
      }
      if (!org.is_site_admin && current.role === 'admin' && !request.authUser?.is_site_admin_org) {
        const remaining = await countRoleInOrganization(db, org.id, 'admin', request.params.userId);
        if (remaining === 0) {
          return reply.status(400).send({ error: 'Cannot remove the last active Organization Admin.' });
        }
      }

      await db.query(
        'DELETE FROM organization_memberships WHERE organization_id = $1 AND user_id = $2',
        [org.id, request.params.userId],
      );
      // Clear active sessions pointing at this org (and any impersonations if removed from site_admin).
      await db.query(
        `UPDATE user_sessions
         SET active_organization_id = CASE WHEN active_organization_id = $1 THEN NULL ELSE active_organization_id END,
             impersonated_organization_id = CASE WHEN $3 THEN NULL ELSE impersonated_organization_id END,
             impersonated_role = CASE WHEN $3 THEN NULL ELSE impersonated_role END,
             impersonation_expires_at = CASE WHEN $3 THEN NULL ELSE impersonation_expires_at END
         WHERE user_id = $2`,
        [org.id, request.params.userId, org.is_site_admin],
      );
      await recordRequestAudit(db, request, {
        action: 'member.remove',
        targetOrganizationId: org.id,
        resourceType: 'member',
        resourceId: request.params.userId,
        metadata: { role: current.role },
      });
      return { ok: true };
    },
  );

  // ─── Invitations ──────────────────────────────────────
  fastify.get<{ Params: { orgId: string } }>('/:orgId/invitations', async (request, reply) => {
    const org = await resolveOrgAccess(db, request, reply, request.params.orgId, false);
    if (!org) return;
    const res = await db.query(
      `SELECT i.id, i.email, i.role, i.status, i.email_sent_at, i.email_error,
              i.expires_at, i.revoked_at, i.accepted_at, i.created_at,
              inviter.username AS invited_by_username
       FROM organization_invitations i
       LEFT JOIN users inviter ON inviter.id = i.invited_by_user_id
       WHERE i.organization_id = $1
       ORDER BY i.created_at DESC`,
      [org.id],
    );
    return {
      invitations: res.rows.map((r: any) => ({
        ...r,
        status:
          r.status === 'pending' && new Date(r.expires_at).getTime() <= Date.now() ? 'expired' : r.status,
        email_sent_at: r.email_sent_at instanceof Date ? r.email_sent_at.toISOString() : r.email_sent_at ?? null,
        expires_at: r.expires_at instanceof Date ? r.expires_at.toISOString() : String(r.expires_at),
        revoked_at: r.revoked_at instanceof Date ? r.revoked_at.toISOString() : r.revoked_at ?? null,
        accepted_at: r.accepted_at instanceof Date ? r.accepted_at.toISOString() : r.accepted_at ?? null,
        created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      })),
    };
  });

  fastify.post<{ Params: { orgId: string } }>('/:orgId/invitations', async (request, reply) => {
    const org = await resolveOrgAccess(db, request, reply, request.params.orgId, true);
    if (!org) return;
    const parsed = createInviteSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    if (!isValidRoleForOrganization(parsed.data.role, org.is_site_admin)) {
      return reply.status(400).send({
        error: org.is_site_admin
          ? 'Site Admin invitations must use super_admin, admin, or support.'
          : 'Organization invitations must use admin or operator.',
      });
    }

    const email = parsed.data.email.toLowerCase();
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const id = `inv_${nanoid(12)}`;
    const expiresAt = new Date(Date.now() + parsed.data.expires_in_hours * 3600_000).toISOString();
    const invitedById =
      request.authUser && !request.authUser.is_env_admin && request.authUser.id !== 'anon'
        ? request.authUser.id
        : null;

    try {
      await db.query(
        `INSERT INTO organization_invitations (id, organization_id, email, role, token_hash, status, invited_by_user_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7::timestamptz)`,
        [id, org.id, email, parsed.data.role, tokenHash, invitedById, expiresAt],
      );
    } catch (err: any) {
      if (err?.code === '23505') {
        return reply.status(409).send({
          error: `A pending invitation already exists for "${email}" in this organization.`,
        });
      }
      throw err;
    }

    const smtp = await getSmtpConfig(db);
    const acceptUrl = buildAcceptUrl(request, smtp.config.app_base_url, rawToken);
    const emailResult = await sendInvitationEmail(db, {
      to: email,
      organizationName: org.name,
      role: parsed.data.role,
      acceptUrl,
      expiresAt,
      invitedBy: request.authUser?.display_name || request.authUser?.username || null,
    });
    if (emailResult.sent) {
      await db.query('UPDATE organization_invitations SET email_sent_at = NOW(), email_error = NULL WHERE id = $1', [id]);
    } else if (emailResult.error) {
      await db.query('UPDATE organization_invitations SET email_error = $1 WHERE id = $2', [emailResult.error, id]);
    }

    await recordRequestAudit(db, request, {
      action: 'invitation.create',
      targetOrganizationId: org.id,
      resourceType: 'invitation',
      resourceId: id,
      metadata: { email, role: parsed.data.role, email_sent: emailResult.sent },
    });

    return reply.status(201).send({
      invitation: {
        id,
        organization_id: org.id,
        email,
        role: parsed.data.role,
        status: 'pending',
        expires_at: expiresAt,
      },
      token: rawToken,
      accept_url: acceptUrl,
      email_sent: emailResult.sent,
      ...(emailResult.error ? { email_error: emailResult.error } : {}),
    });
  });

  fastify.post<{ Params: { orgId: string; inviteId: string } }>(
    '/:orgId/invitations/:inviteId/resend',
    async (request, reply) => {
      const org = await resolveOrgAccess(db, request, reply, request.params.orgId, true);
      if (!org) return;
      const existingRes = await db.query<{ id: string; email: string; role: string; status: string }>(
        'SELECT id, email, role, status FROM organization_invitations WHERE id = $1 AND organization_id = $2',
        [request.params.inviteId, org.id],
      );
      const invite = existingRes.rows[0];
      if (!invite) {
        return reply.status(404).send({ error: 'Invitation not found.' });
      }
      if (invite.status !== 'pending' && invite.status !== 'expired') {
        return reply.status(409).send({ error: `Cannot resend an invitation that is ${invite.status}.` });
      }

      const rawToken = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + 7 * 24 * 3600_000).toISOString();
      await db.query(
        `UPDATE organization_invitations
         SET token_hash = $1, status = 'pending', expires_at = $2::timestamptz, revoked_at = NULL
         WHERE id = $3`,
        [sha256Hex(rawToken), expiresAt, invite.id],
      );

      const smtp = await getSmtpConfig(db);
      const acceptUrl = buildAcceptUrl(request, smtp.config.app_base_url, rawToken);
      const emailResult = await sendInvitationEmail(db, {
        to: invite.email,
        organizationName: org.name,
        role: invite.role,
        acceptUrl,
        expiresAt,
        invitedBy: request.authUser?.display_name || request.authUser?.username || null,
      });
      if (emailResult.sent) {
        await db.query('UPDATE organization_invitations SET email_sent_at = NOW(), email_error = NULL WHERE id = $1', [invite.id]);
      } else if (emailResult.error) {
        await db.query('UPDATE organization_invitations SET email_error = $1 WHERE id = $2', [emailResult.error, invite.id]);
      }

      await recordRequestAudit(db, request, {
        action: 'invitation.resend',
        targetOrganizationId: org.id,
        resourceType: 'invitation',
        resourceId: invite.id,
        metadata: { email: invite.email, email_sent: emailResult.sent },
      });

      return {
        ok: true,
        token: rawToken,
        accept_url: acceptUrl,
        expires_at: expiresAt,
        email_sent: emailResult.sent,
        ...(emailResult.error ? { email_error: emailResult.error } : {}),
      };
    },
  );

  fastify.post<{ Params: { orgId: string; inviteId: string } }>(
    '/:orgId/invitations/:inviteId/revoke',
    async (request, reply) => {
      const org = await resolveOrgAccess(db, request, reply, request.params.orgId, true);
      if (!org) return;
      const res = await db.query<{ id: string; email: string }>(
        `UPDATE organization_invitations
         SET status = 'revoked', revoked_at = NOW()
         WHERE id = $1 AND organization_id = $2 AND status = 'pending'
         RETURNING id, email`,
        [request.params.inviteId, org.id],
      );
      if (!res.rows[0]) {
        return reply.status(404).send({ error: 'Pending invitation not found.' });
      }
      await recordRequestAudit(db, request, {
        action: 'invitation.revoke',
        targetOrganizationId: org.id,
        resourceType: 'invitation',
        resourceId: request.params.inviteId,
        metadata: { email: res.rows[0].email },
      });
      return { ok: true, id: res.rows[0].id, status: 'revoked' };
    },
  );

  // ─── Common Pool Subscriptions ────────────────────────
  fastify.get<{ Params: { orgId: string } }>('/:orgId/pool-subscriptions', async (request, reply) => {
    const org = await resolveOrgAccess(db, request, reply, request.params.orgId, false);
    if (!org) return;
    const [subsRes, sourcesRes] = await Promise.all([
      db.query(
        `SELECT ps.*, s.name AS pool_source_name, s.provider AS pool_source_provider,
                e.name AS endpoint_name, e.url AS endpoint_url, w.name AS endpoint_workspace_name
         FROM organization_pool_subscriptions ps
         JOIN sources s ON s.id = ps.pool_source_id
         LEFT JOIN endpoints e ON e.id = ps.endpoint_id
         LEFT JOIN workspaces w ON w.id = e.workspace_id
         WHERE ps.organization_id = $1
         ORDER BY ps.created_at DESC`,
        [org.id],
      ),
      db.query(
        `SELECT id, name, provider, notes, active
         FROM sources
         WHERE visibility = 'pool' AND active = 1
         ORDER BY name ASC`,
      ),
    ]);
    return {
      subscriptions: subsRes.rows,
      available_pool_sources: sourcesRes.rows,
    };
  });

  fastify.post<{ Params: { orgId: string } }>('/:orgId/pool-subscriptions', async (request, reply) => {
    const org = await resolveOrgAccess(db, request, reply, request.params.orgId, true);
    if (!org) return;
    const parsed = poolSubscriptionSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const poolSrc = await db.query(
      `SELECT id FROM sources WHERE id = $1 AND visibility = 'pool' LIMIT 1`,
      [parsed.data.pool_source_id],
    );
    if (!poolSrc.rows[0]) {
      return reply.status(400).send({ error: 'Selected source is not a common pool source.' });
    }
    if (parsed.data.endpoint_id) {
      const ep = await db.query(
        'SELECT id FROM endpoints WHERE id = $1 AND organization_id = $2 LIMIT 1',
        [parsed.data.endpoint_id, org.id],
      );
      if (!ep.rows[0]) {
        return reply.status(400).send({ error: 'Selected endpoint does not belong to this organization.' });
      }
    }
    if (parsed.data.router_id) {
      const rtr = await db.query(
        'SELECT id FROM routers WHERE id = $1 AND organization_id = $2 LIMIT 1',
        [parsed.data.router_id, org.id],
      );
      if (!rtr.rows[0]) {
        return reply.status(400).send({ error: 'Selected router does not belong to this organization.' });
      }
    }

    const id = `psub_${nanoid(12)}`;
    await db.query(
      `INSERT INTO organization_pool_subscriptions (id, organization_id, pool_source_id, event_type, endpoint_id, router_id, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        id,
        org.id,
        parsed.data.pool_source_id,
        parsed.data.event_type,
        parsed.data.endpoint_id ?? null,
        parsed.data.router_id ?? null,
        parsed.data.active === false ? 0 : 1,
      ],
    );
    await invalidateRouteCache(org.id);
    await recordRequestAudit(db, request, {
      action: 'pool.subscription.create',
      targetOrganizationId: org.id,
      resourceType: 'pool_subscription',
      resourceId: id,
      metadata: {
        pool_source_id: parsed.data.pool_source_id,
        event_type: parsed.data.event_type,
        endpoint_id: parsed.data.endpoint_id ?? null,
      },
    });
    return reply.status(201).send({
      id,
      organization_id: org.id,
      ...parsed.data,
      active: parsed.data.active !== false,
    });
  });

  fastify.delete<{ Params: { orgId: string; subId: string } }>(
    '/:orgId/pool-subscriptions/:subId',
    async (request, reply) => {
      const org = await resolveOrgAccess(db, request, reply, request.params.orgId, true);
      if (!org) return;
      const res = await db.query(
        'DELETE FROM organization_pool_subscriptions WHERE id = $1 AND organization_id = $2 RETURNING id',
        [request.params.subId, org.id],
      );
      if (!res.rows[0]) {
        return reply.status(404).send({ error: 'Pool subscription not found.' });
      }
      await invalidateRouteCache(org.id);
      await recordRequestAudit(db, request, {
        action: 'pool.subscription.delete',
        targetOrganizationId: org.id,
        resourceType: 'pool_subscription',
        resourceId: request.params.subId,
      });
      return { ok: true };
    },
  );

  // ─── Organization Audit Log (impersonation entries gated by ENV) ──────────
  fastify.get<{ Params: { orgId: string } }>('/:orgId/audit-logs', async (request, reply) => {
    const org = await resolveOrgAccess(db, request, reply, request.params.orgId, false);
    if (!org) return;
    if (!request.authUser?.is_site_admin_org && request.authUser?.org_role !== 'admin') {
      return reply.status(403).send({ error: 'Organization admin role required to view audit logs.' });
    }
    const query = (request.query ?? {}) as { limit?: string };
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    const showImp = request.authUser?.is_site_admin_org || showImpersonationToOrganizations();
    const res = await db.query(
      `SELECT a.id, a.actor_user_id, u.username AS actor_username,
              a.impersonated_organization_id, a.impersonated_role,
              a.target_organization_id, a.action, a.resource_type, a.resource_id,
              a.metadata, a.ip, a.created_at
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
       WHERE a.target_organization_id = $1
         ${showImp ? '' : "AND a.impersonated_organization_id IS NULL AND a.action NOT LIKE 'impersonation.%'"}
       ORDER BY a.created_at DESC
       LIMIT $2`,
      [org.id, limit],
    );
    return {
      logs: res.rows.map((r: any) => ({
        ...r,
        metadata: r.metadata ? JSON.parse(r.metadata) : null,
        created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      })),
      impersonation_visible: showImp,
    };
  });
};
