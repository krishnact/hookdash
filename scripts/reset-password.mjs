#!/usr/bin/env node
/**
 * Reset a local database-backed hookrelay user's password and revoke all their sessions.
 *
 * Usage:
 *   node scripts/reset-password.mjs --username alice
 *   NEW_PASSWORD="strong-password" node scripts/reset-password.mjs --username alice
 *   node scripts/reset-password.mjs --username alice --password "strong-password" --unlock --must-change
 *
 * Inside Docker Compose:
 *   docker compose exec hookrelay node scripts/reset-password.mjs --username alice
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import readline from 'node:readline';
import bcrypt from 'bcryptjs';
import pg from 'pg';

const { Pool } = pg;
const BCRYPT_ROUNDS = 12;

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

function parseArgs(argv) {
  const args = {
    username: '',
    password: '',
    dbUrl: '',
    unlock: false,
    mustChange: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === '--username' || a === '-u') && argv[i + 1]) {
      args.username = argv[++i];
    } else if ((a === '--password' || a === '-p') && argv[i + 1]) {
      args.password = argv[++i];
    } else if ((a === '--db' || a === '-d') && argv[i + 1]) {
      args.dbUrl = argv[++i];
    } else if (a === '--unlock') {
      args.unlock = true;
    } else if (a === '--must-change') {
      args.mustChange = true;
    } else if (a === '--help' || a === '-h') {
      console.log(`Usage: node scripts/reset-password.mjs --username <name> [options]

Options:
  -u, --username <name>   Username to reset (required)
  -p, --password <pass>   New password (or set NEW_PASSWORD env var; prompts if omitted)
  -d, --db <url>          PostgreSQL connection URL (defaults to DATABASE_URL)
  --unlock                Also re-enable the user (active = 1)
  --must-change           Force user to change password on next login
  -h, --help              Show this help`);
      process.exit(0);
    }
  }
  return args;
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

async function main() {
  loadEnvFile(resolve(process.cwd(), '.env'));
  const args = parseArgs(process.argv.slice(2));

  const username = args.username.trim().toLowerCase();
  if (!username) {
    console.error('Error: --username <name> is required.');
    process.exit(1);
  }

  let newPassword = args.password || process.env.NEW_PASSWORD || '';
  if (!newPassword) {
    if (!process.stdin.isTTY) {
      console.error('Error: provide --password or set NEW_PASSWORD when running non-interactively.');
      process.exit(1);
    }
    const first = await promptHidden(`New password for "${username}" (min 8 chars): `);
    const second = await promptHidden('Confirm new password: ');
    if (first !== second) {
      console.error('Error: passwords do not match.');
      process.exit(1);
    }
    newPassword = first;
  }

  if (newPassword.length < 8 || newPassword.length > 128) {
    console.error('Error: password must be between 8 and 128 characters.');
    process.exit(1);
  }

  const dbUrl =
    args.dbUrl || process.env.DATABASE_URL || 'postgres://hookrelay:hookrelay@localhost:5432/hookrelay';
  const pool = new Pool({ connectionString: dbUrl, max: 1 });

  try {
    const userRes = await pool.query(
      `SELECT u.id, u.username, u.active,
              COALESCE(
                (SELECT string_agg(o.slug || ':' || m.role, ', ' ORDER BY o.slug)
                 FROM organization_memberships m
                 JOIN organizations o ON o.id = m.organization_id
                 WHERE m.user_id = u.id),
                'none'
              ) AS memberships
       FROM users u
       WHERE u.username = $1`,
      [username],
    );
    const user = userRes.rows[0];
    if (!user) {
      console.error(`Error: local user "${username}" not found.`);
      process.exit(1);
    }

    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await pool.query(
      `UPDATE users
       SET password_hash = $1,
           active = CASE WHEN $2::boolean THEN 1 ELSE active END,
           must_change_password = CASE WHEN $3::boolean THEN 1 ELSE 0 END,
           updated_at = NOW()
       WHERE id = $4`,
      [passwordHash, args.unlock, args.mustChange, user.id],
    );

    const revoked = await pool.query('DELETE FROM user_sessions WHERE user_id = $1', [user.id]);
    console.log(
      `Password reset for "${user.username}" (memberships: ${user.memberships}). Revoked ${revoked.rowCount ?? 0} active session(s).`,
    );
    if (args.unlock && Number(user.active) !== 1) {
      console.log(`Account "${user.username}" has been unlocked (active = 1).`);
    }
    if (args.mustChange) {
      console.log(`User will be prompted to change password on next login.`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Failed to reset password:', err.message);
  process.exit(1);
});
