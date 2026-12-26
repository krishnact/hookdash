#!/usr/bin/env node
/**
 * Create or update a user inside the dedicated Site Admin organization (`site-admin`)
 * and optionally set or reset their password (revoking active sessions).
 *
 * Interactive mode (prompts for any omitted options):
 *   node scripts/set-site-admin.mjs
 *   docker compose exec hookrelay node scripts/set-site-admin.mjs
 *
 * Non-interactive examples:
 *   SITE_ADMIN_PASSWORD="StrongPassword123!" node scripts/set-site-admin.mjs \
 *     --email admin@example.com --role super_admin
 *   SITE_ADMIN_PASSWORD="NewPassword123!" node scripts/set-site-admin.mjs \
 *     --email admin@example.com --reset-password --must-change
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import readline from 'node:readline';
import bcrypt from 'bcryptjs';
import { nanoid } from 'nanoid';
import pg from 'pg';

const { Pool } = pg;
const BCRYPT_ROUNDS = 12;
const SITE_ADMIN_ORG_ID = 'org_site_admin';
const SITE_ADMIN_ORG_SLUG = 'site-admin';
const SITE_ADMIN_DOMAIN_ID = 'site-admin';
const SITE_ADMIN_WS_ID = 'ws_site_admin';
const USERNAME_REGEX = /^[a-z0-9][a-z0-9._@+-]{2,199}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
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
  console.log(`Usage: node scripts/set-site-admin.mjs [options]

Creates or updates a member of the dedicated "site-admin" organization and sets/resets their password.
When run in an interactive terminal, any omitted options are prompted automatically.

Options:
  -e, --email <email>       Email address (used as default username)
  -u, --username <name>     Username (defaults to --email; 3-200 chars)
  --display-name <name>     Display name (optional)
  -r, --role <role>         super_admin | admin | support (default: super_admin)
  -p, --password <pass>     Password (or SITE_ADMIN_PASSWORD env var; prompts if omitted)
  --reset-password          Replace an existing user's password, unlock account, and revoke sessions
  --must-change             Force user to change password on next login
  -d, --db <url>            PostgreSQL connection URL (defaults to DATABASE_URL)
  -h, --help                Show this help`);
}

function parseArgs(argv) {
  const args = {
    email: '',
    username: '',
    displayName: '',
    role: '',
    password: '',
    dbUrl: '',
    resetPassword: false,
    mustChange: false,
    hasEmail: false,
    hasUsername: false,
    hasDisplayName: false,
    hasRole: false,
    hasResetPassword: false,
    hasMustChange: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === '--email' || a === '-e') && argv[i + 1]) {
      args.email = argv[++i];
      args.hasEmail = true;
    } else if ((a === '--username' || a === '-u') && argv[i + 1]) {
      args.username = argv[++i];
      args.hasUsername = true;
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
      resolvePrompt(answer.trim() || defaultValue);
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

function validatePassword(pw) {
  if (pw.length < 8 || pw.length > 128) {
    throw new Error('Password must be between 8 and 128 characters.');
  }
}

async function resolvePassword(username, suppliedPassword) {
  if (suppliedPassword) {
    validatePassword(suppliedPassword);
    return suppliedPassword;
  }
  if (!process.stdin.isTTY) {
    throw new Error('Provide --password or set SITE_ADMIN_PASSWORD when running non-interactively.');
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
      console.log('HookRelay — Set Site Admin User / Reset Password (press Ctrl+C to cancel)\n');
    }

    let email = args.email.trim() || null;
    let username = (args.username.trim() || '').toLowerCase();

    if (!args.hasEmail && !args.hasUsername) {
      if (!interactive) {
        console.error('Error: --email or --username is required.');
        process.exit(1);
      }
      const enteredEmail = await promptValidated('Email address (optional, used as default username)', {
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
      const enteredEmail = await promptValidated('Email address (optional)', {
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
        'Error: valid --username (or --email) is required (3-200 chars: email or lowercase letters, numbers, dot, @, +, hyphen, underscore).',
      );
      process.exit(1);
    }
    if (envUsername && username === envUsername) {
      console.error(`Error: username "${username}" conflicts with HOOKRELAY_USERNAME.`);
      process.exit(1);
    }

    const existingUserRes = await pool.query(
      'SELECT id, username, email, display_name, active FROM users WHERE username = $1 LIMIT 1',
      [username],
    );
    const existingUser = existingUserRes.rows[0] ?? null;

    let role = args.role.trim().toLowerCase();
    if (!args.hasRole) {
      role = interactive
        ? (
            await promptValidated('Site Admin role (super_admin | admin | support)', {
              defaultValue: 'super_admin',
              required: true,
              validate: (v) =>
                SITE_ADMIN_ROLES.has(v.toLowerCase())
                  ? null
                  : 'Allowed roles: super_admin, admin, support.',
            })
          ).toLowerCase()
        : 'super_admin';
    } else if (!SITE_ADMIN_ROLES.has(role)) {
      console.error('Error: --role must be one of: super_admin, admin, support.');
      process.exit(1);
    }

    let displayName = args.displayName.trim() || null;
    let resetPassword = args.resetPassword;
    let mustChange = args.mustChange;
    let passwordHash = null;

    if (existingUser) {
      if (interactive) {
        console.log(`Found existing user "${existingUser.username}" (active: ${Number(existingUser.active) === 1 ? 'yes' : 'no'}).`);
      }
      if (!args.hasResetPassword && !args.password && !process.env.SITE_ADMIN_PASSWORD && interactive) {
        resetPassword = await promptYesNo(`Reset password for "${existingUser.username}"?`, false);
      }
      if (args.password || process.env.SITE_ADMIN_PASSWORD) {
        resetPassword = true;
      }
      if (resetPassword) {
        const plain = await resolvePassword(username, args.password || process.env.SITE_ADMIN_PASSWORD || '');
        passwordHash = await bcrypt.hash(plain, BCRYPT_ROUNDS);
        if (!args.hasMustChange && interactive) {
          mustChange = await promptYesNo('Force password change on next login?', false);
        }
      }
    } else {
      if (!args.hasDisplayName && interactive) {
        displayName = (await promptLine('Display name (optional)')) || null;
      }
      const plain = await resolvePassword(username, args.password || process.env.SITE_ADMIN_PASSWORD || '');
      passwordHash = await bcrypt.hash(plain, BCRYPT_ROUNDS);
      if (!args.hasMustChange && interactive) {
        mustChange = await promptYesNo('Force password change on next login?', false);
      }
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Ensure dedicated Site Admin organization, default workspace, and default router exist.
      await client.query(
        `INSERT INTO organizations (id, slug, name, domain_id, is_site_admin, status)
         VALUES ($1, $2, 'Site Admin', $3, 1, 'active')
         ON CONFLICT (id) DO NOTHING`,
        [SITE_ADMIN_ORG_ID, SITE_ADMIN_ORG_SLUG, SITE_ADMIN_DOMAIN_ID],
      );
      await client.query(
        `INSERT INTO workspaces (id, organization_id, slug, name, description, is_default)
         VALUES ($1, $2, 'default', 'Pool & System', 'Default workspace for site admin & common pool sources.', 1)
         ON CONFLICT (id) DO NOTHING`,
        [SITE_ADMIN_WS_ID, SITE_ADMIN_ORG_ID],
      );
      const rtrCheck = await client.query(
        'SELECT id FROM routers WHERE workspace_id = $1 AND is_default = 1 LIMIT 1',
        [SITE_ADMIN_WS_ID],
      );
      if (!rtrCheck.rows[0]) {
        await client.query(
          `INSERT INTO routers (id, organization_id, workspace_id, name, notes, is_default, active)
           VALUES ($1, $2, $3, 'default', 'Default router. New sources and endpoints join this router automatically.', 1, 1)`,
          [`rtr_${nanoid(12)}`, SITE_ADMIN_ORG_ID, SITE_ADMIN_WS_ID],
        );
      }

      // Guard against demoting the last active super_admin in Site Admin org.
      if (existingUser && role !== 'super_admin') {
        const curMembership = await client.query(
          `SELECT role FROM organization_memberships
           WHERE organization_id = $1 AND user_id = $2 LIMIT 1`,
          [SITE_ADMIN_ORG_ID, existingUser.id],
        );
        if (curMembership.rows[0]?.role === 'super_admin') {
          const others = await client.query(
            `SELECT COUNT(*)::int AS cnt
             FROM organization_memberships m
             JOIN users u ON u.id = m.user_id
             WHERE m.organization_id = $1 AND m.role = 'super_admin' AND u.active = 1 AND u.id <> $2`,
            [SITE_ADMIN_ORG_ID, existingUser.id],
          );
          if (Number(others.rows[0]?.cnt ?? 0) === 0) {
            throw new Error(
              `Cannot demote "${username}": they are the last active super_admin in the Site Admin organization.`,
            );
          }
        }
      }

      let userId;
      let userCreated = false;
      let revokedSessions = 0;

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
             SET password_hash = $1,
                 active = 1,
                 must_change_password = $2,
                 display_name = COALESCE($3, display_name),
                 email = COALESCE($4, email),
                 updated_at = NOW()
             WHERE id = $5`,
            [passwordHash, mustChange ? 1 : 0, displayName, email, userId],
          );
          const del = await client.query('DELETE FROM user_sessions WHERE user_id = $1', [userId]);
          revokedSessions = del.rowCount ?? 0;
        } else if (email && !existingUser.email) {
          await client.query('UPDATE users SET email = $1, updated_at = NOW() WHERE id = $2', [
            email,
            userId,
          ]);
        } else if (displayName && !existingUser.display_name) {
          await client.query('UPDATE users SET display_name = $1, updated_at = NOW() WHERE id = $2', [
            displayName,
            userId,
          ]);
        }
      }

      await client.query(
        `INSERT INTO organization_memberships (organization_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (organization_id, user_id)
         DO UPDATE SET role = EXCLUDED.role, updated_at = NOW()`,
        [SITE_ADMIN_ORG_ID, userId, role],
      );

      await client.query('COMMIT');

      console.log('');
      console.log(`Site Admin user: ${username} (${userCreated ? 'created' : 'updated'})`);
      console.log(`  ID:           ${userId}`);
      console.log(`  Organization: Site Admin (${SITE_ADMIN_ORG_SLUG})`);
      console.log(`  Role:         ${role}`);
      if (resetPassword && existingUser) {
        console.log(`  Password:     reset (revoked ${revokedSessions} active session(s))`);
      }
      if (mustChange && (userCreated || resetPassword)) {
        console.log('  Security:     must change password on next login');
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
    console.error('Error: duplicate username or email already exists.');
  } else {
    console.error('Failed to set Site Admin user:', err.message);
  }
  process.exit(1);
});
