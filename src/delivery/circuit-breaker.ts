import type { Pool } from 'pg';
import type { CircuitState } from '../types/index.js';

export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
}

export class CircuitBreaker {
  private db: Pool;
  private failureThreshold = 5;
  private cooldownMs = 60000;

  constructor(db: Pool, options: CircuitBreakerOptions = {}) {
    this.db = db;
    this.configure(options);
  }

  configure(options: CircuitBreakerOptions): void {
    if (options.failureThreshold !== undefined) {
      this.failureThreshold = options.failureThreshold;
    }
    if (options.cooldownMs !== undefined) {
      this.cooldownMs = options.cooldownMs;
    }
  }

  async canDeliver(endpointId: string): Promise<boolean> {
    const res = await this.db.query<{
      circuit_state: CircuitState;
      circuit_last_failure_at: Date | string | null;
    }>(
      'SELECT circuit_state, circuit_last_failure_at FROM endpoints WHERE id = $1',
      [endpointId],
    );

    const row = res.rows[0];
    if (!row) return false;

    if (row.circuit_state === 'closed' || row.circuit_state === 'half-open') {
      return true;
    }

    if (row.circuit_state === 'open' && row.circuit_last_failure_at) {
      const lastFailure =
        row.circuit_last_failure_at instanceof Date
          ? row.circuit_last_failure_at.getTime()
          : Date.parse(row.circuit_last_failure_at);
      if (Date.now() - lastFailure >= this.cooldownMs) {
        await this.db.query(
          "UPDATE endpoints SET circuit_state = 'half-open' WHERE id = $1 AND circuit_state = 'open'",
          [endpointId],
        );
        return true;
      }
    }

    return false;
  }

  async recordSuccess(endpointId: string): Promise<void> {
    await this.db.query(
      `UPDATE endpoints
       SET circuit_state = 'closed',
           circuit_failure_count = 0,
           circuit_last_failure_at = NULL
       WHERE id = $1`,
      [endpointId],
    );
  }

  async recordFailure(endpointId: string): Promise<void> {
    await this.db.query(
      `UPDATE endpoints
       SET circuit_failure_count = circuit_failure_count + 1,
           circuit_last_failure_at = NOW(),
           circuit_state = CASE
             WHEN circuit_state = 'half-open' OR circuit_failure_count + 1 >= $2 THEN 'open'
             ELSE circuit_state
           END
       WHERE id = $1`,
      [endpointId, this.failureThreshold],
    );
  }
}
