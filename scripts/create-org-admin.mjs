#!/usr/bin/env node
/**
 * Idempotently create an Organization (with default workspace & default router)
 * and create or link an Admin (or Operator) user inside that organization.
 *
 * Usage:
 *   node scripts/create-org-admin.mjs --slug acme --name "Acme Corp" --username acme_admin
 *   node scripts/create-org-admin.mjs --slug acme --name "Acme Corp" --domain-id acme \
 *     --username acme_admin --email admin@acme.com --display-name "Acme Admin" --password "strong-password"
 *   ADMIN_PASSWORD="strong-password" node scripts/create-org-admin.mjs --slug acme --username acme_admin
 *
 * Inside Docker Compose:
 *   docker compose exec hookrelay node scripts/create-org-admin.mjs \
 *     --slug acme --name "Acme Corp" --username acme_admin --email admin@acme.com
 *
 * If the organization already exists, the script reuses it and adds/updates the user's membership.
 * If the user already exists, the script keeps their existing password unless --reset-password is passed.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import readline from 'node:readline';
import bcrypt from 'bcryptjs';
import { customAlphabet, nanoid } from 'nanoid';
import pg from 'pg';

const generateShortDomainId = customAlphabet('abcdefghijklmnopqrstuvwxyz', 4);

const { Pool } = pg;
const BCRYPT_ROUNDS = 12;
const ORG_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]?$/;
const DOMAIN_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const USERNAME_REGEX = /^[a-z0-9][a-z0-9._@+-]{2,199}$/;
const STANDARD_ROLES = new Set(['admin', 'operator']);
const SITE_ADMIN_ROLES = new Set(['super_admin', 'admin', 'support']);

function loadEnvFile(filePath) {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function printHelp() {
  console.log(`Usage: node scripts/create-org-admin.mjs [options]

When run in an interactive terminal, any omitted options are prompted automatically.
Run with no flags for full interactive mode:
  node scripts/create-org-admin.mjs

Organization options:
  --slug <slug>             Organization slug (lowercase alphanumeric & hyphens)
  --name <name>             Organization display name (defaults to slug when creating)
  --domain-id <id>          Routing domain_id (defaults to random 4 lowercase letters; unique)
  --transform-mode <mode>   Optional override: disabled | vm | vm-pool | isolated

User & membership options:
  -u, --username <name>     Username to create or link (defaults to --email if omitted; 3-200 chars)
  -e, --email <email>       Email address (optional)
  --display-name <name>     User display name (optional)
  -r, --role <role>         Role in org (default: admin; operator allowed, or super_admin/admin/support for site-admin)
  -p, --password <pass>     Password for new user (or ADMIN_PASSWORD env var; prompts if omitted)
  --reset-password          If user already exists, also replace their password & revoke sessions
  --must-change             Force user to change password on next login

Connection:
  -d, --db <url>            PostgreSQL connection URL (defaults to DATABASE_URL)
  -h, --help                Show this help`);
}

function parseArgs(argv) {
  const args = {
    slug: '',
    name: '',
    domainId: '',
    transformMode: '',
    username: '',
    email: '',
    displayName: '',
    role: '',
    password: '',
    dbUrl: '',
    resetPassword: false,
    mustChange: false,
    hasEmail: false,
    hasUsername: false,
    hasName: false,
    hasDomainId: false,
    hasTransformMode: false,
    hasDisplayName: false,
    hasRole: false,
    hasResetPassword: false,
    hasMustChange: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--slug' && argv[i + 1]) {
      args.slug = argv[++i];
    } else if (a === '--name' && argv[i + 1]) {
      args.name = argv[++i];
      args.hasName = true;
    } else if (a === '--domain-id' && argv[i + 1]) {
      args.domainId = argv[++i];
      args.hasDomainId = true;
    } else if (a === '--transform-mode' && argv[i + 1]) {
      args.transformMode = argv[++i];
      args.hasTransformMode = true;
    } else if ((a === '--username' || a === '-u') && argv[i + 1]) {
      args.username = argv[++i];
      args.hasUsername = true;
    } else if ((a === '--email' || a === '-e') && argv[i + 1]) {
      args.email = argv[++i];
      args.hasEmail = true;
    } else if (a === '--display-name' && argv[i + 1]) {
      args.displayName = argv[++i];
      args.hasDisplayName = true;
    } else if ((a === '--role' || a === '-r') && argv[i + 1]) {
      args.role = argv[++i];
      args.hasRole = true;
    } else if ((a === '--password' || a === '-p') && argv[i + 1]) {
      args.password = argv[++i];
    } else if ((a === '--db' || a === '-d') && argv[i + 1]) {
      args.dbUrl = argv[++i];
    } else if (a === '--reset-password') {
      args.resetPassword = true;
      args.hasResetPassword = true;
    } else if (a === '--must-change') {
      args.mustChange = true;
      args.hasMustChange = true;
    } else if (a === '--help' || a === '-h') {
      printHelp();
      process.exit(0);
    }
  }
  return args;
}

function promptLine(question, defaultValue = '') {
  return new Promise((resolvePrompt) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    const suffix = defaultValue ? ` [${defaultValue}]` : '';
    rl.question(`${question}${suffix}: `, (answer) => {
      rl.close();
      const trimmed = answer.trim();
      resolvePrompt(trimmed || defaultValue);
    });
  });
}

async function promptValidated(question, { defaultValue = '', required = false, validate }) {
  while (true) {
    const value = await promptLine(question, defaultValue);
    if (!value) {
      if (!required) return '';
      console.error('  This field is required.');
      continue;
    }
    const err = validate ? validate(value) : null;
    if (err) {
      console.error(`  ${err}`);
      continue;
    }
    return value;
  }
}

async function promptYesNo(question, defaultYes = false) {
  const hint = defaultYes ? 'Y/n' : 'y/N';
  while (true) {
    const answer = (await promptLine(`${question} (${hint})`)).toLowerCase();
    if (!answer) return defaultYes;
    if (answer === 'y' || answer === 'yes') return true;
    if (answer === 'n' || answer === 'no') return false;
    console.error('  Please answer y or n.');
  }
}

function promptHidden(question) {
  return new Promise((resolvePrompt) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    const origWrite = rl._writeToOutput;
    rl._writeToOutput = function (str) {
      if (str.includes('\n') || str.includes('\r')) {
        origWrite.call(rl, str);
      } else if (rl.line.length >= 0) {
        origWrite.call(rl, '*');
      }
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolvePrompt(answer);
    });
  });
}

async function resolvePassword(username, suppliedPassword) {
  if (suppliedPassword) {
    validatePassword(suppliedPassword);
    return suppliedPassword;
  }
  if (!process.stdin.isTTY) {
    throw new Error('Provide --password or set ADMIN_PASSWORD when running non-interactively.');
  }
  while (true) {
    const first = await promptHidden(`Password for "${username}" (min 8 chars): `);
    if (first.length < 8 || first.length > 128) {
      console.error('  Password must be between 8 and 128 characters.');
      continue;
    }
    const second = await promptHidden('Confirm password: ');
    if (first !== second) {
      console.error('  Passwords do not match. Please try again.');
      continue;
    }
    return first;
  }
}

function validatePassword(pw) {
  if (pw.length < 8 || pw.length > 128) {
    throw new Error('Password must be between 8 and 128 characters.');
  }
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_TRANSFORM_MODES = ['disabled', 'vm', 'vm-pool', 'isolated'];

async function main() {
  loadEnvFile(resolve(process.cwd(), '.env'));
  const args = parseArgs(process.argv.slice(2));
  const interactive = Boolean(process.stdin.isTTY);
  const envUsername = (process.env.HOOKRELAY_USERNAME ?? '').trim().toLowerCase();

  const dbUrl =
    args.dbUrl || process.env.DATABASE_URL || 'postgres://hookrelay:hookrelay@localhost:5432/hookrelay';
  const pool = new Pool({ connectionString: dbUrl, max: 1 });

  try {
    if (interactive) {
      console.log('HookRelay — Create Organization & User (interactive mode; press Ctrl+C to cancel)\n');
    }

    // ─── Organization inputs ─────────────────────────────
    let slug = args.slug.trim().toLowerCase();
    if (!slug) {
      if (!interactive) {
        console.error('Error: --slug is required (lowercase letters, numbers, and hyphens; max 48 chars).');
        process.exit(1);
      }
      slug = (
        await promptValidated('Organization slug (e.g. acme)', {
          required: true,
          validate: (v) =>
            ORG_SLUG_REGEX.test(v.toLowerCase())
              ? null
              : 'Use lowercase letters, numbers, and hyphens (max 48 chars).',
        })
      ).toLowerCase();
    } else if (!ORG_SLUG_REGEX.test(slug)) {
      console.error('Error: --slug must use lowercase letters, numbers, and hyphens (max 48 chars).');
      process.exit(1);
    }

    const existingOrgLookup = await pool.query(
      'SELECT id, slug, name, domain_id, is_site_admin, status FROM organizations WHERE LOWER(slug) = $1 LIMIT 1',
      [slug],
    );
    const existingOrg = existingOrgLookup.rows[0] ?? null;

    let orgName = args.name.trim();
    let domainId = args.domainId.trim().toLowerCase();
    let transformMode = args.transformMode.trim().toLowerCase() || null;

    if (existingOrg) {
      if (interactive) {
        console.log(`Found existing organization: ${existingOrg.name} (domain_id: ${existingOrg.domain_id})\n`);
      }
    } else {
      if (!args.hasName) {
        orgName = interactive ? await promptLine('Organization display name', slug) : slug;
      }
      if (!args.hasDomainId) {
        const defaultDomainId = generateShortDomainId();
        domainId = interactive
          ? (
              await promptValidated('Routing domain_id', {
                defaultValue: defaultDomainId,
                required: true,
                validate: (v) =>
                  DOMAIN_ID_REGEX.test(v)
                    ? null
                    : 'Must start with a letter/number and contain only letters, numbers, dots, underscores, or hyphens (max 64 chars).',
              })
            ).toLowerCase()
          : defaultDomainId;
      } else if (!DOMAIN_ID_REGEX.test(domainId)) {
        console.error(
          'Error: domain_id must start with a letter or number and contain only letters, numbers, dots, underscores, or hyphens (max 64 chars).',
        );
        process.exit(1);
      }
      if (!args.hasTransformMode && interactive) {
        const picked = (
          await promptValidated('Transform mode override (disabled | vm | vm-pool | isolated; leave blank for default)', {
            required: false,
            validate: (v) =>
              VALID_TRANSFORM_MODES.includes(v.toLowerCase())
                ? null
                : `Allowed values: ${VALID_TRANSFORM_MODES.join(', ')} (or leave blank).`,
          })
        ).toLowerCase();
        transformMode = picked || null;
      } else if (transformMode && !VALID_TRANSFORM_MODES.includes(transformMode)) {
        console.error(`Error: --transform-mode must be one of: ${VALID_TRANSFORM_MODES.join(', ')}.`);
        process.exit(1);
      }
    }

    // ─── User & membership inputs ────────────────────────
    let email = args.email.trim() || null;
    let username = (args.username.trim() || '').toLowerCase();

    if (!args.hasEmail && !args.hasUsername) {
      if (!interactive) {
        console.error(
          'Error: --username (or --email) is required (3-200 chars: email address or lowercase letters, numbers, dot, @, +, hyphen, underscore).',
        );
        process.exit(1);
      }
      const enteredEmail = await promptValidated('User email address (optional, used as default username)', {
        required: false,
        validate: (v) => (EMAIL_REGEX.test(v) ? null : 'Please enter a valid email address.'),
      });
      email = enteredEmail || null;
      username = (
        await promptValidated('Username', {
          defaultValue: email ? email.toLowerCase() : '',
          required: true,
          validate: (v) => {
            const norm = v.toLowerCase();
            if (!USERNAME_REGEX.test(norm)) {
              return '3-200 chars: email address or lowercase letters, numbers, dot, @, +, hyphen, underscore.';
            }
            if (envUsername && norm === envUsername) {
              return `Conflicts with HOOKRELAY_USERNAME ("${envUsername}").`;
            }
            return null;
          },
        })
      ).toLowerCase();
    } else if (!args.hasUsername && email) {
      username = email.toLowerCase();
    } else if (!args.hasEmail && interactive) {
      const defaultEmail = EMAIL_REGEX.test(username) ? username : '';
      const enteredEmail = await promptValidated('User email address (optional)', {
        defaultValue: defaultEmail,
        required: false,
        validate: (v) => (EMAIL_REGEX.test(v) ? null : 'Please enter a valid email address.'),
      });
      email = enteredEmail || null;
    }

    if (email && !EMAIL_REGEX.test(email)) {
      console.error(`Error: invalid email address "${email}".`);
      process.exit(1);
    }
    if (!username || !USERNAME_REGEX.test(username)) {
      console.error(
        'Error: --username (or --email) is required (3-200 chars: email address or lowercase letters, numbers, dot, @, +, hyphen, underscore; starting with letter/number).',
      );
      process.exit(1);
    }
    if (envUsername && username === envUsername) {
      console.error(`Error: username "${username}" conflicts with HOOKRELAY_USERNAME.`);
      process.exit(1);
    }

    const existingUserRes = await pool.query(
      'SELECT id, username, email, active FROM users WHERE username = $1 LIMIT 1',
      [username],
    );
    const existingUser = existingUserRes.rows[0] ?? null;

    const isSiteAdminOrg = existingOrg ? Number(existingOrg.is_site_admin) === 1 : false;
    const validRoles = isSiteAdminOrg ? SITE_ADMIN_ROLES : STANDARD_ROLES;
    let role = args.role.trim().toLowerCase();
    if (!args.hasRole) {
      role = interactive
        ? (
            await promptValidated(`Role in "${slug}" (${[...validRoles].join(' | ')})`, {
              defaultValue: 'admin',
              required: true,
              validate: (v) =>
                validRoles.has(v.toLowerCase())
                  ? null
                  : `Allowed roles: ${[...validRoles].join(', ')}.`,
            })
          ).toLowerCase()
        : 'admin';
    } else if (!validRoles.has(role)) {
      console.error(
        `Error: role "${role}" is not valid for ${isSiteAdminOrg ? 'the Site Admin organization' : 'a standard organization'}. Allowed: ${[...validRoles].join(', ')}.`,
      );
      process.exit(1);
    }

    let displayName = args.displayName.trim() || null;
    let resetPassword = args.resetPassword;
    let mustChange = args.mustChange;
    let passwordHash = null;

    if (existingUser) {
      if (interactive) {
        console.log(`Found existing user "${existingUser.username}".`);
      }
      if (!args.hasResetPassword && !args.password && !process.env.ADMIN_PASSWORD && interactive) {
        resetPassword = await promptYesNo(`Reset password for "${existingUser.username}"?`, false);
      }
      if (resetPassword) {
        const supplied = args.password || process.env.ADMIN_PASSWORD || '';
        const plain = await resolvePassword(username, supplied);
        passwordHash = await bcrypt.hash(plain, BCRYPT_ROUNDS);
        if (!args.hasMustChange && interactive) {
          mustChange = await promptYesNo('Force password change on next login?', false);
        }
      }
    } else {
      if (!args.hasDisplayName && interactive) {
        displayName = (await promptLine('Display name (optional)')) || null;
      }
      const supplied = args.password || process.env.ADMIN_PASSWORD || '';
      const plain = await resolvePassword(username, supplied);
      passwordHash = await bcrypt.hash(plain, BCRYPT_ROUNDS);
      if (!args.hasMustChange && interactive) {
        mustChange = await promptYesNo('Force password change on next login?', false);
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Find or create Organization
      const existingOrgRes = await client.query(
        'SELECT id, slug, name, domain_id, is_site_admin, status FROM organizations WHERE LOWER(slug) = $1 LIMIT 1',
        [slug],
      );
      let org = existingOrgRes.rows[0] ?? null;
      let orgCreated = false;

      if (!org) {
        const orgId = `org_${nanoid(12)}`;
        const insertOrg = await client.query(
          `INSERT INTO organizations (id, slug, name, domain_id, is_site_admin, status, transform_mode)
           VALUES ($1, $2, $3, $4, 0, 'active', $5)
           RETURNING id, slug, name, domain_id, is_site_admin, status`,
          [orgId, slug, orgName || slug, domainId || slug, transformMode],
        );
        org = insertOrg.rows[0];
        orgCreated = true;
      }

      // 2. Ensure default workspace exists
      const existingWsRes = await client.query(
        'SELECT id FROM workspaces WHERE organization_id = $1 AND is_default = 1 LIMIT 1',
        [org.id],
      );
      let defaultWsId = existingWsRes.rows[0]?.id ?? null;
      if (!defaultWsId) {
        defaultWsId = `ws_${nanoid(12)}`;
        await client.query(
          `INSERT INTO workspaces (id, organization_id, slug, name, description, is_default)
           VALUES ($1, $2, 'default', 'Default', 'Default workspace.', 1)`,
          [defaultWsId, org.id],
        );
      }

      // 3. Ensure default router exists
      const existingRtrRes = await client.query(
        'SELECT id FROM routers WHERE workspace_id = $1 AND is_default = 1 LIMIT 1',
        [defaultWsId],
      );
      if (!existingRtrRes.rows[0]) {
        await client.query(
          `INSERT INTO routers (id, organization_id, workspace_id, name, notes, is_default, active)
           VALUES ($1, $2, $3, 'default', 'Default router. New sources and endpoints join this router automatically.', 1, 1)`,
          [`rtr_${nanoid(12)}`, org.id, defaultWsId],
        );
      }

      // 4. Create or update User
      let userId;
      let userCreated = false;
      if (!existingUser) {
        userId = `usr_${nanoid(12)}`;
        await client.query(
          `INSERT INTO users (id, username, email, display_name, password_hash, active, must_change_password)
           VALUES ($1, $2, $3, $4, $5, 1, $6)`,
          [userId, username, email, displayName, passwordHash, mustChange ? 1 : 0],
        );
        userCreated = true;
      } else {
        userId = existingUser.id;
        if (resetPassword && passwordHash) {
          await client.query(
            `UPDATE users
             SET password_hash = $1, active = 1, must_change_password = $2, updated_at = NOW()
             WHERE id = $3`,
            [passwordHash, mustChange ? 1 : 0, userId],
          );
          await client.query('DELETE FROM user_sessions WHERE user_id = $1', [userId]);
        }
        if (email && !existingUser.email) {
          await client.query('UPDATE users SET email = $1, updated_at = NOW() WHERE id = $2', [
            email,
            userId,
          ]);
        }
      }

      // 5. Upsert membership in organization
      await client.query(
        `INSERT INTO organization_memberships (organization_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (organization_id, user_id)
         DO UPDATE SET role = EXCLUDED.role, updated_at = NOW()`,
        [org.id, userId, role],
      );

      await client.query('COMMIT');

      console.log('');
      console.log(`Organization: ${org.name} (${orgCreated ? 'created' : 'existing'})`);
      console.log(`  ID:        ${org.id}`);
      console.log(`  Slug:      ${org.slug}`);
      console.log(`  Domain ID: ${org.domain_id}`);
      console.log(`  Workspace: default (${defaultWsId})`);
      console.log('');
      console.log(`User: ${username} (${userCreated ? 'created' : 'linked existing'})`);
      console.log(`  ID:        ${userId}`);
      console.log(`  Role:      ${role}`);
      if (resetPassword && existingUser) {
        console.log('  Password:  updated & existing sessions revoked');
      }
      if (mustChange && (userCreated || resetPassword)) {
        console.log('  Security:  must change password on next login');
      }
      console.log('');
      console.log('Next steps:');
      console.log(`  1. Sign in as "${username}" in the Dashboard.`);
      console.log('  2. Invite teammates under Settings → Organization → Invitations.');
      if (!isSiteAdminOrg) {
        console.log(`  3. Direct webhook URLs: /webhook/${org.slug}/default/<source>`);
      }
      console.log('');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  if (err?.code === '23505') {
    console.error('Error: duplicate slug, domain_id, username, or email already exists.');
  } else {
    console.error('Failed to create organization/admin:', err.message);
  }
  process.exit(1);
});
