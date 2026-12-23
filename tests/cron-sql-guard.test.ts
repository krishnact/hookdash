import { describe, expect, it } from 'vitest';
import { validateCronSql } from '../src/cron/sql-guard.js';

describe('cron SQL guard', () => {
  it('allows DELETE FROM events and SELECT/UPDATE scripts', () => {
    expect(validateCronSql(`
      DELETE FROM events e
      WHERE e.received_at < NOW() - INTERVAL '1 day'
    `).ok).toBe(true);

    expect(validateCronSql(`
      UPDATE endpoints SET active = 0 WHERE name = 'orders-receiver'
    `).ok).toBe(true);

    expect(validateCronSql(`
      WITH doomed AS (
        SELECT id FROM events WHERE received_at < NOW()
      )
      DELETE FROM events WHERE id IN (SELECT id FROM doomed)
    `).ok).toBe(true);
  });

  it('rejects DELETE against any table other than events', () => {
    expect(validateCronSql('DELETE FROM endpoints WHERE active = 0').ok).toBe(false);
    expect(validateCronSql('DELETE FROM deliveries WHERE status = \'dead\'').ok).toBe(false);
    expect(validateCronSql('DELETE FROM sources').ok).toBe(false);
    expect(validateCronSql('WITH gone AS (DELETE FROM deliveries RETURNING id) SELECT * FROM gone').ok).toBe(false);
  });

  it('rejects multi-statement scripts, DDL, and INSERT', () => {
    expect(validateCronSql('DELETE FROM events; DELETE FROM endpoints;').ok).toBe(false);
    expect(validateCronSql('TRUNCATE events').ok).toBe(false);
    expect(validateCronSql('DROP TABLE events').ok).toBe(false);
    expect(validateCronSql('INSERT INTO events (id) VALUES (\'x\')').ok).toBe(false);
  });

  it('ignores DELETE text inside comments and string literals', () => {
    expect(validateCronSql(`
      -- DELETE FROM endpoints
      DELETE FROM events WHERE body = 'DELETE FROM sources'
    `).ok).toBe(true);
  });
});
