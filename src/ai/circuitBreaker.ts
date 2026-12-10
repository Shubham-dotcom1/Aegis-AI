export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

interface ModelCircuitEntry {
  failures: number;
  openedAt: number | null;
  halfOpenAttempted: boolean;
}

export class ModelCircuitBreaker {
  private readonly entries = new Map<string, ModelCircuitEntry>();
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  constructor(options?: { failureThreshold?: number; cooldownMs?: number }) {
    this.failureThreshold = Math.max(2, options?.failureThreshold ?? 4);
    this.cooldownMs = Math.max(1000, options?.cooldownMs ?? 30000);
  }

  public getState(model: string, now = Date.now()): CircuitState {
    const entry = this.entries.get(model);
    if (!entry || entry.openedAt === null) return 'CLOSED';
    if (now - entry.openedAt >= this.cooldownMs) {
      return 'HALF_OPEN';
    }
    return 'OPEN';
  }

  public canExecute(model: string, now = Date.now()): boolean {
    const state = this.getState(model, now);
    if (state === 'CLOSED') return true;
    if (state === 'OPEN') return false;

    const entry = this.entries.get(model)!;
    if (entry.halfOpenAttempted) return false;
    entry.halfOpenAttempted = true;
    return true;
  }

  public recordSuccess(model: string): void {
    this.entries.delete(model);
  }

  /**
   * Records only retryable upstream failures (`RATE_LIMIT`, `TIMEOUT`, `TRANSIENT`).
   * Client `4xx` / guardrail errors must never trip the circuit breaker.
   */
  public recordFailure(model: string, retryable: boolean, now = Date.now()): void {
    if (!retryable) return;
    const prev = this.entries.get(model) || {
      failures: 0,
      openedAt: null,
      halfOpenAttempted: false,
    };

    const failures = prev.failures + 1;
    if (failures >= this.failureThreshold || prev.openedAt !== null) {
      this.entries.set(model, {
        failures,
        openedAt: now,
        halfOpenAttempted: false,
      });
    } else {
      this.entries.set(model, {
        failures,
        openedAt: null,
        halfOpenAttempted: false,
      });
    }
  }

  public reset(): void {
    this.entries.clear();
  }
}

export const defaultModelCircuitBreaker = new ModelCircuitBreaker();
