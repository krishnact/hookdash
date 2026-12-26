# Users, Roles & SSO / OpenID Connect (Zitadel & Others)

[Docs home](./README.md) · [Architecture](./architecture.md) · [Back to README](../README.md) · [Security](./security.md) · [Configuration](./configuration.md) · [API Reference](./api-reference.md)

hookrelay supports **three layers of authentication** working together through `HttpOnly` session cookies (`hr_session`) and optional HTTP Basic Auth for CLI/API scripts:

1. **Environment super-admin** (`HOOKRELAY_USERNAME` / `HOOKRELAY_PASSWORD` in `.env`) — **the only principal allowed to create/manage local users and SSO providers**.
2. **Local PostgreSQL-backed users** — hashed with **`bcryptjs`** (cost `12`), two roles (`operator` and `admin`), self-service password change, per-user saved filters, and CLI password reset script.
3. **OpenID Connect (OIDC) SSO providers** — powered by the OpenID Certified™ **`openid-client` v6** library (Authorization Code + **PKCE `S256`**), supporting **Zitadel**, **Authentik**, **Keycloak**, **Google**, **Microsoft Entra ID**, **Okta**, **Auth0**, **GitLab**, and any generic OIDC provider.

> **Default configuration note:** No local users and **no SSO providers are pre-configured by default**. Sign in using `HOOKRELAY_USERNAME` / `HOOKRELAY_PASSWORD` (or a Site Admin `super_admin` / `admin`) and add local users under **Site Admin → Global Users** (`/site-admin/users`) or SSO providers under **Platform Settings → SSO / OIDC** (`/platform/sso`). Runtime limits in `.env` (`SPOOL_*`, `SHUTDOWN_*`, `ALLOW_WEBHOOK_LOOPS`, `HOOKRELAY_METRICS_PUBLIC`) are **starting defaults only** and can be overridden live in **Platform Settings → Limits** (`/platform/limits`). Prometheus scraping uses `HOOKRELAY_METRICS_API_KEY`, not dashboard login.

---

## Roles & Permissions Matrix

| Action | Env Admin (`HOOKRELAY_USERNAME`) | DB User (`admin`) | DB User (`operator`) |
| --- | :---: | :---: | :---: |
| View Events, Analytics, Sources, Routers, Endpoints, Diagnostics, Settings | ✅ | ✅ | ✅ |
| Manage own Saved Event Log Filters | ✅ | ✅ | ✅ |
| Change own password | Via `.env` | Local users only | Local users only |
| Replay events, Bulk Retry / Cancel, Test endpoint, Transform preview | ✅ | ✅ | ✅ |
| Create/edit/delete **unlocked** Sources & Endpoints | ✅ | ✅ | ✅ |
| Create/edit/delete **unlocked** Routers | ✅ | ✅ | ❌ (`403`) |
| Modify/delete a **locked** Source, Router, or Endpoint | ❌ (`423` until unlocked) | ❌ (`423` until unlocked) | ❌ (`423` until unlocked) |
| **Lock** or **temporarily unlock** (e.g. 4h) Sources, Routers & Endpoints | ✅ | ✅ | ❌ (`403`) |
| Auth Tokens, Cron Jobs, Settings, Limits, Retention, Backup/Restore, Drain, Spool cleanup | ✅ | ✅ | ❌ (`403`) |
| Secrets-bearing exports/imports (`/sources/export`, `/routers/export`, `/endpoints/export`, `/backup/export`) | ✅ | ✅ | ❌ (`403`) |
| Prometheus `/metrics` | Metrics API key | Metrics API key | Metrics API key |
| Create/edit/disable/delete **Local Users** (`/api/users*`) | **✅ (exclusive)** | ❌ (`403`) | ❌ (`403`) |
| Create/edit/delete/test **SSO / OIDC Providers** (`/api/oidc-providers*`) | **✅ (exclusive)** | ❌ (`403`) | ❌ (`403`) |

> **Artifact Locking:** Admins can lock any critical Source, Router, or Endpoint to prevent accidental edits or deletions. While locked, **no one — not even admins — can edit or delete it (`HTTP 423 Locked`)**. Admins can temporarily unlock it (default **4 hours**, range `0.25–168` hours), after which it automatically re-locks.

> **Zero-config local dev:** If `HOOKRELAY_USERNAME`/`HOOKRELAY_PASSWORD` are unset **and** there are no DB users and no enabled OIDC providers, authentication stays disabled. As soon as any of the three is configured, login is enforced automatically.

---

## Integrating with Zitadel (Step-by-Step)

hookrelay includes a built-in **Zitadel** preset supporting both **Public PKCE** (recommended, no secret to rotate) and **Confidential (Client Secret)** web apps, plus Zitadel's `urn:zitadel:iam:org:project:roles` object-map claim out of the box.

### Step 1: Create the Project & Roles in Zitadel

1. Open your **Zitadel Console** → **Projects** → **Create New Project** (e.g. `hookrelay`).
2. Inside the project, open **Roles** → **New** and add:
   - Role key: `hookrelay-admin` *(Display name: `HookRelay Admin`)*
   - Role key: `hookrelay-view` *(Display name: `HookRelay Viewer` — optional; unmatched users get `Default Role`)*
3. In the project's **General / Settings**, enable **"Assert Roles on Authentication"** (so Zitadel includes `urn:zitadel:iam:org:project:roles` in the ID Token and UserInfo response).
4. Grant your user(s) the `hookrelay-admin` role under **Authorizations → New**.

### Step 2: Create the Web Application in Zitadel

1. Inside the `hookrelay` project, click **Applications → New**.
2. **Name:** `hookrelay-dashboard`
3. **Type:** **Web**
4. **Authentication Method:**
   - **PKCE** *(recommended — no client secret required)*, **or**
   - **Basic** *(confidential client — copy the generated Client Secret)*
5. **Redirect URIs:** Add the exact hookrelay callback URL:
   ```text
   https://hookrelay.example.com/api/auth/oidc/zitadel/callback
   ```
   *(For local/LAN testing without TLS, use e.g. `http://10.44.4.150:9090/api/auth/oidc/zitadel/callback` and enable **Dev Mode** in Zitadel.)*
6. **Grant Types:** `Authorization Code` (keep `PKCE` enabled).
7. **Token Settings:** Enable **"User roles inside ID Token"** (recommended — UserInfo is also queried as fallback).
8. Copy the **Client ID** (and **Client Secret** if using `Basic` auth).

### Step 3: Add Zitadel in HookRelay

1. Sign in to HookRelay as your env-defined admin (`HOOKRELAY_USERNAME`).
2. Go to **Platform Settings → SSO / OIDC** (`/platform/sso`) and click **+ Add Provider**.
3. Select preset **Zitadel** and fill in:

| Field | Example Value |
| --- | --- |
| **Button Display Name** | `Zitadel` |
| **URL Slug** | `zitadel` *(must match your Redirect URI)* |
| **Issuer URL** | `https://auth.example.com` *(your Zitadel instance root URL — no trailing `/oauth/v2/...`)* |
| **Client ID** | `<your Zitadel Client ID>` |
| **Client Secret** | *(leave blank for PKCE app, or paste secret for confidential `Basic` app)* |
| **Scopes** | `openid profile email urn:zitadel:iam:org:project:roles` |
| **Default Role** | `operator` *(least-privilege default for anyone without the admin role)* |
| **Admin Claim Name** | `urn:zitadel:iam:org:project:roles` |
| **Admin Claim Value** | `hookrelay-admin` |
| **Auto-create local user accounts** | Checked *(provisions a linked `users` row automatically on first login)* |
| **Enabled** | Checked |

4. Click **Add Provider**, then click **Test** in the table to verify live OIDC Discovery (`/.well-known/openid-configuration`).
5. Sign out — the Login page now displays **Sign in with Zitadel**.

### Common Zitadel Troubleshooting

- **`redirect_uri mismatch`:** Ensure the callback URI registered in Zitadel matches the exact scheme/host/port shown in **Platform Settings → SSO / OIDC** (behind Caddy/Dokploy, verify your proxy forwards `X-Forwarded-Proto: https` and `X-Forwarded-Host`).
- **Admin user signs in as `view` instead of `admin`:**
  1. Confirm the Zitadel project has **"Assert Roles on Authentication"** enabled.
  2. Confirm **Scopes** includes `urn:zitadel:iam:org:project:roles`.
  3. Confirm **Admin Claim Value** matches the exact **Role Key** (`hookrelay-admin`), not the display name.
  4. Users are re-evaluated on every SSO login — sign out and back in after updating roles.
- **Discovery fails over `http://` LAN/dev:** `hookrelay` automatically allows `http://` discovery when the Issuer URL explicitly starts with `http://`, while enforcing HTTPS for `https://` issuers.

---

## Configuration Examples for Other Popular Providers

All providers are added in **Platform Settings → SSO / OIDC → + Add Provider**. Callback URI is always:

```text
https://<your-hookrelay-host>/api/auth/oidc/<slug>/callback
```

| Provider | Issuer URL Example | Default Scopes | Admin Claim Name | Admin Claim Value Example |
| --- | --- | --- | --- | --- |
| **Authentik** | `https://authentik.example.com/application/o/hookrelay/` | `openid profile email` | `groups` | `hookrelay-admins` |
| **Keycloak** | `https://keycloak.example.com/realms/main` | `openid profile email` | `realm_access.roles` | `hookrelay-admin` |
| **Google** | `https://accounts.google.com` | `openid profile email` | `hd` *(optional Workspace domain)* | `example.com` |
| **Microsoft Entra ID** | `https://login.microsoftonline.com/<TENANT_ID>/v2.0` | `openid profile email` | `roles` | `hookrelay.admin` |
| **Okta** | `https://your-org.okta.com/oauth2/default` | `openid profile email` | `groups` | `hookrelay-admin` |
| **Auth0** | `https://your-tenant.us.auth0.com/` | `openid profile email` | `https://hookrelay.example.com/roles` | `admin` |
| **GitLab** | `https://gitlab.com` | `openid profile email` | `groups` | `your-org/admins` |
| **Authelia / Pocket ID / Generic OIDC** | `https://auth.example.com` | `openid profile email` | `groups` | `admin` |

> **How role claim matching works:** hookrelay matches literal claim keys first (required for Zitadel URNs containing `:` and `.`), then nested dotted paths (`realm_access.roles`). Values may be a **plain string**, an **array of strings**, or a **Zitadel-style object map** (matching keys).

---

## Local Users & Password Reset CLI

### Manage Users in the UI
Sign in as `HOOKRELAY_USERNAME` (or Site Admin `super_admin`) → **Site Admin → Global Users** (`/site-admin/users`):
- Create `view` or `admin` accounts (min 8-character password, optionally require change on first login).
- Toggle **Active / Disabled** (disabling immediately revokes all active sessions).
- Click **Reset PW** to set a new password and revoke all active sessions.
- Delete a user (cascades sessions and deletes that user's saved filters).

> **Multi-organization note:** **Site Admin → Global Users** adds accounts to `org_default`. To create an organization and assign its first admin (or add members to a specific organization), use `scripts/create-org-admin.mjs` or send an invitation via **Settings → Organization → Invitations** (see [Creating Organizations & Users](./multi-organization.md#creating-organizations--users-members)). To add a user to the **Site Admin** organization or reset their password, use `scripts/set-site-admin.mjs` (see [Adding Users to the Site Admin Organization](./multi-organization.md#adding-users-to-the-site-admin-organization)).

### Self-Service Password Change
Logged-in local users click their username in the bottom-left sidebar (or go to **Settings → Account** `/settings/account`) to change their password. Changing a password immediately revokes all other active sessions.

SSO accounts sign in through the identity provider, so **Settings → Account** shows that the password is managed in the IdP (Zitadel, Authentik, and others) and hides the local password form. The env admin password is changed via `HOOKRELAY_PASSWORD` in `.env`.

### Reset a Forgotten Password via CLI

```bash
# Inside Docker Compose (interactive masked prompt)
docker compose exec hookrelay node scripts/reset-password.mjs --username alice

# Standalone / bare-metal
npm run user:reset-password -- --username alice

# Non-interactive with unlock + force change on next login
NEW_PASSWORD="strong-new-password" node scripts/reset-password.mjs \
  --username alice \
  --unlock \
  --must-change
```

---

## Reverse Proxy & Multi-Replica Notes

- **Caddy / Traefik / Dokploy:** hookrelay reads `X-Forwarded-Proto` and `X-Forwarded-Host` to build the exact `https://` redirect URI and mark session cookies `Secure`.
- **Optional `OIDC_STATE_SECRET`:** Short-lived (`10 min`) OIDC PKCE transaction cookies (`hr_oidc_tx`) are HMAC-signed using `HOOKRELAY_PASSWORD` by default. If you run multiple API replicas *without* `HOOKRELAY_PASSWORD` set, set a shared random `OIDC_STATE_SECRET` in `.env` across all replicas so callbacks hitting another replica validate cleanly.
- **Session cookie invalidation:** Rotating `HOOKRELAY_PASSWORD` and restarting immediately invalidates all existing env-admin sessions.
