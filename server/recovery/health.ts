import type {
  CircuitBreakerState,
  RecoveryProgressEvent,
  RecoveryProgressEventType,
  RootCauseDiagnosis,
  ServiceHealthRecord,
} from './types.ts';

export interface CircuitBreakerConfig {
  failureThreshold: number;
  cooldownMs: number;
  halfOpenMaxProbes: number;
}

const DEFAULT_BREAKER_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 3,
  cooldownMs: 15_000,
  halfOpenMaxProbes: 1,
};

const NON_TRIPPING_CATEGORIES = new Set([
  'auth_or_permission',
  'validation_error',
  'sandbox_unavailable',
  'cancelled',
]);

export function computeExponentialBackoffMs(
  attempt: number,
  opts?: {
    baseMs?: number;
    maxMs?: number;
    retryAfterMs?: number;
    jitterFraction?: number;
  },
): number {
  const baseMs = Math.max(50, opts?.baseMs ?? 500);
  const maxMs = Math.max(baseMs, opts?.maxMs ?? 6000);
  if (
    typeof opts?.retryAfterMs === 'number' &&
    Number.isFinite(opts.retryAfterMs) &&
    opts.retryAfterMs > 0
  ) {
    return Math.min(maxMs, Math.max(baseMs, Math.round(opts.retryAfterMs)));
  }

  const exponential = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  const jitterRatio =
    typeof opts?.jitterFraction === 'number'
      ? Math.max(0, Math.min(1, opts.jitterFraction))
      : Math.random();
  const jitter = Math.round(exponential * 0.25 * jitterRatio);
  return Math.min(maxMs, exponential + jitter);
}

type RecoveryEventListener = (event: RecoveryProgressEvent) => void;

export class ServiceHealthMonitor {
  private readonly config: CircuitBreakerConfig;
  private readonly services = new Map<string, ServiceHealthRecord>();
  private readonly halfOpenInFlight = new Map<string, number>();
  private readonly recentDiagnoses: RootCauseDiagnosis[] = [];
  private readonly recentEvents: RecoveryProgressEvent[] = [];
  private readonly listeners = new Set<RecoveryEventListener>();

  constructor(config?: Partial<CircuitBreakerConfig>) {
    this.config = {
      ...DEFAULT_BREAKER_CONFIG,
      ...config,
    };
  }

  private getOrCreate(serviceId: string): ServiceHealthRecord {
    let existing = this.services.get(serviceId);
    if (!existing) {
      existing = {
        serviceId,
        state: 'CLOSED',
        failureCount: 0,
        consecutiveFailures: 0,
        successCount: 0,
        lastFailureAt: null,
        lastSuccessAt: null,
        openedAt: null,
        cooldownUntil: null,
        totalTrips: 0,
      };
      this.services.set(serviceId, existing);
    }
    return existing;
  }

  subscribe(listener: RecoveryEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emitEvent(
    type: RecoveryProgressEventType,
    detail: string,
    extra?: {
      runId?: string;
      sessionId?: string;
      serviceId?: string;
      metadata?: Record<string, unknown>;
    },
  ): RecoveryProgressEvent {
    const event: RecoveryProgressEvent = {
      type,
      timestamp: Date.now(),
      detail,
      ...(extra ?? {}),
    };
    this.recentEvents.unshift(event);
    if (this.recentEvents.length > 60) {
      this.recentEvents.length = 60;
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore subscriber failures
      }
    }
    return event;
  }

  recordDiagnosis(
    diagnosis: RootCauseDiagnosis,
    meta?: { runId?: string; sessionId?: string },
  ): void {
    this.recentDiagnoses.unshift(diagnosis);
    if (this.recentDiagnoses.length > 40) {
      this.recentDiagnoses.length = 40;
    }
    this.emitEvent('diagnosis', diagnosis.summary, {
      runId: meta?.runId,
      sessionId: meta?.sessionId,
      serviceId: diagnosis.capabilityOrService,
      metadata: {
        category: diagnosis.category,
        errorCode: diagnosis.errorCode,
        retryable: diagnosis.retryable,
      },
    });
  }

  canExecute(
    serviceId: string,
    nowMs = Date.now(),
  ): {
    allowed: boolean;
    state: CircuitBreakerState;
    retryAfterMs?: number;
  } {
    const rec = this.getOrCreate(serviceId);

    if (rec.state === 'OPEN') {
      const cooldownMs = rec.cooldownUntil ? Date.parse(rec.cooldownUntil) : 0;
      if (nowMs >= cooldownMs) {
        rec.state = 'HALF_OPEN';
        this.halfOpenInFlight.set(serviceId, 1);
        this.emitEvent(
          'circuit_half_open',
          `Circuit breaker for "${serviceId}" moved to HALF_OPEN for bounded probe.`,
          { serviceId },
        );
        return { allowed: true, state: 'HALF_OPEN' };
      }
      return {
        allowed: false,
        state: 'OPEN',
        retryAfterMs: Math.max(0, cooldownMs - nowMs),
      };
    }

    if (rec.state === 'HALF_OPEN') {
      const inFlight = this.halfOpenInFlight.get(serviceId) ?? 0;
      if (inFlight >= this.config.halfOpenMaxProbes) {
        return {
          allowed: false,
          state: 'HALF_OPEN',
          retryAfterMs: 1000,
        };
      }
      this.halfOpenInFlight.set(serviceId, inFlight + 1);
      return { allowed: true, state: 'HALF_OPEN' };
    }

    return { allowed: true, state: 'CLOSED' };
  }

  recordSuccess(serviceId: string, nowMs = Date.now()): ServiceHealthRecord {
    const rec = this.getOrCreate(serviceId);
    const prevState = rec.state;
    rec.successCount += 1;
    rec.consecutiveFailures = 0;
    rec.lastSuccessAt = new Date(nowMs).toISOString();
    rec.openedAt = null;
    rec.cooldownUntil = null;
    rec.state = 'CLOSED';
    this.halfOpenInFlight.delete(serviceId);

    if (prevState !== 'CLOSED') {
      this.emitEvent(
        'circuit_closed',
        `Circuit breaker for "${serviceId}" recovered and CLOSED after healthy response.`,
        { serviceId },
      );
    }
    return { ...rec };
  }

  recordFailure(
    serviceId: string,
    diagnosis: RootCauseDiagnosis,
    nowMs = Date.now(),
  ): ServiceHealthRecord {
    const rec = this.getOrCreate(serviceId);
    rec.failureCount += 1;
    rec.lastFailureAt = new Date(nowMs).toISOString();
    rec.lastErrorMessage = diagnosis.summary;
    rec.lastDiagnosis = diagnosis;
    this.halfOpenInFlight.delete(serviceId);

    // Deterministic policy/validation/cancelled errors must not trip infrastructure circuits
    if (NON_TRIPPING_CATEGORIES.has(diagnosis.category)) {
      return { ...rec };
    }

    rec.consecutiveFailures += 1;

    if (rec.state === 'HALF_OPEN') {
      rec.state = 'OPEN';
      rec.totalTrips += 1;
      rec.openedAt = new Date(nowMs).toISOString();
      rec.cooldownUntil = new Date(nowMs + this.config.cooldownMs).toISOString();
      this.emitEvent(
        'circuit_opened',
        `Half-open probe failed for "${serviceId}"; circuit re-OPENED for ${Math.round(this.config.cooldownMs / 1000)}s.`,
        {
          serviceId,
          metadata: {
            category: diagnosis.category,
            consecutiveFailures: rec.consecutiveFailures,
          },
        },
      );
      return { ...rec };
    }

    if (
      rec.state === 'CLOSED' &&
      rec.consecutiveFailures >= this.config.failureThreshold
    ) {
      rec.state = 'OPEN';
      rec.totalTrips += 1;
      rec.openedAt = new Date(nowMs).toISOString();
      rec.cooldownUntil = new Date(nowMs + this.config.cooldownMs).toISOString();
      this.emitEvent(
        'circuit_opened',
        `Circuit breaker OPENED for "${serviceId}" after ${rec.consecutiveFailures} consecutive failures (${diagnosis.category}).`,
        {
          serviceId,
          metadata: {
            category: diagnosis.category,
            consecutiveFailures: rec.consecutiveFailures,
          },
        },
      );
    }

    return { ...rec };
  }

  resetCircuit(serviceId: string): ServiceHealthRecord {
    const rec = this.getOrCreate(serviceId);
    const prev = rec.state;
    rec.state = 'CLOSED';
    rec.consecutiveFailures = 0;
    rec.openedAt = null;
    rec.cooldownUntil = null;
    this.halfOpenInFlight.delete(serviceId);
    if (prev !== 'CLOSED') {
      this.emitEvent(
        'circuit_closed',
        `Circuit breaker for "${serviceId}" manually reset to CLOSED.`,
        { serviceId },
      );
    }
    return { ...rec };
  }

  getServiceHealth(serviceId: string, nowMs = Date.now()): ServiceHealthRecord {
    const rec = this.getOrCreate(serviceId);
    if (rec.state === 'OPEN' && rec.cooldownUntil) {
      const cooldownMs = Date.parse(rec.cooldownUntil);
      if (nowMs >= cooldownMs) {
        return { ...rec, state: 'HALF_OPEN' };
      }
    }
    return { ...rec };
  }

  getHealthSnapshot(nowMs = Date.now()): {
    services: ServiceHealthRecord[];
    recentDiagnoses: RootCauseDiagnosis[];
    recentEvents: RecoveryProgressEvent[];
  } {
    for (const core of ['gemini', 'groq', 'windows_companion']) {
      this.getOrCreate(core);
    }
    const services = Array.from(this.services.keys()).map((id) =>
      this.getServiceHealth(id, nowMs),
    );
    return {
      services,
      recentDiagnoses: [...this.recentDiagnoses],
      recentEvents: [...this.recentEvents],
    };
  }

  resetAllForTests(): void {
    this.services.clear();
    this.halfOpenInFlight.clear();
    this.recentDiagnoses.length = 0;
    this.recentEvents.length = 0;
  }
}

export const defaultServiceHealthMonitor = new ServiceHealthMonitor();
