import { nanoid } from 'nanoid';
import type { Pool, PoolClient } from 'pg';

export const SITE_ADMIN_ORG_ID = 'org_site_admin';
export const SITE_ADMIN_ORG_SLUG = 'site-admin';
export const SITE_ADMIN_DOMAIN_ID = 'site-admin';
export const DEFAULT_ORG_ID = 'org_default';
export const DEFAULT_ORG_SLUG = 'default';
export const ORG_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,47}$/;

export type SiteAdminRole = 'super_admin' | 'admin' | 'support';
export type OrgMemberRole = 'admin' | 'operator';
export type OrganizationRole = SiteAdminRole | OrgMemberRole;
export type OrganizationStatus = 'active' | 'suspended';
export type TransformSandboxMode = 'disabled' | 'vm' | 'vm-pool' | 'isolated';

export const SITE_ADMIN_ROLES: readonly SiteAdminRole[] = ['super_admin', 'admin', 'support'];
export const STANDARD_ORG_ROLES: readonly OrgMemberRole[] = ['admin', 'operator'];
export const ALL_ORG_ROLES: readonly OrganizationRole[] = ['super_admin', 'admin', 'support', 'operator'];

export interface Organization {
  id: string;
  slug: string;
  name: string;
  domain_id: string;
  is_site_admin: boolean;
  status: OrganizationStatus;
  transform_mode: TransformSandboxMode | null;
  created_at: string;
  updated_at: string;
}

export interface OrganizationMembershipSummary {
  organization_id: string;
  organization_slug: string;
  organization_name: string;
  organization_domain_id: string;
  is_site_admin: boolean;
  status: OrganizationStatus;
  role: OrganizationRole;
}

export interface OrganizationDbRow {
  id: string;
  slug: string;
  name: string;
  domain_id: string;
  is_site_admin: number;
  status: string;
  transform_mode: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

type Queryable = Pool | PoolClient;

export function isSiteAdminRole(role: string): role is SiteAdminRole {
  return role === 'super_admin' || role === 'admin' || role === 'support';
}

export function isStandardOrgRole(role: string): role is OrgMemberRole {
  return role === 'admin' || role === 'operator';
}

export function isValidRoleForOrganization(role: string, isSiteAdmin: boolean): role is OrganizationRole {
  return isSiteAdmin ? isSiteAdminRole(role) : isStandardOrgRole(role);
}

export function serializeOrganization(row: OrganizationDbRow): Organization {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    domain_id: row.domain_id,
    is_site_admin: Number(row.is_site_admin) === 1,
    status: row.status === 'suspended' ? 'suspended' : 'active',
    transform_mode:
      row.transform_mode === 'disabled' ||
      row.transform_mode === 'vm' ||
      row.transform_mode === 'vm-pool' ||
      row.transform_mode === 'isolated'
        ? row.transform_mode
        : null,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

export function showImpersonationToOrganizations(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (
    env.HOOKRELAY_AUDIT_SHOW_IMPERSONATION_TO_ORGS ??
    env.HOOKRELAY_AUDIT_SHOW_IMPERSONATION_TO_TENANTS ??
    ''
  )
    .trim()
    .toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes';
}

export function generateOrganizationDomainId(slug?: string): string {
  const prefix = slug
    ? slug
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 20)
    : '';
  const suffix = nanoid(10).toLowerCase().replace(/[^a-z0-9]/g, 'x');
  return prefix ? `org_${prefix}_${suffix}` : `org_${suffix}`;
}

const orgCache = new Map<string, { org: Organization; expiresAt: number }>();
const ORG_CACHE_TTL_MS = 10_000;

export function invalidateOrganizationCache(): void {
  orgCache.clear();
}

export async function getOrganizationByIdOrSlug(
  db: Queryable,
  idOrSlug: string,
): Promise<Organization | null> {
  const key = idOrSlug.trim().toLowerCase();
  if (!key) return null;
  const cached = orgCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.org;
  }
  const res = await db.query<OrganizationDbRow>(
    `SELECT id, slug, name, domain_id, is_site_admin, status, transform_mode, created_at, updated_at
     FROM organizations
     WHERE LOWER(id) = $1 OR LOWER(slug) = $1
     LIMIT 1`,
    [key],
  );
  const row = res.rows[0];
  if (!row) return null;
  const org = serializeOrganization(row);
  const exp = Date.now() + ORG_CACHE_TTL_MS;
  orgCache.set(org.id.toLowerCase(), { org, expiresAt: exp });
  orgCache.set(org.slug.toLowerCase(), { org, expiresAt: exp });
  return org;
}

export async function getOrganizationByDomainId(
  db: Queryable,
  domainId: string,
): Promise<Organization | null> {
  const normalized = domainId.trim().toLowerCase();
  if (!normalized) return null;
  const res = await db.query<OrganizationDbRow>(
    `SELECT id, slug, name, domain_id, is_site_admin, status, transform_mode, created_at, updated_at
     FROM organizations
     WHERE LOWER(domain_id) = $1
     LIMIT 1`,
    [normalized],
  );
  return res.rows[0] ? serializeOrganization(res.rows[0]) : null;
}

export async function getUserOrganizationMemberships(
  db: Queryable,
  userId: string,
): Promise<OrganizationMembershipSummary[]> {
  const res = await db.query<{
    organization_id: string;
    organization_slug: string;
    organization_name: string;
    organization_domain_id: string;
    is_site_admin: number;
    status: string;
    role: OrganizationRole;
  }>(
    `SELECT m.organization_id,
            o.slug AS organization_slug,
            o.name AS organization_name,
            o.domain_id AS organization_domain_id,
            o.is_site_admin,
            o.status,
            m.role
     FROM organization_memberships m
     JOIN organizations o ON o.id = m.organization_id
     WHERE m.user_id = $1
     ORDER BY o.is_site_admin DESC, o.name ASC`,
    [userId],
  );
  return res.rows.map((row) => ({
    organization_id: row.organization_id,
    organization_slug: row.organization_slug,
    organization_name: row.organization_name,
    organization_domain_id: row.organization_domain_id,
    is_site_admin: Number(row.is_site_admin) === 1,
    status: row.status === 'suspended' ? 'suspended' : 'active',
    role: row.role,
  }));
}

export async function assertResourceInOrganization(
  db: Queryable,
  table: 'workspaces' | 'sources' | 'endpoints' | 'routers' | 'auth_tokens' | 'cron_jobs' | 'events',
  id: string,
  organizationId: string,
): Promise<boolean> {
  const res = await db.query(
    `SELECT 1 FROM ${table} WHERE id = $1 AND organization_id = $2 LIMIT 1`,
    [id, organizationId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function countRoleInOrganization(
  db: Queryable,
  organizationId: string,
  role: OrganizationRole,
  excludeUserId?: string,
): Promise<number> {
  const params: unknown[] = [organizationId, role];
  let sql = `SELECT COUNT(*)::int AS cnt
             FROM organization_memberships m
             JOIN users u ON u.id = m.user_id
             WHERE m.organization_id = $1 AND m.role = $2 AND u.active = 1`;
  if (excludeUserId) {
    params.push(excludeUserId);
    sql += ` AND m.user_id <> $3`;
  }
  const res = await db.query<{ cnt: number }>(sql, params);
  return Number(res.rows[0]?.cnt ?? 0);
}
