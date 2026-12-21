import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  extractSourceAuthToken,
  generateAuthToken,
  hashAuthToken,
  resetAuthTokenCacheForTests,
  verifySourceAuthToken,
} from '../src/auth-tokens.js';
import ingestionRoutes from '../src/ingestion/routes.js';
import { systemState } from '../src/system-state.js';

describe('source auth tokens (many-to-many with sources)', () => {
  const shared = generateAuthToken();
  const ordersOnly = generateAuthToken();
  const revoked = generateAuthToken();
  const expired = generateAuthToken();

  const mockRows = [
    // Shared token linked to both orders and payments
    { source_name: 'orders', token_id: 'tok_shared', token_name: 'internal-backend', token_hash: shared.hash, active: 1, expires_at: null },
    { source_name: 'payments', token_id: 'tok_shared', token_name: 'internal-backend', token_hash: shared.hash, active: 1, expires_at: null },
    // Second token linked only to orders (multiple tokens per source!)
    { source_name: 'orders', token_id: 'tok_orders', token_name: 'mobile-app', token_hash: ordersOnly.hash, active: 1, expires_at: null },
    // Revoked token linked to billing
    { source_name: 'billing', token_id: 'tok_revoked', token_name: 'old-key', token_hash: revoked.hash, active: 0, expires_at: null },
    // Expired token linked to billing
    { source_name: 'billing', token_id: 'tok_expired', token_name: 'expired-key', token_hash: expired.hash, active: 1, expires_at: '2020-01-01T00:00:00.000Z' },
  ];

  let dbQuery: ReturnType<typeof vi.fn>;
  let mockDb: any;

  beforeEach(() => {
    resetAuthTokenCacheForTests();
    systemState.reset();
    dbQuery = vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('FROM source_auth_tokens')) return { rows: mockRows };
      return { rows: [], rowCount: 1 };
    });
    mockDb = { query: dbQuery };
  });

  it('generates prefixed tokens and extracts from Bearer, X-API-Key, and X-HookRelay-Token', () => {
    expect(shared.plaintext.startsWith('hdt_')).toBe(true);
    expect(shared.prefix).toBe(shared.plaintext.slice(0, 12));
    expect(shared.hash).toBe(hashAuthToken(shared.plaintext));

    expect(extractSourceAuthToken({ authorization: `Bearer ${shared.plaintext}` })).toBe(shared.plaintext);
    expect(extractSourceAuthToken({ 'x-api-key': ` ${ordersOnly.plaintext} ` })).toBe(ordersOnly.plaintext);
    expect(extractSourceAuthToken({ 'x-hookrelay-token': shared.plaintext })).toBe(shared.plaintext);
    expect(extractSourceAuthToken({})).toBeNull();
  });

  it('allows open sources with no linked tokens', async () => {
    const res = await verifySourceAuthToken(mockDb, 'public-source', {});
    expect(res).toMatchObject({ allowed: true, required: false, policy: 'public', httpStatus: 200 });
  });

  it('fails closed with retryable 503 on cold start or expired snapshot when DB is unreachable (#4)', async () => {
    const downDb = { query: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) } as any;
    const cold = await verifySourceAuthToken(downDb, 'orders', {});
    expect(cold.allowed).toBe(false);
    expect(cold.policy).toBe('unavailable');
    expect(cold.httpStatus).toBe(503);

    // Load valid snapshot, then simulate DB outage for an unknown source -> 503 unavailable
    await verifySourceAuthToken(mockDb, 'orders', { authorization: `Bearer ${shared.plaintext}` });
    resetAuthTokenCacheForTests();
    await verifySourceAuthToken(mockDb, 'orders', { authorization: `Bearer ${shared.plaintext}` });
    const expiredCheck = await verifySourceAuthToken(downDb, 'orders', { authorization: `Bearer ${shared.plaintext}` }, 'default', { maxAgeMs: -1 });
    expect(expiredCheck.allowed).toBe(false);
    expect(expiredCheck.policy).toBe('unavailable');
    expect(expiredCheck.httpStatus).toBe(503);
  });

  it('accepts multiple tokens on the same source and shares one token across multiple sources', async () => {
    // Both tokens work on orders
    const r1 = await verifySourceAuthToken(mockDb, 'orders', { authorization: `Bearer ${shared.plaintext}` });
    expect(r1.allowed).toBe(true);
    expect(r1.matchedTokenName).toBe('internal-backend');

    const r2 = await verifySourceAuthToken(mockDb, 'orders', { 'x-api-key': ordersOnly.plaintext });
    expect(r2.allowed).toBe(true);
    expect(r2.matchedTokenName).toBe('mobile-app');

    // Shared token ALSO works on payments, while orders-only token does NOT!
    const r3 = await verifySourceAuthToken(mockDb, 'payments', { 'x-hookrelay-token': shared.plaintext });
    expect(r3.allowed).toBe(true);

    const r4 = await verifySourceAuthToken(mockDb, 'payments', { authorization: `Bearer ${ordersOnly.plaintext}` });
    expect(r4.allowed).toBe(false);
    expect(r4.reason).toContain('Invalid auth token');
  });

  it('rejects missing, revoked, and expired tokens (never silently opens source)', async () => {
    const missing = await verifySourceAuthToken(mockDb, 'billing', {});
    expect(missing.allowed).toBe(false);
    expect(missing.reason).toContain('Missing auth token');

    const rev = await verifySourceAuthToken(mockDb, 'billing', { authorization: `Bearer ${revoked.plaintext}` });
    expect(rev.allowed).toBe(false);
    expect(rev.reason).toContain('disabled/revoked');

    const exp = await verifySourceAuthToken(mockDb, 'billing', { authorization: `Bearer ${expired.plaintext}` });
    expect(exp.allowed).toBe(false);
    expect(exp.reason).toContain('expired');
  });

  describe('POST /webhook/:source enforcement', () => {
    let app: FastifyInstance;
    let spoolWrite: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
      spoolWrite = vi.fn().mockReturnValue({
        eventId: 'evt_ok',
        filePath: '/tmp/ok.spool',
        sha256: 'abc',
        receivedAt: new Date().toISOString(),
      });

      app = Fastify();
      app.addHook('preParsing', async (req: any, _reply, payload) => {
        const chunks: Buffer[] = [];
        for await (const chunk of payload) chunks.push(Buffer.from(chunk));
        req.rawBody = Buffer.concat(chunks);
        return Readable.from(req.rawBody);
      });
      app.decorate('db', mockDb);
      app.decorate('webhookSpool', { writeAndVerify: spoolWrite } as any);
      await app.register(ingestionRoutes);
      await app.ready();
    });

    afterEach(async () => {
      await app.close();
    });

    it('rejects unauthorized requests with 401 before touching disk spool and accepts valid tokens with 202', async () => {
      const denied = await app.inject({
        method: 'POST',
        url: '/webhook/orders',
        payload: { id: 1 },
      });
      expect(denied.statusCode).toBe(401);
      expect(denied.headers['www-authenticate']).toContain('Bearer');
      expect(spoolWrite).not.toHaveBeenCalled();

      const allowed = await app.inject({
        method: 'POST',
        url: '/webhook/orders',
        headers: { authorization: `Bearer ${ordersOnly.plaintext}` },
        payload: { id: 1 },
      });
      expect(allowed.statusCode).toBe(202);
      expect(spoolWrite).toHaveBeenCalledTimes(1);
    });
  });
});
