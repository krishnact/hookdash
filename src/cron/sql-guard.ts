const FORBIDDEN_SQL =
  /\b(DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE|COPY|DO|CALL|EXECUTE|VACUUM|REINDEX|CLUSTER|COMMENT|SECURITY|LOAD|DISCARD|PREPARE|DEALLOCATE|LISTEN|NOTIFY|LOCK|RULE|TRIGGER|FUNCTION|PROCEDURE|EXTENSION|POLICY|OWNER|INSERT|MERGE|REFRESH|REASSIGN|SET\s+ROLE|SET\s+SESSION|RESET\s+ROLE|RESET\s+SESSION)\b/i;

const DELETE_TARGET =
  /\bDELETE\s+FROM\s+(?:ONLY\s+)?(?:(?:"[^"]+"|[A-Za-z_][\w$]*)\s*\.\s*)?(?:"([^"]+)"|([A-Za-z_][\w$]*))/gi;

export function validateCronSql(sql: string): { ok: true } | { ok: false; error: string } {
  const trimmed = sql.trim();
  if (!trimmed) {
    return { ok: false, error: 'SQL script is required.' };
  }

  const stripped = stripSqlLiteralsAndComments(trimmed).replace(/\s+/g, ' ').trim();
  if (!stripped) {
    return { ok: false, error: 'SQL script is required.' };
  }

  const statements = stripped
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  if (statements.length !== 1) {
    return { ok: false, error: 'SQL cron jobs must contain a single statement.' };
  }

  const statement = statements[0];
  if (FORBIDDEN_SQL.test(statement)) {
    return {
      ok: false,
      error: 'SQL cron jobs cannot run DDL, INSERT, TRUNCATE, or privilege changes.',
    };
  }

  const firstKeyword = statement.match(/^[A-Za-z]+/)?.[0]?.toUpperCase();
  if (!firstKeyword || !['SELECT', 'UPDATE', 'DELETE', 'WITH'].includes(firstKeyword)) {
    return { ok: false, error: 'SQL cron jobs may only run SELECT, UPDATE, or DELETE FROM events.' };
  }

  const deleteTargets = [...statement.matchAll(DELETE_TARGET)].map((match) =>
    (match[1] || match[2] || '').toLowerCase(),
  );
  if (/\bDELETE\b/i.test(statement) && deleteTargets.length === 0) {
    return { ok: false, error: 'SQL cron jobs may DELETE only FROM events.' };
  }
  if (deleteTargets.some((table) => table !== 'events')) {
    return { ok: false, error: 'SQL cron jobs may DELETE only FROM events.' };
  }

  return { ok: true };
}

function stripSqlLiteralsAndComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const next = sql[i + 1];
    if (sql[i] === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (sql[i] === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (sql[i] === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    if (sql[i] === '"') {
      out += '"';
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === '"' && sql[i + 1] === '"') {
          out += '"';
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += sql[i];
    i += 1;
  }
  return out;
}
