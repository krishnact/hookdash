export interface RetryOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterFactor?: number;
  backoffMultiplier?: number;
}

export const DEFAULT_RETRY_OPTIONS: Required<RetryOptions> = {
  baseDelayMs: 1000, // 1 second
  maxDelayMs: 3600_000, // 1 hour
  jitterFactor: 0.25,
  backoffMultiplier: 2,
};

/**
 * Calculates exponential backoff delay with jitter.
 * Formula: min(baseDelay * backoffMultiplier^attempt, maxDelay) + jitter
 */
export function getNextRetryDelay(attempt: number, options: RetryOptions = {}): number {
  const baseDelay = options.baseDelayMs ?? DEFAULT_RETRY_OPTIONS.baseDelayMs;
  const maxDelay = options.maxDelayMs ?? DEFAULT_RETRY_OPTIONS.maxDelayMs;
  const jitterFactor = options.jitterFactor ?? DEFAULT_RETRY_OPTIONS.jitterFactor;
  const backoffMultiplier = options.backoffMultiplier ?? DEFAULT_RETRY_OPTIONS.backoffMultiplier;

  const exponential = baseDelay * Math.pow(backoffMultiplier, attempt);
  const capped = Math.min(exponential, maxDelay);
  const jitter = capped * jitterFactor * Math.random();

  return capped + jitter;
}

/**
 * Determines if a request should be retried based on status code.
 * Retry on 5xx server errors and network errors (e.g. status code 0 or -1).
 * Do NOT retry on 4xx client errors (unauthorized, bad request, etc.), except for 429 Too Many Requests.
 */
export function shouldRetry(statusCode: number): boolean {
  if (statusCode === 0 || statusCode === -1) return true; // network errors, timeouts
  if (statusCode === 429) return true; // rate limited, retry later
  if (statusCode >= 500 && statusCode < 600) return true; // server errors
  return false;
}
