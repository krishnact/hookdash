import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildKafkaReplyMessage,
  drainKafkaReplyOutbox,
  enqueueKafkaReply,
  loadKafkaReplyConfig,
  parseKafkaReplyTopic,
  resetKafkaReplyConfigForTests,
  setKafkaReplyPublisherForTests,
  shouldPublishKafkaReply,
} from '../src/delivery/kafka-reply.js';

afterEach(() => {
  setKafkaReplyPublisherForTests(null);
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
