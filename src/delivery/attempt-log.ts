import { nanoid } from 'nanoid';
import type { Pool } from 'pg';
import { sanitizeDeliveryHeaders } from './http-client.js';

export const ATTEMPT_BODY_LIMIT = 1_000_000;
export const ATTEMPT_HEADER_LIMIT = 64_000;
export const ATTEMPT_URL_LIMIT = 16_384;

export interface DeliveryAttemptRecord {
  deliveryId: string;
  attempt: number;
  status: 'success' | 'failed';
  requestMethod: 'GET' | 'POST';
  requestUrl: string;
  requestHeaders: Record<string, string>;
  requestBody: string | null;
  responseStatus: number | null;
  responseHeaders: Record<string, string> | null;
  responseBody: string | null;
  error: string | null;
  durationMs: number;
  attemptedAt: string;
}

function capText(value: string | null | undefined, limit: number): string | null {
  if (value == null) return null;
  return value.length > limit ? value.slice(0, limit) : value;
}

function headersJson(headers: Record<string, string> | null | undefined): string | null {
  if (!headers) return null;
  return capText(JSON.stringify(headers), ATTEMPT_HEADER_LIMIT);
}

export function snapshotRequestHeaders(headers: Record<string, string>): Record<string, string> {
  return sanitizeDeliveryHeaders(headers);
}

export async function recordDeliveryAttempt(db: Pool, record: DeliveryAttemptRecord): Promise<void> {
  try {
    await db.query(
      `INSERT INTO delivery_attempts (
         id, delivery_id, attempt, status, request_method, request_url,
         request_headers, request_body, response_status, response_headers,
         response_body, error, duration_ms, attempted_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        `att_${nanoid()}`,
        record.deliveryId,
        record.attempt,
        record.status,
        record.requestMethod,
        capText(record.requestUrl, ATTEMPT_URL_LIMIT) ?? '',
        headersJson(snapshotRequestHeaders(record.requestHeaders)) ?? '{}',
        capText(record.requestBody, ATTEMPT_BODY_LIMIT),
        record.responseStatus,
        headersJson(record.responseHeaders),
        capText(record.responseBody, ATTEMPT_BODY_LIMIT),
        record.error,
        Math.max(0, Math.round(record.durationMs)),
        record.attemptedAt,
      ],
    );
  } catch (err) {
    console.warn(
      `[hookrelay] Failed to record delivery attempt ${record.attempt} for ${record.deliveryId}:`,
      (err as Error).message,
    );
  }
}

export function parseStoredHeaders(raw: unknown): Record<string, string> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value == null) continue;
      out[key] = String(value);
    }
    return out;
  }
  if (typeof raw !== 'string') return {};
  try {
    return parseStoredHeaders(JSON.parse(raw));
  } catch {
    return {};
  }
}
