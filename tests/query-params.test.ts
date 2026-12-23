import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  appendRawQueryToUrl,
  incomingWebhookBody,
  parseQueryParams,
  rawQueryFromRequestUrl,
  serializeQueryParams,
} from '../src/delivery/query-params.js';
import { DeliveryWorker } from '../src/delivery/worker.js';

const { deliverHttpMock } = vi.hoisted(() => ({
  deliverHttpMock: vi.fn(async () => ({ statusCode: 200, body: 'ok' })),
}));

vi.mock('../src/delivery/http-client.js', async () => {
  const actual = await vi.importActual<typeof import('../src/delivery/http-client.js')>('../src/delivery/http-client.js');
  return { ...actual, deliverHttp: deliverHttpMock };
});

const mockQuery = vi.fn();

vi.mock('../src/db/connection.js', () => ({
  getPool: () => ({ query: mockQuery }),
  resolveDatabaseUrl: () => 'postgres://test:test@localhost:5432/test',
  withTransaction: async (fn: (client: { query: typeof mockQuery }) => Promise<unknown>) =>
    fn({ query: mockQuery }),
}));

describe('query-param capture and forwarding', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    mockQuery.mockReset();
  });

  it('preserves a raw query string and appends it to the destination URL', () => {
    expect(rawQueryFromRequestUrl('/webhook/src?token=a%2Fb&tag=1&tag=2')).toBe('token=a%2Fb&tag=1&tag=2');
    expect(appendRawQueryToUrl('https://receiver.test/hook', 'token=a%2Fb&tag=1')).toBe(
      'https://receiver.test/hook?token=a%2Fb&tag=1',
    );
    expect(appendRawQueryToUrl('https://receiver.test/hook?keep=1', 'token=abc')).toBe(
      'https://receiver.test/hook?keep=1&token=abc',
    );
    expect(parseQueryParams('tag=1&tag=2&name=n8n')).toEqual({ tag: ['1', '2'], name: 'n8n' });
    expect(serializeQueryParams({ token: 'xyz', tag: ['1', '2'] })).toBe('token=xyz&tag=1&tag=2');
    expect(() =>
      appendRawQueryToUrl('https://api.example.com/hook', `big=${'x'.repeat(9000)}`),
    ).toThrow(/exceeds maximum/i);
  });

  it('uses an empty body for GET requests that arrive without a raw body', () => {
    const empty = incomingWebhookBody('GET', undefined);
    expect(empty).toBeInstanceOf(Buffer);
    expect(empty?.length).toBe(0);
    expect(incomingWebhookBody('POST', undefined)).toBeNull();
    const posted = Buffer.from('{"ok":true}', 'utf8');
    expect(incomingWebhookBody('POST', posted)).toBe(posted);
  });

  it('delivers GET endpoint with forwarded query and no body or content-type', async () => {
    const baseConfig: any = {
      delivery: {
        poll_interval: 1000,
        concurrency: 5,
        default_max_in_flight: 5,
        default_timeout: 5000,
        default_max_retries: 3,
        retry_base_delay_ms: 100,
        retry_max_delay_ms: 1000,
        retry_jitter_factor: 0,
        retry_backoff_multiplier: 2,
        circuit_failure_threshold: 5,
        circuit_cooldown_ms: 60000,
      },
      redis: { key_prefix: 'test:' },
    };

    deliverHttpMock.mockClear();
    deliverHttpMock.mockResolvedValue({ statusCode: 200, body: 'ok' });

    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT circuit_state')) {
        return { rows: [{ circuit_state: 'closed', circuit_failure_count: 0, circuit_last_failure_at: null }] };
      }
      return { rowCount: 1, rows: [] };
    });

    const worker = new DeliveryWorker(baseConfig, undefined, 'worker-get-test');
    await (worker as any).deliver(
      {
        id: 'del_get_1',
        event_id: 'evt_get_1',
        endpoint_id: 'ep_get_1',
        router_id: 'rtr_1',
        router_name: 'default',
        endpoint_url: 'https://receiver.test/notify?token=abc',
        endpoint_http_method: 'GET',
        endpoint_headers: JSON.stringify({ 'x-src': '{{source.name}}' }),
        endpoint_timeout: 5000,
        endpoint_connect_timeout: 5000,
        endpoint_max_retries: 3,
        endpoint_transform_script: `return { payload: { id: payload.user.id, src: source.name } };`,
        event_body: JSON.stringify({ user: { id: 99 }, extra: 'drop-me' }),
        event_headers: JSON.stringify({ 'content-type': 'application/json' }),
        event_query: 'user.id=99&tag=a',
        event_content_type: 'application/json',
        source_name: 'tracker',
        source_provider: 'generic',
        workspace_id: 'ws_default',
        workspace_slug: 'default',
        attempts: 0,
        lock_token: 'tok-get',
      },
      baseConfig.delivery,
    );

    expect(deliverHttpMock).toHaveBeenCalledTimes(1);
    const [called] = deliverHttpMock.mock.calls[0];
    expect(called.url).toBe('https://receiver.test/notify?token=abc&user.id=99&tag=a');
    expect(called.method).toBe('GET');
    expect(called.body).toBeUndefined();
    expect(called.headers['content-type']).toBeUndefined();
    expect(called.headers['x-src']).toBe('tracker');
    const attemptInsert = mockQuery.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO delivery_attempts'));
    expect(attemptInsert).toBeTruthy();
    expect(attemptInsert?.[1]?.[4]).toBe('GET');
    expect(String(attemptInsert?.[1]?.[5])).toContain('user.id=99');
    expect(String(attemptInsert?.[1]?.[7])).toContain('"id":99');
    await worker.stop();
  });

  it('forwards an incoming POST query string on the destination URL', async () => {
    const baseConfig: any = {
      delivery: {
        poll_interval: 1000,
        concurrency: 5,
        default_max_in_flight: 5,
        default_timeout: 5000,
        default_max_retries: 3,
        retry_base_delay_ms: 100,
        retry_max_delay_ms: 1000,
        retry_jitter_factor: 0,
        retry_backoff_multiplier: 2,
        circuit_failure_threshold: 5,
        circuit_cooldown_ms: 60000,
      },
      redis: { key_prefix: 'test:' },
    };

    deliverHttpMock.mockClear();
    deliverHttpMock.mockResolvedValue({ statusCode: 200, body: 'ok' });
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT circuit_state')) {
        return { rows: [{ circuit_state: 'closed', circuit_failure_count: 0, circuit_last_failure_at: null }] };
      }
      return { rowCount: 1, rows: [] };
    });

    const worker = new DeliveryWorker(baseConfig, undefined, 'worker-post-query');
    await (worker as any).deliver(
      {
        id: 'del_post_q',
        event_id: 'evt_post_q',
        endpoint_id: 'ep_post_q',
        router_id: 'rtr_1',
        router_name: 'default',
        endpoint_url: 'https://receiver.test/notify?keep=1',
        endpoint_http_method: 'POST',
        endpoint_headers: null,
        endpoint_timeout: 5000,
        endpoint_connect_timeout: 5000,
        endpoint_max_retries: 3,
        endpoint_transform_script: null,
        event_body: JSON.stringify({ ok: true }),
        event_headers: JSON.stringify({ 'content-type': 'application/json' }),
        event_query: 'token=a%2Fb&tag=1',
        event_content_type: 'application/json',
        source_name: 'tracker',
        source_provider: 'generic',
        workspace_id: 'ws_default',
        workspace_slug: 'default',
        attempts: 0,
        lock_token: 'tok-post-q',
      },
      baseConfig.delivery,
    );

    expect(deliverHttpMock).toHaveBeenCalledTimes(1);
    const [called] = deliverHttpMock.mock.calls[0];
    expect(called.url).toBe('https://receiver.test/notify?keep=1&token=a%2Fb&tag=1');
    expect(called.method).toBe('POST');
    await worker.stop();
  });
});
