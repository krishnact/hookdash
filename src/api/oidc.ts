import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import * as oidc from 'openid-client';
import { z } from 'zod';
import {
  createDbSession,
  invalidateUserCountCache,
  setSessionCookie,
} from '../auth.js';
import {
  buildOidcCallbackUrl,
  discoverOidcConfig,
  OIDC_PASSWORD_SENTINEL,
  OIDC_PROVIDER_TYPES,
  OIDC_TX_COOKIE_NAME,
  OIDC_TX_TTL_MS,
  resolveRoleFromClaims,
  sanitizeOidcUsername,
  signOidcTx,
  verifyOidcTx,
  type OidcProviderRow,
} from '../oidc.js';

const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,39}$/;

const createProviderSchema = z.object({
  slug: z.string().trim().min(2).max(40).regex(SLUG_REGEX, 'Slug must be 2-40 lowercase letters, numbers, or hyphens'),
  name: z.string().trim().min(1, 'Display name is required').max(60),
  provider_type: z.enum(OIDC_PROVIDER_TYPES).default('oidc'),
  issuer_url: z.string().trim().url('Issuer URL must be a valid http(s) URL'),
  client_id: z.string().trim().min(1, 'Client ID is required').max(200),
  client_secret: z.string().max(500).optional().nullable(),
  scopes: z.string().trim().min(1).max(200).default('openid profile email'),
  default_role: z.enum(['operator', 'admin']).default('operator'),
  admin_claim: z.string().trim().max(200).optional().nullable(),
  admin_claim_value: z.string().trim().max(200).optional().nullable(),
  auto_create_users: z.boolean().default(true),
  enabled: z.boolean().default(true),
});

const updateProviderSchema = createProviderSchema.partial().omit({ slug: true });

function serializeAdminProvider(row: OidcProviderRow, callbackUrl: string) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    provider_type: row.provider_type,
    issuer_url: row.issuer_url,
    client_id: row.client_id,
    has_client_secret: Boolean(row.client_secret && row.client_secret.length > 0),
    scopes: row.scopes,
    default_role: row.default_role,
    admin_claim: row.admin_claim ?? null,
    admin_claim_value: row.admin_claim_value ?? null,
    auto_create_users: Number(row.auto_create_users) === 1,
    enabled: Number(row.enabled) === 1,
    callback_url: callbackUrl,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function isHttpsRequest(request: { headers: Record<string, unknown>; protocol: string }): boolean {
  const fwdProto = request.headers['x-forwarded-proto'];
  if (typeof fwdProto === 'string') {
    return fwdProto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return request.protocol === 'https';
}

function redirectWithError(reply: any, message: string) {
  return reply.redirect(`/?login_error=${encodeURIComponent(message)}`);
}

/**
 * Public OIDC routes (mounted at /api/auth/oidc).
 */
export const oidcPublicRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  // GET /api/auth/oidc/providers — list enabled providers for Login page buttons
  fastify.get('/providers', async () => {
    const res = await db.query<Pick<OidcProviderRow, 'id' | 'slug' | 'name' | 'provider_type'>>(
      `SELECT id, slug, name, provider_type
       FROM oidc_providers
       WHERE enabled = 1
       ORDER BY name ASC`,
    );
    return { providers: res.rows };
  });

  // GET /api/auth/oidc/:slug/start — initiate PKCE S256 Authorization Code flow
  fastify.get('/:slug/start', async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const res = await db.query<OidcProviderRow>(
      'SELECT * FROM oidc_providers WHERE slug = $1 AND enabled = 1',
      [slug],
    );
    const provider = res.rows[0];
    if (!provider) {
      return redirectWithError(reply, `SSO provider "${slug}" is not enabled.`);
    }

    try {
      const config = await discoverOidcConfig(provider);
      const codeVerifier = oidc.randomPKCECodeVerifier();
      const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const callbackUrl = buildOidcCallbackUrl(request, provider.slug);

      const authUrl = oidc.buildAuthorizationUrl(config, {
        redirect_uri: callbackUrl,
        scope: provider.scopes || 'openid profile email',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
        nonce,
      });

      const txCookie = signOidcTx({
        slug: provider.slug,
        state,
        nonce,
        code_verifier: codeVerifier,
        exp: Date.now() + OIDC_TX_TTL_MS,
      });

      reply.setCookie(OIDC_TX_COOKIE_NAME, txCookie, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: isHttpsRequest(request),
        maxAge: Math.floor(OIDC_TX_TTL_MS / 1000),
      });

      return reply.redirect(authUrl.href);
    } catch (err) {
      fastify.log.error(err, `[oidc] Failed to start flow for "${slug}"`);
      return redirectWithError(
        reply,
        `Could not reach SSO provider "${provider.name}". Check Issuer URL and discovery.`,
      );
    }
  });

  // GET /api/auth/oidc/:slug/callback — verify tokens, provision/link user, issue hr_session cookie
  fastify.get('/:slug/callback', async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const rawTx = (request as typeof request & { cookies?: Record<string, string | undefined> })
      .cookies?.[OIDC_TX_COOKIE_NAME];
    reply.clearCookie(OIDC_TX_COOKIE_NAME, { path: '/', httpOnly: true, sameSite: 'lax' });

    const tx = verifyOidcTx(rawTx);
    if (!tx || tx.slug !== slug) {
      return redirectWithError(reply, 'Invalid or expired SSO login session. Please try again.');
    }

    const res = await db.query<OidcProviderRow>(
      'SELECT * FROM oidc_providers WHERE slug = $1 AND enabled = 1',
      [slug],
    );
    const provider = res.rows[0];
    if (!provider) {
      return redirectWithError(reply, `SSO provider "${slug}" is no longer enabled.`);
    }

    try {
      const config = await discoverOidcConfig(provider);
      const callbackUrl = new URL(buildOidcCallbackUrl(request, provider.slug));
      const rawQuery = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : '';
      callbackUrl.search = rawQuery;

      const tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
        pkceCodeVerifier: tx.code_verifier,
        expectedState: tx.state,
        expectedNonce: tx.nonce,
        idTokenExpected: true,
      });

      const idClaims = (tokens.claims() ?? {}) as Record<string, unknown>;
      const subject = typeof idClaims.sub === 'string' ? idClaims.sub : '';
      if (!subject) {
        return redirectWithError(reply, 'Identity provider did not return a subject (sub) claim.');
      }

      // Fetch UserInfo (best-effort) so claims like groups/roles/email missing from ID token still work
      let mergedClaims: Record<string, unknown> = { ...idClaims };
      if (tokens.access_token) {
        try {
          const userInfo = await oidc.fetchUserInfo(config, tokens.access_token, subject);
          mergedClaims = { ...idClaims, ...(userInfo as Record<string, unknown>) };
        } catch {
          // Optional if provider puts everything in the ID token
        }
      }

      const email = typeof mergedClaims.email === 'string' ? mergedClaims.email : null;
      const displayName =
        typeof mergedClaims.name === 'string'
          ? mergedClaims.name.slice(0, 80)
          : email || subject;

      const mappedRole = resolveRoleFromClaims(
        mergedClaims,
        provider.default_role,
        provider.admin_claim,
        provider.admin_claim_value,
      );

      // Look up existing linked identity
      const idRes = await db.query<{ user_id: string; active: number; username: string }>(
        `SELECT ui.user_id, u.active, u.username
         FROM user_identities ui
         JOIN users u ON u.id = ui.user_id
         WHERE ui.provider_id = $1 AND ui.subject = $2`,
        [provider.id, subject],
      );

      let userId: string;
      if (idRes.rows[0]) {
        if (Number(idRes.rows[0].active) !== 1) {
          return redirectWithError(reply, 'Your account has been disabled by an administrator.');
        }
        userId = idRes.rows[0].user_id;

        // Upgrade legacy fallback usernames (sso-xxxxxx) to the user's email when available.
        let upgradedUsername: string | null = null;
        if (email && /^sso-[0-9a-f]{6}$/.test(idRes.rows[0].username)) {
          const candidate = sanitizeOidcUsername(email);
          const envUsername = (process.env.HOOKRELAY_USERNAME ?? '').trim().toLowerCase();
          if (candidate !== envUsername) {
            const check = await db.query('SELECT 1 FROM users WHERE username = $1 AND id <> $2', [candidate, userId]);
            if (check.rowCount === 0) upgradedUsername = candidate;
          }
        }

        // Keep membership role synced when an admin_claim mapping is configured
        if (provider.admin_claim && provider.admin_claim_value) {
          await db.query(
            `UPDATE users
             SET display_name = COALESCE($1, display_name),
                 email = COALESCE($2, email),
                 username = COALESCE($3, username),
                 last_login_at = NOW(),
                 updated_at = NOW()
             WHERE id = $4`,
            [displayName, email ? email.toLowerCase() : null, upgradedUsername, userId],
          );
          await db.query(
            `UPDATE organization_memberships SET role = $1, updated_at = NOW()
             WHERE user_id = $2 AND organization_id = 'org_default'`,
            [mappedRole === 'admin' ? 'admin' : 'operator', userId],
          );
        } else {
          await db.query(
            `UPDATE users
             SET email = COALESCE($1, email),
                 username = COALESCE($2, username),
                 last_login_at = NOW()
             WHERE id = $3`,
            [email ? email.toLowerCase() : null, upgradedUsername, userId],
          );
        }
      } else {
        if (Number(provider.auto_create_users) !== 1) {
          return redirectWithError(
            reply,
            'No local account is linked to this SSO identity. Ask the administrator to enable auto-provisioning.',
          );
        }

        const baseUsername = sanitizeOidcUsername(
          email ||
            (typeof mergedClaims.preferred_username === 'string'
              ? mergedClaims.preferred_username
              : `${provider.slug}-${subject.slice(0, 8)}`),
        );

        let finalUsername = baseUsername;
        const envUsername = (process.env.HOOKRELAY_USERNAME ?? '').trim().toLowerCase();
        for (let attempt = 0; attempt < 10; attempt++) {
          const check = await db.query('SELECT 1 FROM users WHERE username = $1', [finalUsername]);
          if (check.rowCount === 0 && finalUsername !== envUsername) break;
          finalUsername = `${baseUsername.slice(0, 190)}-${nanoid(4).toLowerCase()}`;
        }

        userId = `usr_${nanoid(12)}`;
        await db.query(
          `INSERT INTO users (id, username, email, display_name, password_hash, active, must_change_password, last_login_at)
           VALUES ($1, $2, $3, $4, $5, 1, 0, NOW())`,
          [userId, finalUsername, email ? email.toLowerCase() : null, displayName, OIDC_PASSWORD_SENTINEL],
        );
        await db.query(
          `INSERT INTO organization_memberships (organization_id, user_id, role)
           VALUES ('org_default', $1, $2)
           ON CONFLICT (organization_id, user_id) DO NOTHING`,
          [userId, mappedRole === 'admin' ? 'admin' : 'operator'],
        );
        await db.query(
          `INSERT INTO user_identities (id, user_id, provider_id, subject, email)
           VALUES ($1, $2, $3, $4, $5)`,
          [`uid_${nanoid(12)}`, userId, provider.id, subject, email],
        );
        invalidateUserCountCache();
      }

      const { token } = await createDbSession(db, userId);
      setSessionCookie(request, reply, token);
      return reply.redirect('/');
    } catch (err) {
      fastify.log.error(err, `[oidc] Callback failed for "${slug}"`);
      return redirectWithError(reply, `SSO login failed for "${provider.name}". Please try again.`);
    }
  });
};

/**
 * Env-admin-only OIDC provider configuration routes (mounted at /api/oidc-providers).
 */
export const oidcAdminRoutes: FastifyPluginAsync = async (fastify) => {
  const { db } = fastify;

  fastify.addHook('onRequest', async (request, reply) => {
    if (!request.authUser?.is_site_admin_org || (request.method !== 'GET' && request.method !== 'HEAD' && request.authUser.org_role === 'support')) {
      return reply.status(403).send({ error: 'Site Admin access required to manage SSO providers.' });
    }
  });

  // GET /api/oidc-providers
  fastify.get('/', async (request) => {
    const res = await db.query<OidcProviderRow>(
      'SELECT * FROM oidc_providers ORDER BY created_at DESC',
    );
    return {
      providers: res.rows.map((row) =>
        serializeAdminProvider(row, buildOidcCallbackUrl(request, row.slug)),
      ),
    };
  });

  // POST /api/oidc-providers
  fastify.post('/', async (request, reply) => {
    const parsed = createProviderSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }
    const d = parsed.data;
    const id = `oidc_${nanoid(10)}`;

    try {
      const res = await db.query<OidcProviderRow>(
        `INSERT INTO oidc_providers (
           id, slug, name, provider_type, issuer_url, client_id, client_secret,
           scopes, default_role, admin_claim, admin_claim_value, auto_create_users, enabled
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING *`,
        [
          id,
          d.slug,
          d.name,
          d.provider_type,
          d.issuer_url.replace(/\/+$/, ''),
          d.client_id,
          d.client_secret && d.client_secret.trim() ? d.client_secret.trim() : null,
          d.scopes,
          d.default_role,
          d.admin_claim || null,
          d.admin_claim_value || null,
          d.auto_create_users ? 1 : 0,
          d.enabled ? 1 : 0,
        ],
      );
      invalidateUserCountCache();
      const row = res.rows[0];
      return reply.status(201).send({
        provider: serializeAdminProvider(row, buildOidcCallbackUrl(request, row.slug)),
      });
    } catch (err: any) {
      if (err?.code === '23505') {
        return reply.status(409).send({ error: `Provider slug "${d.slug}" already exists.` });
      }
      throw err;
    }
  });

  // PUT /api/oidc-providers/:id
  fastify.put('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = updateProviderSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.errors.map((e) => e.message).join('; ') });
    }

    const existingRes = await db.query<OidcProviderRow>('SELECT * FROM oidc_providers WHERE id = $1', [id]);
    const current = existingRes.rows[0];
    if (!current) {
      return reply.status(404).send({ error: 'SSO provider not found.' });
    }

    const d = parsed.data;
    const clientSecret =
      d.client_secret === undefined
        ? current.client_secret
        : d.client_secret && d.client_secret.trim()
          ? d.client_secret.trim()
          : null;

    const res = await db.query<OidcProviderRow>(
      `UPDATE oidc_providers
       SET name = $1,
           provider_type = $2,
           issuer_url = $3,
           client_id = $4,
           client_secret = $5,
           scopes = $6,
           default_role = $7,
           admin_claim = $8,
           admin_claim_value = $9,
           auto_create_users = $10,
           enabled = $11,
           updated_at = NOW()
       WHERE id = $12
       RETURNING *`,
      [
        d.name ?? current.name,
        d.provider_type ?? current.provider_type,
        (d.issuer_url ?? current.issuer_url).replace(/\/+$/, ''),
        d.client_id ?? current.client_id,
        clientSecret,
        d.scopes ?? current.scopes,
        d.default_role ?? current.default_role,
        d.admin_claim !== undefined ? d.admin_claim || null : current.admin_claim,
        d.admin_claim_value !== undefined ? d.admin_claim_value || null : current.admin_claim_value,
        d.auto_create_users !== undefined ? (d.auto_create_users ? 1 : 0) : current.auto_create_users,
        d.enabled !== undefined ? (d.enabled ? 1 : 0) : current.enabled,
        id,
      ],
    );
    invalidateUserCountCache();
    const row = res.rows[0];
    return {
      provider: serializeAdminProvider(row, buildOidcCallbackUrl(request, row.slug)),
    };
  });

  // DELETE /api/oidc-providers/:id
  fastify.delete('/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await db.query('DELETE FROM oidc_providers WHERE id = $1 RETURNING id', [id]);
    if ((res.rowCount ?? 0) === 0) {
      return reply.status(404).send({ error: 'SSO provider not found.' });
    }
    invalidateUserCountCache();
    return { ok: true };
  });

  // POST /api/oidc-providers/:id/test — verify live OIDC Discovery endpoint
  fastify.post('/:id/test', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await db.query<OidcProviderRow>('SELECT * FROM oidc_providers WHERE id = $1', [id]);
    const provider = res.rows[0];
    if (!provider) {
      return reply.status(404).send({ error: 'SSO provider not found.' });
    }

    const start = performance.now();
    try {
      const config = await discoverOidcConfig(provider);
      const meta = config.serverMetadata();
      return {
        ok: true,
        latency_ms: Math.round(performance.now() - start),
        issuer: meta.issuer,
        authorization_endpoint: meta.authorization_endpoint ?? null,
        token_endpoint: meta.token_endpoint ?? null,
        userinfo_endpoint: meta.userinfo_endpoint ?? null,
      };
    } catch (err: any) {
      return reply.status(502).send({
        ok: false,
        latency_ms: Math.round(performance.now() - start),
        error: err?.message || 'OIDC discovery failed.',
      });
    }
  });
};
