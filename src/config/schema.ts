import { z } from 'zod';

export const SUPPORTED_PROVIDERS = ['stripe', 'github', 'twilio', 'shopify', 'generic'] as const;
export const DRAIN_POLICIES = ['fifo', 'lifo', 'random'] as const;
export const SOURCE_NAME_REGEX = /^[a-z0-9-]+$/;

export const rateLimitSchema = z.object({
  count: z.number().int().min(1).max(100000),
  window_sec: z.number().int().min(1).max(86400),
});

export const batchConfigSchema = z.object({
  size: z.number().int().min(2).max(500),
  window_ms: z.number().int().min(100).max(300000),
});

export const DOMAIN_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export const domainIdSchema = z.string().trim().min(1).max(64).regex(
  DOMAIN_ID_REGEX,
  'Domain ID must start with a letter or number and contain only letters, numbers, dots, underscores, or hyphens.',
);

const endpointConfigSchema = z.object({
  url: z.string().url(),
  name: z.string().max(120).optional(),
  notes: z.string().max(4000).optional(),
  events: z.array(z.string()).optional(),
  headers: z.record(z.string()).optional(),
  timeout_ms: z.number().int().min(1000).max(120000).optional(),
  connect_timeout_ms: z.number().int().min(100).max(120000).optional(),
  allow_insecure_tls: z.boolean().optional(),
  max_retries: z.number().int().min(0).max(50).optional(),
  rate_limit: rateLimitSchema.optional(),
  max_in_flight: z.number().int().min(1).max(500).optional(),
  initial_delay_ms: z.number().int().min(0).max(86400000).default(0).optional(),
  drain_policy: z.enum(DRAIN_POLICIES).default('fifo').optional(),
  batch: batchConfigSchema.optional(),
  transform: z.string().max(10000).optional(),
  transform_failure_policy: z.enum(['passthrough', 'park']).optional(),
  kafka_reply_topic: z.string().max(249).optional().nullable(),
  dynamic: z.boolean().optional(),
  domain_id: domainIdSchema.optional().nullable(),
  event_type: z.string().trim().max(200).optional().nullable(),
  http_method: z.enum(['POST', 'GET']).optional(),
});

const sourceConfigSchema = z.object({
  name: z.string().min(1).regex(SOURCE_NAME_REGEX, 'Source name must be lowercase alphanumeric with hyphens'),
  notes: z.string().max(4000).optional(),
  provider: z.enum(SUPPORTED_PROVIDERS).default('generic'),
  signing_secret: z.string().optional(),
  rate_limit: rateLimitSchema.optional(),
  allow_get: z.boolean().optional(),
});

const routerConfigSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(120)
    .regex(SOURCE_NAME_REGEX, 'Router name must be lowercase alphanumeric with hyphens'),
  notes: z.string().max(4000).optional(),
  events: z.array(z.string()).optional(),
  transform: z.string().max(10000).optional(),
  transform_failure_policy: z.enum(['passthrough', 'park']).optional(),
  sources: z.array(z.string().min(1)).default([]),
  endpoints: z.array(z.string().url()).default([]),
  active: z.boolean().optional(),
  is_default: z.boolean().optional(),
});

export const deliverySettingsBaseSchema = z.object({
  poll_interval: z.number().int().min(100).max(60000).default(1000),
  concurrency: z.number().int().min(1).max(500).default(25),
  default_max_in_flight: z.number().int().min(0).max(500).default(5),
  default_timeout: z.number().int().min(1000).max(120000).default(30000),
  default_max_retries: z.number().int().min(0).max(50).default(8),
  retry_base_delay_ms: z.number().int().min(100).max(3600000).default(1000),
  retry_max_delay_ms: z.number().int().min(100).max(86400000).default(3600000),
  retry_jitter_factor: z.number().min(0).max(1).default(0.25),
  retry_backoff_multiplier: z.number().min(1).max(10).default(2),
  circuit_failure_threshold: z.number().int().min(1).max(100).default(5),
  circuit_cooldown_ms: z.number().int().min(1000).max(3600000).default(60000),
});

export const deliverySettingsSchema = deliverySettingsBaseSchema.refine(
  (d) => d.retry_max_delay_ms >= d.retry_base_delay_ms,
  {
    message: 'retry_max_delay_ms must be greater than or equal to retry_base_delay_ms',
    path: ['retry_max_delay_ms'],
  },
);

const logSizeSchema = z.union([
  z.number().positive(),
  z.string().regex(/^\d+(\.\d+)?(k|m|g)?$/i, 'size must be megabytes or a string like 10m, 512k, or 1g'),
]);

export const loggingSchema = z.object({
  level: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  format: z.enum(['json', 'pretty']).default('pretty'),
  file: z.string().min(1).optional(),
  rotate: z.object({
    size: logSizeSchema.default('10m'),
    frequency: z.union([z.enum(['daily', 'hourly']), z.number().int().min(1000)]).default('daily'),
    count: z.number().int().min(1).max(1000).default(7),
  }).default({}),
});

export const retentionSettingsBaseSchema = z.object({
  enabled: z.boolean().default(true),
  retention_days: z.number().int().min(1).max(3650).default(30),
  keep_dead_letter: z.boolean().default(true),
  cleanup_interval_minutes: z.number().int().min(5).max(1440).default(60),
  batch_size: z.number().int().min(50).max(5000).default(500),
});

export const configSchema = z.object({
  server: z.object({
    port: z.number().int().min(1).max(65535).default(9090),
    host: z.string().default('0.0.0.0'),
  }).default({}),

  database: z.object({
    url: z.string().min(1).default('postgres://hookrelay:hookrelay@localhost:5432/hookrelay'),
    pool_size: z.number().int().min(1).max(200).default(20),
  }).default({}),

  delivery: deliverySettingsBaseSchema.default({}).pipe(deliverySettingsSchema),

  redis: z.object({
    url: z.string().min(1).default('redis://localhost:6379'),
    key_prefix: z.string().min(1).default('hookrelay:rl'),
  }).default({}),

  retention: retentionSettingsBaseSchema.default({}),

  logging: loggingSchema.default({}),

  sources: z.array(sourceConfigSchema).default([]),
  endpoints: z.array(endpointConfigSchema).default([]),
  routers: z.array(routerConfigSchema).default([]),
}).superRefine((cfg, ctx) => {
  const checkTimeout = (endpoint: { timeout_ms?: number; connect_timeout_ms?: number }, path: (string | number)[]) => {
    const total = endpoint.timeout_ms ?? cfg.delivery.default_timeout;
    if (endpoint.connect_timeout_ms != null && endpoint.connect_timeout_ms > total) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...path, 'connect_timeout_ms'],
        message: `connect_timeout_ms must be less than or equal to timeout_ms (${total})`,
      });
    }
  };
  cfg.endpoints.forEach((endpoint, endpointIndex) => {
    checkTimeout(endpoint, ['endpoints', endpointIndex]);
  });
});

export type ValidatedConfig = z.infer<typeof configSchema>;
