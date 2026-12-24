import { nanoid } from 'nanoid';
import { Kafka, logLevel, type Producer, type SASLOptions } from 'kafkajs';
import type { Pool } from 'pg';
import { ATTEMPT_BODY_LIMIT } from './attempt-log.js';

export const KAFKA_REPLY_TOPIC_MAX = 249;
const KAFKA_REPLY_TOPIC_REGEX = /^[a-zA-Z0-9._-]+$/;
const OUTBOX_LOCK_STALE_MS = 60_000;
const OUTBOX_DRAIN_LIMIT = 50;

export interface KafkaReplyConfig {
  brokers: string[];
  clientId: string;
  ssl: boolean;
  sasl?: SASLOptions;
}

export interface KafkaReplyMessage {
  event_id: string;
  delivery_id: string;
  endpoint_id: string;
  endpoint_name: string | null;
  endpoint_url: string;
  source: string;
  workspace: string;
  status: 'success' | 'dead';
  attempt: number;
  response_status: number | null;
  response_headers: Record<string, string>;
  response_body: string | null;
  error: string | null;
  duration_ms: number;
  completed_at: string;
  batch: boolean;
  batch_size: number;
}

export interface KafkaReplyPublishInput {
  topic: string;
  eventId: string;
  deliveryId: string;
  endpointId: string;
  endpointName?: string | null;
  endpointUrl: string;
  source: string;
  workspace: string;
  status: 'success' | 'dead';
  attempt: number;
  responseStatus: number | null;
  responseHeaders: Record<string, string> | null;
  responseBody: string | null;
  error: string | null;
  durationMs: number;
  completedAt: string;
  batch?: boolean;
  batchSize?: number;
}

export interface KafkaReplyPublisher {
  publish(topic: string, key: string, value: string): Promise<void>;
}

let cachedConfig: KafkaReplyConfig | null | undefined;
let producer: Producer | null = null;
let producerConnecting: Promise<Producer | null> | null = null;
let injectedPublisher: KafkaReplyPublisher | null = null;
let warnedDisabled = false;

function envFlag(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

function parseBrokers(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseSasl(env: NodeJS.ProcessEnv): SASLOptions | undefined {
  const mechanism = env.HOOKRELAY_KAFKA_SASL_MECHANISM?.trim().toLowerCase();
  const username = env.HOOKRELAY_KAFKA_SASL_USERNAME?.trim() ?? '';
  const password = env.HOOKRELAY_KAFKA_SASL_PASSWORD ?? '';
  if (!mechanism && !username && !password) return undefined;
  if (!mechanism || !username) {
    throw new Error(
      'HOOKRELAY_KAFKA_SASL_MECHANISM and HOOKRELAY_KAFKA_SASL_USERNAME are required together when Kafka SASL is configured.',
    );
  }
  if (mechanism === 'plain' || mechanism === 'scram-sha-256' || mechanism === 'scram-sha-512') {
    return { mechanism, username, password };
  }
  throw new Error('HOOKRELAY_KAFKA_SASL_MECHANISM must be plain, scram-sha-256, or scram-sha-512.');
}

export function loadKafkaReplyConfig(env: NodeJS.ProcessEnv = process.env): KafkaReplyConfig | null {
  const brokers = parseBrokers(env.HOOKRELAY_KAFKA_BROKERS);
  if (brokers.length === 0) return null;
  return {
    brokers,
    clientId: env.HOOKRELAY_KAFKA_CLIENT_ID?.trim() || 'hookrelay-reply',
    ssl: envFlag(env.HOOKRELAY_KAFKA_SSL),
    sasl: parseSasl(env),
  };
}

export function getKafkaReplyConfig(): KafkaReplyConfig | null {
  if (cachedConfig === undefined) {
    try {
      cachedConfig = loadKafkaReplyConfig();
    } catch (err) {
      console.error(`[hookrelay] Kafka reply publisher disabled: ${(err as Error).message}`);
      cachedConfig = null;
    }
  }
  return cachedConfig;
}

export function isKafkaReplyEnabled(): boolean {
  return getKafkaReplyConfig() !== null || injectedPublisher !== null;
}

export function resetKafkaReplyConfigForTests(): void {
  cachedConfig = undefined;
  warnedDisabled = false;
}

export function setKafkaReplyPublisherForTests(publisher: KafkaReplyPublisher | null): void {
  injectedPublisher = publisher;
}

export function parseKafkaReplyTopic(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  const topic = String(raw).trim();
  if (!topic) return { ok: true, value: null };
  if (topic.length > KAFKA_REPLY_TOPIC_MAX) {
    return { ok: false, error: `kafka_reply_topic must be at most ${KAFKA_REPLY_TOPIC_MAX} characters.` };
  }
  if (topic === '.' || topic === '..' || !KAFKA_REPLY_TOPIC_REGEX.test(topic)) {
    return {
      ok: false,
      error: 'kafka_reply_topic may contain only letters, numbers, dots, underscores, and hyphens.',
    };
  }
  return { ok: true, value: topic };
}

function capText(value: string | null | undefined, limit: number): string | null {
  if (value == null) return null;
  return value.length > limit ? value.slice(0, limit) : value;
}

export function buildKafkaReplyMessage(input: KafkaReplyPublishInput): KafkaReplyMessage {
  const headers = input.responseHeaders ?? {};

  return {
    event_id: input.eventId,
    delivery_id: input.deliveryId,
    endpoint_id: input.endpointId,
    endpoint_name: input.endpointName ?? null,
    endpoint_url: input.endpointUrl,
    source: input.source,
    workspace: input.workspace,
    status: input.status,
    attempt: input.attempt,
    response_status: input.responseStatus,
    response_headers: headers,
    response_body: capText(input.responseBody, ATTEMPT_BODY_LIMIT),
    error: input.error,
    duration_ms: Math.max(0, Math.round(input.durationMs)),
    completed_at: input.completedAt,
    batch: Boolean(input.batch),
    batch_size: input.batchSize && input.batchSize > 0 ? input.batchSize : 1,
  };
}

export function shouldPublishKafkaReply(status: string, topic: string | null | undefined): boolean {
  if (!isKafkaReplyEnabled()) return false;
  if (!topic) return false;
  return status === 'success' || status === 'dead';
}

async function connectProducer(): Promise<Producer | null> {
  if (injectedPublisher) return null;
  const config = getKafkaReplyConfig();
  if (!config) return null;
  if (producer) return producer;
  if (producerConnecting) return producerConnecting;

  producerConnecting = (async () => {
    const kafka = new Kafka({
      clientId: config.clientId,
      brokers: config.brokers,
      ssl: config.ssl,
      sasl: config.sasl,
      logLevel: logLevel.ERROR,
    });
    const next = kafka.producer({
      allowAutoTopicCreation: false,
      idempotent: true,
    });
    await next.connect();
    producer = next;
    console.log(
      `[hookrelay] Kafka reply publisher connected (${config.brokers.join(', ')})`,
    );
    return next;
  })();

  try {
    return await producerConnecting;
  } catch (err) {
    producer = null;
    throw err;
  } finally {
    producerConnecting = null;
  }
}

async function publishToKafka(topic: string, key: string, value: string): Promise<void> {
  if (injectedPublisher) {
    await injectedPublisher.publish(topic, key, value);
    return;
  }
  const active = await connectProducer();
  if (!active) {
    throw new Error('Kafka reply publisher is not configured.');
  }
  await active.send({
    topic,
    acks: -1,
    messages: [{ key, value }],
  });
}

export async function startKafkaReplyPublisher(): Promise<void> {
  if (!getKafkaReplyConfig()) return;
  try {
    await connectProducer();
  } catch (err) {
    console.warn(
      `[hookrelay] Kafka reply publisher could not connect yet: ${(err as Error).message}`,
    );
  }
}

export async function stopKafkaReplyPublisher(): Promise<void> {
  const active = producer;
  producer = null;
  producerConnecting = null;
  if (active) {
    await active.disconnect().catch(() => {});
  }
}

async function markOutboxFailure(db: Pool, id: string, error: string): Promise<void> {
  await db.query(
    `UPDATE kafka_reply_outbox
     SET attempts = attempts + 1, last_error = $2, locked_by = NULL, locked_at = NULL
     WHERE id = $1`,
    [id, error.slice(0, 2000)],
  );
}

async function publishOutboxRow(
  db: Pool,
  row: { id: string; topic: string; message_key: string; payload: string },
): Promise<boolean> {
  try {
    await publishToKafka(row.topic, row.message_key, row.payload);
    await db.query('DELETE FROM kafka_reply_outbox WHERE id = $1', [row.id]);
    return true;
  } catch (err) {
    const message = (err as Error).message || 'Kafka publish failed';
    await markOutboxFailure(db, row.id, message).catch(() => {});
    console.warn(`[hookrelay] Kafka reply publish failed for ${row.id}: ${message}`);
    return false;
  }
}

export async function enqueueKafkaReply(db: Pool, input: KafkaReplyPublishInput): Promise<void> {
  if (!shouldPublishKafkaReply(input.status, input.topic)) {
    if (input.topic && !isKafkaReplyEnabled() && !warnedDisabled) {
      warnedDisabled = true;
      console.warn(
        '[hookrelay] Endpoint kafka_reply_topic is set, but HOOKRELAY_KAFKA_BROKERS is not configured. Reply publishing is off.',
      );
    }
    return;
  }

  const message = buildKafkaReplyMessage(input);
  const payload = JSON.stringify(message);
  const id = `kfk_${nanoid(12)}`;

  try {
    await db.query(
      `INSERT INTO kafka_reply_outbox (
         id, delivery_id, event_id, endpoint_id, topic, message_key, payload, locked_by, locked_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
      [id, input.deliveryId, input.eventId, input.endpointId, input.topic, input.eventId, payload, 'inline'],
    );
  } catch (err) {
    console.warn(
      `[hookrelay] Failed to queue Kafka reply for delivery ${input.deliveryId}: ${(err as Error).message}`,
    );
    return;
  }

  await publishOutboxRow(db, {
    id,
    topic: input.topic,
    message_key: input.eventId,
    payload,
  });
}

export async function drainKafkaReplyOutbox(db: Pool, workerId: string): Promise<number> {
  if (!isKafkaReplyEnabled()) return 0;

  const staleBefore = new Date(Date.now() - OUTBOX_LOCK_STALE_MS).toISOString();
  let claimed: Array<{ id: string; topic: string; message_key: string; payload: string }> = [];
  try {
    const res = await db.query<{ id: string; topic: string; message_key: string; payload: string }>(
      `UPDATE kafka_reply_outbox
       SET locked_by = $1, locked_at = NOW()
       WHERE id IN (
         SELECT id FROM kafka_reply_outbox
         WHERE locked_at IS NULL OR locked_at < $2::timestamptz
         ORDER BY created_at ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, topic, message_key, payload`,
      [workerId, staleBefore, OUTBOX_DRAIN_LIMIT],
    );
    claimed = res.rows;
  } catch (err) {
    console.warn(`[hookrelay] Kafka reply outbox drain failed: ${(err as Error).message}`);
    return 0;
  }

  let published = 0;
  for (const row of claimed) {
    if (await publishOutboxRow(db, row)) published++;
  }
  return published;
}
