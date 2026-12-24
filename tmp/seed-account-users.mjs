import pg from 'pg';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const pool = new pg.Pool({ connectionString: 'postgres://hookrelay:hookrelay@127.0.0.1:5432/hookrelay' });
const sha256Hex = (v) => createHash('sha256').update(v, 'utf8').digest('hex');
const localHash = await bcrypt.hash('local-pass-123', 12);

await pool.query(`DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE username IN ('emailofkc', 'local.operator'))`);
await pool.query(`DELETE FROM users WHERE username IN ('emailofkc', 'local.operator')`);

await pool.query(
  `INSERT INTO users (id, username, display_name, password_hash, role, active, must_change_password)
   VALUES
     ('usr_sso_verify', 'emailofkc', 'ZITADEL Admin', '!oidc!', 'operator', 1, 0),
     ('usr_local_verify', 'local.operator', 'Local Operator', $1, 'operator', 1, 0)`,
  [localHash],
);

async function makeSession(userId) {
  const token = 'u.' + randomBytes(32).toString('base64url');
  const id = 'sess_' + randomBytes(12).toString('hex');
  await pool.query(
    `INSERT INTO user_sessions (id, user_id, token_hash, expires_at)
     VALUES ($1, $2, $3, NOW() + interval '1 day')`,
    [id, userId, sha256Hex(token)],
  );
  return token;
}

const ssoToken = await makeSession('usr_sso_verify');
const localToken = await makeSession('usr_local_verify');
writeFileSync(process.env.TEMP + '/hookdash-sso-session.txt', ssoToken);
writeFileSync(process.env.TEMP + '/hookdash-local-session.txt', localToken);
await pool.end();
console.log('seeded');
