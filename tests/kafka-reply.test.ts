import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildKafkaReplyMessage,
  drainKafkaReplyOutbox,
  enqueueKafkaReply,
  loadKafkaReplyConfig,
  parseKafkaReplyTopic,
  resetKafkaReplyConfigForTests,
  setKafkaReplyConnectionTesterForTests,
  setKafkaReplyPublisherForTests,
  shouldPublishKafkaReply,
  stopKafkaReplyPublisher,
  testKafkaReplyConnection,
} from '../src/delivery/kafka-reply.js';
import {
  buildKafkaReplyTestConfig,
  getKafkaReplySettingsState,
  resetKafkaReplySettings,
  resolveKafkaReplyConfigFromStored,
  saveKafkaReplySettings,
} from '../src/delivery/kafka-reply-settings.js';

afterEach(async () => {
  setKafkaReplyPublisherForTests(null);
  setKafkaReplyConnectionTesterForTests(null);
  await stopKafkaReplyPublisher();
  resetKafkaReplyConfigForTests();
  delete process.env.HOOKRELAY_KAFKA_BROKERS;
  delete process.env.HOOKRELAY_KAFKA_CLIENT_ID;
  delete process.env.HOOKRELAY_KAFKA_SSL;
  delete process.env.HOOKRELAY_KAFKA_SASL_MECHANISM;
  delete process.env.HOOKRELAY_KAFKA_SASL_USERNAME;
  delete process.env.HOOKRELAY_KAFKA_SASL_PASSWORD;
});

describe('loadKafkaReplyConfig', () => {
  it('stays off when brokers are unset', () => {
    expect(loadKafkaReplyConfig({})).toBeNull();
  });

  it('parses brokers, client id, SSL, and SASL from env', () => {
    const config = loadKafkaReplyConfig({
      HOOKRELAY_KAFKA_BROKERS: 'kafka-a:9092, kafka-b:9092',
      HOOKRELAY_KAFKA_CLIENT_ID: 'reply-worker',
      HOOKRELAY_KAFKA_SSL: 'true',
      HOOKRELAY_KAFKA_SASL_MECHANISM: 'scram-sha-256',
      HOOKRELAY_KAFKA_SASL_USERNAME: 'hookrelay',
      HOOKRELAY_KAFKA_SASL_PASSWORD: 'secret',
    });
    expect(config).toEqual({
      brokers: ['kafka-a:9092', 'kafka-b:9092'],
      clientId: 'reply-worker',
      ssl: true,
      sasl: { mechanism: 'scram-sha-256', username: 'hookrelay', password: 'secret' },
    });
  });
});

describe('parseKafkaReplyTopic', () => {
  it('treats empty values as unset', () => {
    expect(parseKafkaReplyTopic(undefined)).toEqual({ ok: true, value: null });
    expect(parseKafkaReplyTopic('  ')).toEqual({ ok: true, value: null });
  });

  it('accepts a normal topic and rejects illegal names', () => {
    expect(parseKafkaReplyTopic('orders.replies')).toEqual({ ok: true, value: 'orders.replies' });
    expect(parseKafkaReplyTopic('bad topic').ok).toBe(false);
    expect(parseKafkaReplyTopic('.').ok).toBe(false);
  });
});

describe('reply message and publish gating', () => {
  it('builds a correlatable reply payload', () => {
    const message = buildKafkaReplyMessage({
      topic: 'orders.replies',
      eventId: 'evt_1',
      deliveryId: 'del_1',
      endpointId: 'ep_1',
      endpointName: 'orders',
      endpointUrl: 'https://orders.test/hook',
      source: 'checkout',
      workspace: 'default',
      status: 'success',
      attempt: 1,
      responseStatus: 200,
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: '{"ok":true}',
      error: null,
      durationMs: 12.6,
      completedAt: '2026-12-23T00:00:00.000Z',
    });
    expect(message.event_id).toBe('evt_1');
    expect(message.delivery_id).toBe('del_1');
    expect(message.response_body).toBe('{"ok":true}');
    expect(message.duration_ms).toBe(13);
    expect(message.batch).toBe(false);
  });

  it('publishes only terminal outcomes when Kafka is enabled and a topic is set', () => {
    setKafkaReplyPublisherForTests({ publish: async () => {} });
    expect(shouldPublishKafkaReply('success', 'orders.replies')).toBe(true);
    expect(shouldPublishKafkaReply('dead', 'orders.replies')).toBe(true);
    expect(shouldPublishKafkaReply('retrying', 'orders.replies')).toBe(false);
    expect(shouldPublishKafkaReply('success', null)).toBe(false);
  });
});

describe('outbox publish', () => {
  it('queues a reply and deletes it after a successful publish', async () => {
    const published: Array<{ topic: string; key: string; value: string }> = [];
    setKafkaReplyPublisherForTests({
      publish: async (topic, key, value) => {
        published.push({ topic, key, value });
      },
    });

    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    await enqueueKafkaReply({ query } as any, {
      topic: 'orders.replies',
      eventId: 'evt_9',
      deliveryId: 'del_9',
      endpointId: 'ep_9',
      endpointUrl: 'https://orders.test/hook',
      source: 'checkout',
      workspace: 'default',
      status: 'dead',
      attempt: 2,
      responseStatus: 503,
      responseHeaders: {},
      responseBody: 'unavailable',
      error: null,
      durationMs: 40,
      completedAt: '2026-12-23T00:00:00.000Z',
    });

    expect(query.mock.calls[0][0]).toContain('INSERT INTO kafka_reply_outbox');
    expect(published).toHaveLength(1);
    expect(published[0].topic).toBe('orders.replies');
    expect(published[0].key).toBe('evt_9');
    expect(JSON.parse(published[0].value).status).toBe('dead');
    expect(query.mock.calls[1][0]).toContain('DELETE FROM kafka_reply_outbox');
  });

  it('keeps the outbox row when publish fails so a later drain can retry', async () => {
    setKafkaReplyPublisherForTests({
      publish: async () => {
        throw new Error('broker unavailable');
      },
    });
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    await enqueueKafkaReply({ query } as any, {
      topic: 'orders.replies',
      eventId: 'evt_8',
      deliveryId: 'del_8',
      endpointId: 'ep_8',
      endpointUrl: 'https://orders.test/hook',
      source: 'checkout',
      workspace: 'default',
      status: 'success',
      attempt: 1,
      responseStatus: 200,
      responseHeaders: {},
      responseBody: 'ok',
      error: null,
      durationMs: 10,
      completedAt: '2026-12-23T00:00:00.000Z',
    });

    expect(query.mock.calls.some((call) => String(call[0]).includes('DELETE FROM kafka_reply_outbox'))).toBe(false);
    expect(query.mock.calls.some((call) => String(call[0]).includes('SET attempts = attempts + 1'))).toBe(true);
  });

  it('does not insert when Kafka reply publishing is off', async () => {
    const query = vi.fn();
    await enqueueKafkaReply({ query } as any, {
      topic: 'orders.replies',
      eventId: 'evt_7',
      deliveryId: 'del_7',
      endpointId: 'ep_7',
      endpointUrl: 'https://orders.test/hook',
      source: 'checkout',
      workspace: 'default',
      status: 'success',
      attempt: 1,
      responseStatus: 200,
      responseHeaders: {},
      responseBody: 'ok',
      error: null,
      durationMs: 10,
      completedAt: '2026-12-23T00:00:00.000Z',
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('drains claimed outbox rows', async () => {
    const published: string[] = [];
    setKafkaReplyPublisherForTests({
      publish: async (_topic, key) => {
        published.push(key);
      },
    });
    const query = vi.fn()
      .mockResolvedValueOnce({
        rows: [{ id: 'kfk_1', topic: 'orders.replies', message_key: 'evt_1', payload: '{"event_id":"evt_1"}' }],
      })
      .mockResolvedValue({ rows: [], rowCount: 1 });

    const count = await drainKafkaReplyOutbox({ query } as any, 'worker-1');
    expect(count).toBe(1);
    expect(published).toEqual(['evt_1']);
  });
});

describe('Kafka reply settings', () => {
  function mockSettingsDb() {
    const store = new Map<string, { value: string; updated_at: string }>();
    return {
      query: async (sql: string, params: any[] = []) => {
        if (sql.includes('SELECT value, updated_at FROM settings')) {
          const row = store.get(params[0]);
          return { rows: row ? [row] : [] };
        }
        if (sql.includes('INSERT INTO settings')) {
          store.set(params[0], { value: params[1], updated_at: new Date().toISOString() });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('DELETE FROM settings')) {
          store.delete(params[0]);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('pg_notify')) {
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };
  }

  it('lets saved settings override ENV and never returns the password', async () => {
    process.env.HOOKRELAY_KAFKA_BROKERS = 'env-broker:9092';
    const db = mockSettingsDb() as any;
    const saved = await saveKafkaReplySettings(db, {
      enabled: true,
      brokers: 'ui-broker:9092',
      client_id: 'from-ui',
      ssl: true,
      sasl_mechanism: 'plain',
      sasl_username: 'hookrelay',
      sasl_password: 'secret',
    });

    expect(saved.is_customized).toBe(true);
    expect(saved.publishing).toBe(true);
    expect(saved.settings.brokers).toBe('ui-broker:9092');
    expect(saved.settings.has_password).toBe(true);
    expect(JSON.stringify(saved)).not.toContain('secret');

    const state = await getKafkaReplySettingsState(db);
    expect(state.source).toBe('settings');
    expect(resolveKafkaReplyConfigFromStored({
      enabled: true,
      brokers: ['ui-broker:9092'],
      client_id: 'from-ui',
      ssl: true,
      sasl_mechanism: 'plain',
      sasl_username: 'hookrelay',
      sasl_password: 'secret',
    })?.brokers).toEqual(['ui-broker:9092']);
  });

  it('keeps the stored password when a later save leaves it blank', async () => {
    const db = mockSettingsDb() as any;
    await saveKafkaReplySettings(db, {
      enabled: true,
      brokers: 'ui-broker:9092',
      sasl_mechanism: 'scram-sha-256',
      sasl_username: 'hookrelay',
      sasl_password: 'first-secret',
    });
    await saveKafkaReplySettings(db, {
      enabled: true,
      brokers: 'ui-broker:9092',
      sasl_mechanism: 'scram-sha-256',
      sasl_username: 'hookrelay',
    });
    const config = await buildKafkaReplyTestConfig(db, {});
    expect(config.sasl?.password).toBe('first-secret');
  });

  it('resets to ENV defaults', async () => {
    process.env.HOOKRELAY_KAFKA_BROKERS = 'env-broker:9092';
    const db = mockSettingsDb() as any;
    await saveKafkaReplySettings(db, { enabled: false, brokers: 'ui-broker:9092' });
    const reset = await resetKafkaReplySettings(db);
    expect(reset.is_customized).toBe(false);
    expect(reset.settings.brokers).toBe('env-broker:9092');
    expect(reset.source).toBe('env');
  });

  it('tests the form values without saving them', async () => {
    const db = mockSettingsDb() as any;
    setKafkaReplyConnectionTesterForTests(async (config) => ({
      ok: config.brokers[0] === 'probe:9092',
      brokers: config.brokers,
      duration_ms: 12,
      topic_count: 3,
      error: config.brokers[0] === 'probe:9092' ? null : 'unexpected broker',
    }));
    const config = await buildKafkaReplyTestConfig(db, { brokers: 'probe:9092' });
    const result = await testKafkaReplyConnection(config);
    expect(result.ok).toBe(true);
    expect(result.topic_count).toBe(3);
    const state = await getKafkaReplySettingsState(db);
    expect(state.is_customized).toBe(false);
  });
});
