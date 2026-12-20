import { describe, it, expect } from 'vitest';
import {
  getPayloadField,
  matchesPayloadFilter,
  normalizePayloadFilters,
  parsePathSegments,
} from '../src/delivery/payload-filter.js';
import { buildEventFilterClause } from '../src/api/events.js';

describe('payload-filter helpers & PostgreSQL JSONB filter builder', () => {
  it('parses dot paths and safely reads nested objects and arrays', () => {
    const payload = {
      data: { object: { currency: 'usd', amount: 4200, note: null } },
      items: [{ sku: 'A-1' }, { sku: 'B-2' }],
    };

    expect(parsePathSegments('$.data.object.currency')).toEqual(['data', 'object', 'currency']);
    expect(parsePathSegments('')).toBeNull();
    expect(getPayloadField(payload, 'data.object.currency')).toBe('usd');
    expect(getPayloadField(payload, 'items.1.sku')).toBe('B-2');
    expect(getPayloadField(payload, 'data.missing', 'fallback')).toBe('fallback');
    expect(getPayloadField(payload, 'data.object.note')).toBeNull();
  });

  it('evaluates all payload filter operators accurately', () => {
    const payload = {
      user: { email: 'alice@example.com', plan: 'pro' },
      amount: 1500,
    };

    expect(matchesPayloadFilter(payload, { path: 'user.plan', op: 'eq', value: 'pro' })).toBe(true);
    expect(matchesPayloadFilter(payload, { path: 'user.plan', op: 'neq', value: 'free' })).toBe(true);
    expect(matchesPayloadFilter(payload, { path: 'user.email', op: 'contains', value: 'EXAMPLE' })).toBe(true);
    expect(matchesPayloadFilter(payload, { path: 'user.email', op: 'exists' })).toBe(true);
    expect(matchesPayloadFilter(payload, { path: 'user.phone', op: 'not_exists' })).toBe(true);
    expect(matchesPayloadFilter(payload, { path: 'amount', op: 'gt', value: '1000' })).toBe(true);
    expect(matchesPayloadFilter(payload, { path: 'amount', op: 'gte', value: '1500' })).toBe(true);
    expect(matchesPayloadFilter(payload, { path: 'amount', op: 'lt', value: '2000' })).toBe(true);
    expect(matchesPayloadFilter(payload, { path: 'amount', op: 'lte', value: '1499' })).toBe(false);
  });

  it('normalizes both JSON array and flat query param payload filters', () => {
    const rules = normalizePayloadFilters({
      payload_filter: JSON.stringify([
        { path: 'data.currency', op: 'eq', value: 'usd' },
        { path: 'data.note', op: 'exists' },
      ]),
      payload_path: 'data.amount',
      payload_op: 'gte',
      payload_value: '500',
    });

    expect(rules).toEqual([
      { path: 'data.currency', op: 'eq', value: 'usd' },
      { path: 'data.note', op: 'exists', value: undefined },
      { path: 'data.amount', op: 'gte', value: '500' },
    ]);
  });

  it('generates safe pg_input_is_valid JSONB predicates for PostgreSQL 19', () => {
    const { whereClause, params } = buildEventFilterClause({
      source: 'stripe',
      payload_filter: [
        { path: 'data.object.currency', op: 'eq', value: 'usd' },
        { path: 'data.object.amount', op: 'gte', value: '1000' },
        { path: 'data.object.email', op: 'contains', value: '@acme' },
        { path: 'data.object.receipt', op: 'exists' },
        { path: 'data.object.error', op: 'not_exists' },
      ],
    });

    expect(whereClause).toContain("pg_input_is_valid(e.body, 'jsonb')");
    expect(whereClause).toContain('e.body::jsonb #>> $2::text[]');
    expect(whereClause).toContain("pg_input_is_valid(e.body::jsonb #>> $4::text[], 'numeric')");
    expect(whereClause).toContain('::numeric >= $5::numeric');
    expect(whereClause).toContain('ILIKE $7');
    expect(whereClause).toContain('e.body::jsonb #> $8::text[]) IS NOT NULL');
    expect(whereClause).toContain('e.body::jsonb #> $9::text[]) IS NULL');
    expect(params).toEqual([
      'stripe',
      ['data', 'object', 'currency'],
      'usd',
      ['data', 'object', 'amount'],
      1000,
      ['data', 'object', 'email'],
      '%@acme%',
      ['data', 'object', 'receipt'],
      ['data', 'object', 'error'],
    ]);
  });
});
