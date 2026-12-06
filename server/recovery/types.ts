export type FailureCategory =
  | 'transient_network'
  | 'rate_limit'
  | 'timeout'
  | 'provider_unavailable'
  | 'auth_or_permission'
  | 'validation_error'
  | 'capability_unavailable'
  | 'companion_disconnected'
  | 'sandbox_unavailable'
  | 'dependency_missing'
  | 'skill_defect'
  | 'partial_execution'
  | 'cancelled'
  | 'unknown';

export type FailureSeverity = 'low' | 'medium' | 'high' | 'critical';

export type RootCauseComponent =
  | 'gateway'
  | 'orchestrator'
  | 'capability_registry'
  | 'windows_companion'
  | 'dynamic_skill'
  | 'sandbox';

export interface RootCauseDiagnosis {
  id: string;
  category: FailureCategory;
  severity: FailureSeverity;
  retryable: boolean;
  recoverableByFallback: boolean;
  recoverableByReplan: boolean;
  component: RootCauseComponent;
  capabilityOrService: string;
  errorCode: string;
  summary: string;
  evidence: string[];
  suggestedActions: string[];
  diagnosedAt: string;
}

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface ServiceHealthRecord {
  serviceId: string;
  state: CircuitBreakerState;
  failureCount: number;
  consecutiveFailures: number;
  successCount: number;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
  openedAt: string | null;
  cooldownUntil: string | null;
  totalTrips: number;
  lastErrorMessage?: string;
  lastDiagnosis?: RootCauseDiagnosis;
}

export interface ExecutionCheckpoint {
  checkpointId: string;
  runId: string;
  sessionId: string;
  objective: string;
  state: string;
  completedStepIds: string[];
  nextStepIndex: number;
  idempotencyKeys: string[];
  artifactCount: number;
  updatedAt: string;
  resumable: boolean;
  lastError?: string | null;
}

export interface IdempotencyRecord {
  key: string;
  capabilityName: string;
  argsHash: string;
  runId: string;
  stepId: string;
  outcomeData: Record<string, unknown>;
  outcomeSummary: string;
  verificationEvidence: string;
  mutatedStore?: string;
  rollbackHandle?: Record<string, unknown>;
  createdAt: string;
  rolledBack?: boolean;
}

export type RecoveryStrategy =
  | 'bounded_retry_backoff'
  | 'provider_failover'
  | 'alternative_tool'
  | 'dynamic_replan'
  | 'procedural_memory_reuse'
  | 'checkpoint_resume'
  | 'controlled_skill_repair'
  | 'partial_completion';

export interface RecoveryActionRecord {
  id: string;
  strategy: RecoveryStrategy;
  target: string;
  succeeded: boolean;
  detail: string;
  timestamp: string;
}

export interface PartialCompletionReport {
  completedStepCount: number;
  failedStepCount: number;
  totalStepCount: number;
  succeededSteps: string[];
  failedSteps: string[];
  resumableCheckpointId?: string | null;
}

export type RecoveryProgressEventType =
  | 'diagnosis'
  | 'retry_backoff'
  | 'circuit_opened'
  | 'circuit_half_open'
  | 'circuit_closed'
  | 'provider_failover'
  | 'alternative_tool'
  | 'checkpoint_saved'
  | 'resumed_from_checkpoint'
  | 'idempotency_hit'
  | 'skill_repair_staged'
  | 'partial_completion'
  | 'recovery_memory_saved';

export interface RecoveryProgressEvent {
  type: RecoveryProgressEventType;
  timestamp: number;
  runId?: string;
  sessionId?: string;
  serviceId?: string;
  detail: string;
  metadata?: Record<string, unknown>;
}
