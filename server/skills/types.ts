import type {
  CapabilityInputSchema,
  CapabilityPermission,
  CapabilityRiskLevel,
} from '../agent/types.ts';

export type SkillLifecycleState =
  | 'PROPOSED'
  | 'GENERATED'
  | 'VALIDATING'
  | 'TESTING'
  | 'AWAITING_APPROVAL'
  | 'APPROVED'
  | 'ACTIVE'
  | 'FAILED'
  | 'REJECTED'
  | 'DISABLED'
  | 'REVOKED';

export type CapabilityGapCategory =
  | 'missing_capability'
  | 'companion_disconnected'
  | 'insufficient_permissions'
  | 'missing_dependencies'
  | 'unsupported_environment'
  | 'invalid_arguments'
  | 'transient_failure';

export type SkillImplementationType =
  | 'declarative_workflow'
  | 'executable_code';

export type SkillSandboxStatus =
  | 'verified_declarative_isolation'
  | 'unavailable_awaiting_local_verification'
  | 'failed_sandbox';

export interface WorkflowStepSpec {
  stepId: string;
  title: string;
  description: string;
  capabilityName: string;
  argsTemplate: Record<string, unknown>;
  dependsOn: string[];
  onError: 'fail' | 'continue' | 'fallback';
  fallbackStepId?: string;
  verifyContains?: string;
}

export interface DynamicSkillManifest {
  skillId: string;
  name: string;
  description: string;
  version: string;
  implementationType: SkillImplementationType;
  category: 'automation' | 'workflow' | 'analysis' | 'research' | 'documents';
  triggerHints: string[];
  inputSchema: CapabilityInputSchema;
  outputDescription: string;
  outputSchema: {
    type: 'object';
    properties: Record<string, { type: string; description: string }>;
    required?: string[];
  };
  requiredPermissions: CapabilityPermission[];
  dependencies: string[];
  documentation: string;
  verificationCriteria: string;
  rollbackStrategy: string;
  riskLevel: CapabilityRiskLevel;
  mutating: boolean;
}

export type DynamicSkillImplementation =
  | {
      type: 'declarative_workflow';
      steps: WorkflowStepSpec[];
      errorHandling: string;
      sourceCodePreview: string;
    }
  | {
      type: 'executable_code';
      language: 'javascript' | 'python';
      sourceCode: string;
      entrypoint: string;
    };

export interface SkillTestCaseSpec {
  id: string;
  description: string;
  input: Record<string, unknown>;
  expectedOk: boolean;
  expectedOutputKeys?: string[];
}

export interface SkillTestCaseResult {
  id: string;
  description: string;
  passed: boolean;
  executedInSandbox: boolean;
  outputSummary: string;
  error?: string;
}

export interface SkillTestEvidence {
  executedAt: string;
  sandboxEnvironment: string;
  sandboxAvailable: boolean;
  sandboxStatus: SkillSandboxStatus;
  passed: boolean;
  totalTests: number;
  passedTests: number;
  cases: SkillTestCaseResult[];
  summary: string;
}

export interface SkillValidationCheck {
  name: string;
  passed: boolean;
  severity: 'info' | 'warning' | 'error';
  detail: string;
}

export interface SkillValidationReport {
  valid: boolean;
  checkedAt: string;
  checks: SkillValidationCheck[];
  staticSecurityFindings: string[];
  missingDependencies: string[];
  permissionCeilingViolations: string[];
  schemaErrors: string[];
  summary: string;
}

export interface SkillUsageEvent {
  timestamp: string;
  runId?: string;
  ok: boolean;
  latencyMs: number;
  summary: string;
  errorCode?: string;
}

export interface DynamicSkillVersionRecord {
  version: string;
  contentHash: string;
  manifest: DynamicSkillManifest;
  implementation: DynamicSkillImplementation;
  tests: SkillTestCaseSpec[];
  createdAt: string;
  changeNote: string;
  validationReport: SkillValidationReport | null;
  testEvidence: SkillTestEvidence | null;
}

export interface DynamicSkillRecord {
  id: string;
  skillId: string;
  status: SkillLifecycleState;
  version: string;
  contentHash: string;
  approvedVersionHash: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  rejectedReason: string | null;
  revokedReason: string | null;
  executionEnvironment:
    | 'governed_capability_workflow'
    | 'unverified_no_os_sandbox'
    | 'external_os_sandbox';
  manifest: DynamicSkillManifest;
  implementation: DynamicSkillImplementation;
  tests: SkillTestCaseSpec[];
  validationReport: SkillValidationReport | null;
  testEvidence: SkillTestEvidence | null;
  versions: DynamicSkillVersionRecord[];
  usageCount: number;
  usageHistory: SkillUsageEvent[];
  failureHistory: SkillUsageEvent[];
  sourceGapId?: string;
  originObjective?: string;
  pendingResumeRunId?: string | null;
  proceduralMemoryId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CapabilityGapReport {
  id: string;
  objective: string;
  sessionId?: string;
  runId?: string;
  category: CapabilityGapCategory;
  summary: string;
  rationale: string;
  matchedExistingCapabilities: string[];
  recommendedAction:
    | 'reuse_existing'
    | 'connect_companion'
    | 'request_permission'
    | 'install_dependency'
    | 'compose_workflow'
    | 'propose_executable_skill'
    | 'retry_or_fix_args'
    | 'unsupported'
    | 'blocked_untrusted';
  proposedSkillId?: string;
  createdAt: string;
  resolvedAt?: string | null;
}

export interface SandboxAvailabilityProbe {
  osSandboxAvailable: boolean;
  declarativeWorkflowIsolationAvailable: boolean;
  environment: string;
  reason: string;
  verificationMethod?: 'none' | 'cryptographic_runtime_attestation';
  isolationMechanism?: string | null;
  attestedAt?: string | null;
}

export interface SkillLifecycleSseEvent {
  type:
    | 'gap_detected'
    | 'skill_proposed'
    | 'skill_generated'
    | 'skill_validated'
    | 'skill_tested'
    | 'skill_awaiting_approval'
    | 'skill_approved'
    | 'skill_activated'
    | 'skill_rejected'
    | 'skill_disabled'
    | 'skill_revoked'
    | 'skill_rolled_back'
    | 'skill_failed'
    | 'skill_updated';
  timestamp: number;
  skillId?: string;
  skillRecordId?: string;
  gapId?: string;
  status?: SkillLifecycleState;
  detail: string;
}
