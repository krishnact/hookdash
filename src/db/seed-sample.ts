import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { hashPassword } from '../auth.js';
import { ensureDefaultRouter } from '../default-router.js';
import { SITE_ADMIN_ORG_ID } from '../organizations.js';

const SAMPLE_PASSWORD = process.env.HOOKRELAY_SAMPLE_PASSWORD || 'ChangeMe123!';

/**
 * Idempotently seed sample organizations, users, workspaces, a common-pool source,
 * direct sources, endpoints, routers, and pool subscriptions for fresh testing.
 */
export async function seedSampleOrganizations(db: Pool): Promise<void> {
  const passwordHash = await hashPassword(SAMPLE_PASSWORD);

  // 1. Sample Organizations
  await db.query(`
    INSERT INTO organizations (id, slug, name, domain_id, is_site_admin, status, transform_mode)
    VALUES
      ('org_acme', 'acme', 'Acme Corp', 'acme', 0, 'active', 'vm-pool'),
      ('org_beta', 'beta', 'Beta Labs', 'beta', 0, 'active', 'vm-pool')
    ON CONFLICT (id) DO NOTHING
  `);

  // 2. Sample Workspaces (multiple inside Acme to demonstrate house-cleaning + cross-workspace reuse)
  await db.query(`
    INSERT INTO workspaces (id, organization_id, slug, name, description, is_default)
    VALUES
      ('ws_acme_default', 'org_acme', 'default', 'Default', 'Primary Acme workspace.', 1),
      ('ws_acme_billing', 'org_acme', 'billing', 'Billing', 'Acme billing & finance endpoints.', 0),
      ('ws_beta_default', 'org_beta', 'default', 'Default', 'Primary Beta workspace.', 1)
    ON CONFLICT (id) DO NOTHING
  `);

  await ensureDefaultRouter(db, 'ws_acme_default', 'org_acme');
  await ensureDefaultRouter(db, 'ws_acme_billing', 'org_acme');
  await ensureDefaultRouter(db, 'ws_beta_default', 'org_beta');

  // 3. Sample Users & Memberships
  const users: Array<{
    id: string;
    username: string;
    email: string;
    display_name: string;
    org_id: string;
    role: 'super_admin' | 'admin' | 'support' | 'operator';
  }> = [
    {
      id: 'usr_sample_sa_admin',
      username: 'siteadmin',
      email: 'siteadmin@example.test',
      display_name: 'Site Admin',
      org_id: SITE_ADMIN_ORG_ID,
      role: 'admin',
    },
    {
      id: 'usr_sample_sa_support',
      username: 'support',
      email: 'support@example.test',
      display_name: 'Support Agent',
      org_id: SITE_ADMIN_ORG_ID,
      role: 'support',
    },
    {
      id: 'usr_sample_acme_admin',
      username: 'acme_admin',
      email: 'admin@acme.test',
      display_name: 'Acme Admin',
      org_id: 'org_acme',
      role: 'admin',
    },
    {
      id: 'usr_sample_acme_op',
      username: 'acme_op',
      email: 'operator@acme.test',
      display_name: 'Acme Operator',
      org_id: 'org_acme',
      role: 'operator',
    },
    {
      id: 'usr_sample_beta_admin',
      username: 'beta_admin',
      email: 'admin@beta.test',
      display_name: 'Beta Admin',
      org_id: 'org_beta',
      role: 'admin',
    },
  ];

  for (const u of users) {
    await db.query(
      `INSERT INTO users (id, username, email, display_name, password_hash, active, must_change_password)
       VALUES ($1, $2, $3, $4, $5, 1, 0)
       ON CONFLICT (id) DO NOTHING`,
      [u.id, u.username, u.email, u.display_name, passwordHash],
    );
    await db.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (organization_id, user_id) DO NOTHING`,
      [u.org_id, u.id, u.role],
    );
  }

  // 4. Common Pool Source (owned by Site Admin org; ingest at /webhook/pool/orders-pool?domain_id=acme)
  await db.query(`
    INSERT INTO sources (id, organization_id, workspace_id, name, notes, provider, visibility, signing_secret, active)
    VALUES (
      'src_pool_orders',
      'org_site_admin',
      'ws_site_admin',
      'orders-pool',
      'Shared upstream orders feed routed by domain_id + event_type.',
      'generic',
      'pool',
      'whsec_sample_orders_pool',
      1
    )
    ON CONFLICT (id) DO NOTHING
  `);

  // 5. Direct Organization Sources (same slug/name allowed in different orgs without collision)
  await db.query(`
    INSERT INTO sources (id, organization_id, workspace_id, name, notes, provider, visibility, signing_secret, active)
    VALUES
      ('src_acme_stripe', 'org_acme', 'ws_acme_default', 'stripe', 'Acme Stripe events (/webhook/acme/default/stripe).', 'stripe', 'organization', 'whsec_sample_acme_stripe', 1),
      ('src_beta_stripe', 'org_beta', 'ws_beta_default', 'stripe', 'Beta Stripe events (/webhook/beta/default/stripe).', 'stripe', 'organization', 'whsec_sample_beta_stripe', 1)
    ON CONFLICT (id) DO NOTHING
  `);

  // 6. Endpoints (note: Acme & Beta both use event_type 'order.created' across workspaces without collision)
  await db.query(`
    INSERT INTO endpoints (id, organization_id, workspace_id, url, name, notes, http_method, event_type, active)
    VALUES
      ('ep_acme_orders', 'org_acme', 'ws_acme_default', 'https://httpbin.org/post?target=acme-orders', 'acme-orders', 'Primary Acme order receiver.', 'POST', 'order.created', 1),
      ('ep_acme_billing', 'org_acme', 'ws_acme_billing', 'https://httpbin.org/post?target=acme-billing', 'acme-billing', 'Secondary Acme billing receiver (separate workspace).', 'POST', 'order.created', 1),
      ('ep_beta_orders', 'org_beta', 'ws_beta_default', 'https://httpbin.org/post?target=beta-orders', 'beta-orders', 'Primary Beta order receiver.', 'POST', 'order.created', 1)
    ON CONFLICT (id) DO NOTHING
  `);

  // 7. Routers (Acme router demonstrates cross-workspace linking inside the same organization!)
  await db.query(`
    INSERT INTO routers (id, organization_id, workspace_id, name, notes, event_filter, transform_script, is_default, active)
    VALUES
      (
        'rtr_acme_orders',
        'org_acme',
        'ws_acme_default',
        'acme-orders-router',
        'Routes Acme Stripe events to both Acme default and billing workspaces.',
        '["order.*","payment_intent.*"]',
        'return { payload: { ...payload, routed_by: "acme-orders-router" } };',
        0,
        1
      ),
      (
        'rtr_beta_orders',
        'org_beta',
        'ws_beta_default',
        'beta-orders-router',
        'Routes Beta Stripe events strictly to Beta.',
        '["order.*","payment_intent.*"]',
        NULL,
        0,
        1
      )
    ON CONFLICT (id) DO NOTHING
  `);

  await db.query(`
    INSERT INTO router_sources (router_id, source_id)
    VALUES
      ('rtr_acme_orders', 'src_acme_stripe'),
      ('rtr_beta_orders', 'src_beta_stripe')
    ON CONFLICT DO NOTHING
  `);

  await db.query(`
    INSERT INTO router_endpoints (router_id, endpoint_id)
    VALUES
      ('rtr_acme_orders', 'ep_acme_orders'),
      ('rtr_acme_orders', 'ep_acme_billing'),
      ('rtr_beta_orders', 'ep_beta_orders')
    ON CONFLICT DO NOTHING
  `);

  // 8. Common Pool Subscriptions
  await db.query(`
    INSERT INTO organization_pool_subscriptions (id, organization_id, pool_source_id, event_type, endpoint_id, router_id, active)
    VALUES
      ('psub_acme_orders', 'org_acme', 'src_pool_orders', 'order.created', 'ep_acme_orders', 'rtr_acme_orders', 1),
      ('psub_acme_billing', 'org_acme', 'src_pool_orders', 'order.created', 'ep_acme_billing', 'rtr_acme_orders', 1),
      ('psub_beta_orders', 'org_beta', 'src_pool_orders', 'order.created', 'ep_beta_orders', 'rtr_beta_orders', 1)
    ON CONFLICT (id) DO NOTHING
  `);

  console.log(
    '[hookrelay] Sample organizations seeded (acme, beta) + common pool source "orders-pool". ' +
      `Sample users: siteadmin, support, acme_admin, acme_op, beta_admin (password: ${SAMPLE_PASSWORD}).`,
  );
}

// Allow direct execution: npm run seed:sample
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { closeDatabase, initDatabase } = await import('./connection.js');
  const pool = await initDatabase();
  try {
    await seedSampleOrganizations(pool);
  } finally {
    await closeDatabase();
  }
}
