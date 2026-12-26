// ─── Event Status ───────────────────────────────────────────────
export type DeliveryStatus = 'pending' | 'success' | 'failed' | 'retrying' | 'dead' | 'transform_failed';
export type TransformFailurePolicy = 'passthrough' | 'park';
export type CircuitState = 'closed' | 'open' | 'half-open';
export type DrainPolicy = 'fifo' | 'lifo' | 'random';

// ─── Database Models ────────────────────────────────────────────
export interface Workspace {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export interface Source {
  id: string;
  workspace_id?: string;
  name: string;
  notes?: string | null;
  provider: string;
  signing_secret: string | null;
  rate_limit_count: number | null;
  rate_limit_window_sec: number | null;
  allow_get?: number; // 1 = accept GET webhooks, 0 = POST only
  active: number; // 1 = active, 0 = disabled
  created_at: string;
}

export interface Endpoint {
  id: string;
  workspace_id?: string;
  url: string;
  name?: string | null;
  notes?: string | null;
  http_method?: 'POST' | 'GET';
  event_filter: string | null;   // JSON array of glob patterns
  headers: string | null;         // JSON object of custom headers
  timeout_ms: number;
  connect_timeout_ms?: number;
  allow_insecure_tls?: number;
  max_retries: number;
  rate_limit_count: number | null;
  rate_limit_window_sec: number | null;
  max_in_flight: number | null;
  initial_delay_ms?: number;
  drain_policy: DrainPolicy;
  batch_size: number | null;
  batch_window_ms: number | null;
  transform_script: string | null;
  transform_failure_policy?: TransformFailurePolicy;
  kafka_reply_topic?: string | null;
  domain_id?: string | null;
  event_type?: string | null;
  dynamic?: number;
  active: number;
  circuit_state: CircuitState;
  circuit_failure_count: number;
  circuit_last_failure_at: string | null;
  created_at: string;
}

export interface WebhookEvent {
  id: string;
  source_id: string;
  event_type: string | null;
  headers: string;    // JSON
  body: string;       // Raw body
  content_type: string | null;
  signature_valid: number | null;  // 1, 0, or null
  auth_token_valid?: number;
  received_at: string;
}

export interface Delivery {
  id: string;
  event_id: string;
  endpoint_id: string;
  status: DeliveryStatus;
  attempts: number;
  next_retry_at: string | null;
  first_eligible_at?: string | null;
  locked_by: string | null;
  locked_at: string | null;
  last_status_code: number | null;
  last_response_body: string | null;
  last_error: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface DeliveryAttempt {
  id: string;
  delivery_id: string;
  attempt: number;
  status: 'success' | 'failed';
  request_method: string;
  request_url: string;
  request_headers: Record<string, string>;
  request_body: string | null;
  response_status: number | null;
  response_headers: Record<string, string>;
  response_body: string | null;
  error: string | null;
  duration_ms: number | null;
  attempted_at: string;
}

// ─── API Response Types ─────────────────────────────────────────
export interface EventEndpointSummary {
  id: string;
  name: string | null;
  url: string;
}

export interface EventWithSource extends WebhookEvent {
  source_name: string;
  source_provider: string;
  delivery_count: number;
  success_count: number;
  failed_count: number;
  pending_count?: number;
  retrying_count?: number;
  dead_count?: number;
  transform_failed_count?: number;
  endpoints?: EventEndpointSummary[];
  last_attempt_at?: string | null;
  next_attempt_at?: string | null;
  last_completed_at?: string | null;
  duration_ms?: number | null;
}

export interface DeliveryWithDetails extends Delivery {
  endpoint_url: string;
  event_type: string | null;
  source_name: string;
}

export interface Stats {
  total_events: number;
  events_today: number;
  total_deliveries: number;
  successful_deliveries: number;
  failed_deliveries: number;
  dead_deliveries: number;
  pending_deliveries: number;
  success_rate: number;
  events_per_hour: { hour: string; count: number }[];
  top_sources: { name: string; count: number }[];
  top_event_types: { type: string; count: number }[];
  range_from?: string | null;
  range_to?: string | null;
  bucket?: 'hour' | 'day';
}

// ─── Config Types ───────────────────────────────────────────────
export interface SourceConfig {
  name: string;
  notes?: string;
  provider: string;
  signing_secret?: string;
  rate_limit?: RateLimitConfig;
  allow_get?: boolean;
}

export interface RateLimitConfig {
  count: number;
  window_sec: number;
}

export interface BatchConfig {
  size: number;
  window_ms: number;
}

export interface EndpointConfig {
  url: string;
  name?: string;
  notes?: string;
  events?: string[];
  headers?: Record<string, string>;
  timeout_ms?: number;
  connect_timeout_ms?: number;
  allow_insecure_tls?: boolean;
  max_retries?: number;
  rate_limit?: RateLimitConfig;
  max_in_flight?: number;
  initial_delay_ms?: number;
  drain_policy?: DrainPolicy;
  batch?: BatchConfig;
  transform?: string;
  transform_failure_policy?: TransformFailurePolicy;
  kafka_reply_topic?: string | null;
  domain_id?: string | null;
  event_type?: string | null;
  dynamic?: boolean;
  http_method?: 'POST' | 'GET';
}

export interface RouterConfig {
  name: string;
  notes?: string;
  events?: string[];
  transform?: string;
  transform_failure_policy?: TransformFailurePolicy;
  sources: string[];
  endpoints: string[];
  active?: boolean;
  is_default?: boolean;
}

export interface RedisConfig {
  url: string;
  key_prefix: string;
}

export interface RetentionConfig {
  enabled: boolean;
  retention_days: number;
  keep_dead_letter: boolean;
  cleanup_interval_minutes: number;
  batch_size: number;
}

export interface ServerConfig {
  port: number;
  host: string;
}

export interface DatabaseConfig {
  url: string;
  pool_size: number;
}

export interface DeliveryConfig {
  poll_interval: number;
  concurrency: number;
  default_max_in_flight: number;
  default_timeout: number;
  default_max_retries: number;
  retry_base_delay_ms: number;
  retry_max_delay_ms: number;
  retry_jitter_factor: number;
  retry_backoff_multiplier: number;
  circuit_failure_threshold: number;
  circuit_cooldown_ms: number;
}

export interface LoggingRotateConfig {
  size: number | string;
  frequency: 'daily' | 'hourly' | number;
  count: number;
}

export interface LoggingConfig {
  level: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
  format: 'json' | 'pretty';
  file?: string;
  rotate: LoggingRotateConfig;
}

export interface HookRelayConfig {
  server: ServerConfig;
  database: DatabaseConfig;
  delivery: DeliveryConfig;
  redis: RedisConfig;
  retention: RetentionConfig;
  logging?: LoggingConfig;
  sources: SourceConfig[];
  endpoints: EndpointConfig[];
  routers: RouterConfig[];
}

// ─── Provider Interface ─────────────────────────────────────────
export interface WebhookProvider {
  name: string;
  verify(secret: string, headers: Record<string, string>, rawBody: Buffer): boolean;
  extractEventType(headers: Record<string, string>, body: unknown): string | null;
}

// ─── SSE Event ──────────────────────────────────────────────────
export interface SSEEvent {
  type: 'event:new' | 'delivery:update' | 'stats:update';
  data: unknown;
}

// ─── Pagination ─────────────────────────────────────────────────
export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  page: number;
  per_page: number;
  total_pages: number;
}

export interface PaginationQuery {
  page?: number;
  per_page?: number;
  source?: string;
  status?: string;
  event_type?: string;
  from?: string;
  to?: string;
  search?: string;
}
