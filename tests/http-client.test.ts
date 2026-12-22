import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deliverHttp, parseEndpointHttpSettings, sanitizeDeliveryHeaders } from '../src/delivery/http-client.js';

function listen(server: { listen: (...args: any[]) => void; address: () => any }): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as { port: number }).port);
    });
  });
}

function close(server: { close: (cb: () => void) => void; closeAllConnections?: () => void }): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

describe('parseEndpointHttpSettings', () => {
  it('defaults an omitted connect timeout to the smaller of 10s and the total timeout', () => {
    const short = parseEndpointHttpSettings({ timeout_ms: 4000 }, { defaultTimeoutMs: 30000 });
    expect(short.ok && short.value).toEqual({
      timeoutMs: 4000,
      connectTimeoutMs: 4000,
      allowInsecureTls: false,
    });
    const normal = parseEndpointHttpSettings({}, { defaultTimeoutMs: 30000 });
    expect(normal.ok && normal.value).toMatchObject({ timeoutMs: 30000, connectTimeoutMs: 10000 });
  });

  it('rejects a connect timeout above the total timeout and out-of-range totals', () => {
    const tooHigh = parseEndpointHttpSettings(
      { timeout_ms: 5000, connect_timeout_ms: 8000 },
      { defaultTimeoutMs: 30000 },
    );
    expect(tooHigh.ok).toBe(false);
    const tooSmall = parseEndpointHttpSettings({ timeout_ms: 50 }, { defaultTimeoutMs: 30000 });
    expect(tooSmall.ok).toBe(false);
    const badFlag = parseEndpointHttpSettings({ allow_insecure_tls: 'sometimes' }, { defaultTimeoutMs: 30000 });
    expect(badFlag.ok).toBe(false);
  });

  it('accepts 0/1 and boolean self-signed flags', () => {
    const on = parseEndpointHttpSettings({ allow_insecure_tls: 1 }, { defaultTimeoutMs: 30000 });
    const off = parseEndpointHttpSettings({ allow_insecure_tls: false }, { defaultTimeoutMs: 30000 });
    expect(on.ok && on.value.allowInsecureTls).toBe(true);
    expect(off.ok && off.value.allowInsecureTls).toBe(false);
  });
});

describe('sanitizeDeliveryHeaders', () => {
  it('drops hop-by-hop headers that undici refuses to forward', () => {
    expect(
      sanitizeDeliveryHeaders({
        'content-type': 'application/json',
        Expect: '100-continue',
        Host: '127.0.0.1:9090',
        Connection: 'keep-alive, x-hop',
        'x-hop': 'drop-me',
        'x-tenant': 'acme',
      }),
    ).toEqual({
      'content-type': 'application/json',
      'x-tenant': 'acme',
    });
  });
});

describe('deliverHttp', () => {
  it('returns the status and body from a local server', async () => {
    const server = createHttpServer((_req, res) => {
      res.writeHead(201, { 'content-type': 'text/plain' });
      res.end('pong');
    });
    const port = await listen(server);
    try {
      const res = await deliverHttp({
        url: `http://127.0.0.1:${port}/hook`,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        timeoutMs: 2000,
        connectTimeoutMs: 1000,
        allowInsecureTls: false,
      });
      expect(res.statusCode).toBe(201);
      expect(res.body).toBe('pong');
      expect(res.headers['content-type']).toMatch(/text\/plain/);
    } finally {
      await close(server);
    }
  });

  it('delivers when the caller forwards an Expect header', async () => {
    let sawExpect = false;
    const server = createHttpServer((req, res) => {
      sawExpect = req.headers.expect != null;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const port = await listen(server);
    try {
      const res = await deliverHttp({
        url: `http://127.0.0.1:${port}/hook`,
        method: 'POST',
        headers: { 'content-type': 'application/json', expect: '100-continue' },
        body: '{"ok":true}',
        timeoutMs: 2000,
        connectTimeoutMs: 1000,
        allowInsecureTls: false,
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe('ok');
      expect(res.headers['content-type']).toMatch(/text\/plain/);
      expect(sawExpect).toBe(false);
    } finally {
      await close(server);
    }
  });

  it('fails with the total timeout when response headers never arrive', async () => {
    const server = createHttpServer(() => {});
    const port = await listen(server);
    try {
      await expect(deliverHttp({
        url: `http://127.0.0.1:${port}/`,
        method: 'GET',
        headers: {},
        timeoutMs: 200,
        connectTimeoutMs: 150,
        allowInsecureTls: false,
      })).rejects.toThrow('Timeout after 200ms');
    } finally {
      await close(server);
    }
  });

  it('rejects a self-signed certificate until the endpoint allows it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hookrelay-tls-'));
    const keyPath = join(dir, 'key.pem');
    const certPath = join(dir, 'cert.pem');
    const gen = spawnSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-nodes', '-subj', '/CN=localhost',
    ], { encoding: 'utf8' });
    expect(gen.status, gen.stderr || gen.stdout).toBe(0);

    const server = createHttpsServer(
      { key: readFileSync(keyPath), cert: readFileSync(certPath) },
      (_req, res) => {
        res.writeHead(200);
        res.end('secure-enough');
      },
    );
    const port = await listen(server);
    const url = `https://127.0.0.1:${port}/`;
    try {
      await expect(deliverHttp({
        url,
        method: 'GET',
        headers: {},
        timeoutMs: 3000,
        connectTimeoutMs: 2000,
        allowInsecureTls: false,
      })).rejects.toThrow(/self-signed|certificate|unable to verify/i);

      const ok = await deliverHttp({
        url,
        method: 'GET',
        headers: {},
        timeoutMs: 3000,
        connectTimeoutMs: 2000,
        allowInsecureTls: true,
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.body).toBe('secure-enough');
    } finally {
      await close(server);
    }
  });

  it('reports a connection timeout before the total timeout', async () => {
    await expect(deliverHttp({
      url: 'http://192.0.2.1:81/',
      method: 'GET',
      headers: {},
      timeoutMs: 5000,
      connectTimeoutMs: 300,
      allowInsecureTls: false,
    })).rejects.toThrow('Connection timed out after 300ms');
  }, 4000);
});
