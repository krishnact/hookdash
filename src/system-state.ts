export type SystemMode = 'up' | 'draining' | 'shutting_down';

export interface SystemStateSnapshot {
  mode: SystemMode;
  accepting_traffic: boolean;
  reason: string | null;
  updated_at: string | null;
  started_at: string;
}

class SystemStateManager {
  private mode: SystemMode = 'up';
  private reason: string | null = null;
  private updatedAt: string | null = null;
  private startedAt: string = new Date().toISOString();

  getState(): SystemStateSnapshot {
    return {
      mode: this.mode,
      accepting_traffic: this.mode === 'up',
      reason: this.reason,
      updated_at: this.updatedAt,
      started_at: this.startedAt,
    };
  }

  isReady(): boolean {
    return this.mode === 'up';
  }

  isDraining(): boolean {
    return this.mode === 'draining' || this.mode === 'shutting_down';
  }

  markDraining(reason?: string | null): SystemStateSnapshot {
    // Once shutting down, never revert back to draining.
    if (this.mode === 'shutting_down') {
      return this.getState();
    }
    this.mode = 'draining';
    const trimmed = reason?.trim();
    this.reason = trimmed ? trimmed : 'Manual drain requested';
    this.updatedAt = new Date().toISOString();
    return this.getState();
  }

  markUp(): SystemStateSnapshot {
    // Once shutting down, refusing to re-open traffic.
    if (this.mode === 'shutting_down') {
      return this.getState();
    }
    this.mode = 'up';
    this.reason = null;
    this.updatedAt = new Date().toISOString();
    return this.getState();
  }

  markShuttingDown(reason?: string | null): SystemStateSnapshot {
    this.mode = 'shutting_down';
    const trimmed = reason?.trim();
    this.reason = trimmed ? trimmed : 'Graceful shutdown in progress';
    this.updatedAt = new Date().toISOString();
    return this.getState();
  }

  reset(): void {
    this.mode = 'up';
    this.reason = null;
    this.updatedAt = null;
    this.startedAt = new Date().toISOString();
  }
}

export const systemState = new SystemStateManager();
