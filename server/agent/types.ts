export type AgentTaskState =
  | 'PENDING'
  | 'PLANNING'
  | 'AWAITING_APPROVAL'
  | 'EXECUTING'
  | 'VERIFYING'
  | 'REPLANNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type CapabilityRiskLevel = 'low' | 'moderate' | 'high';

export type CapabilityAvailability =
  | 'available'
  | 'degraded'
  | 'unavailable'
  | 'companion_required';

export type CapabilityPermission =
  | 'read_workspace'
  | 'write_workspace'
  | 'read_memory'
  | 'write_memory'
  | 'delete_memory'
  | 'delete_task'
  | 'network_research'
  | 'file_process'
  | 'document_generate'
  | 'windows_os_control'
  | 'win_apps'
  | 'win_browser'
  | 'win_files_read'
  | 'win_files_write'
  | 'win_system_metrics'
  | 'win_windows_ui';

export type JsonSchemaType = 'string' | 'number' | 'boolean' | 'array' | 'object';

export interface CapabilitySchemaProperty {
  type: JsonSchemaType;
  description: string;
  enum?: string[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  itemType?: 'string' | 'number';
}

export interface CapabilityInputSchema {
  type: 'object';
  properties: Record<string, CapabilitySchemaProperty>;
  required?: string[];
}

export type ToolMutationTarget =
  | 'memory'
  | 'tasks'
  | 'notes'
  | 'documents'
  | 'files'
  | 'windows';

export interface ToolExecutionOutcome {
  ok: boolean;
  data: Record<string, unknown>;
  summary: string;
  errorCode?: string;
  mutatedStore?: ToolMutationTarget;
  rollbackHandle?: Record<string, unknown>;
  untrustedContent?: boolean;
}

export interface CapabilityVerificationResult {
  verified: boolean;
  evidence: string;
}

export interface CapabilityExecutionContext {
  sessionId: string;
  runId?: string;
  initiator: 'agent_orchestrator' | 'live_voice' | 'gateway_tool' | 'direct_user';
  signal?: AbortSignal;
  approvalGranted?: boolean;
}

export interface CapabilityDefinition {
  name: string;
  description: string;
  category:
    | 'time'
    | 'memory'
    | 'tasks'
    | 'notes'
    | 'math'
    | 'documents'
    | 'files'
    | 'research'
    | 'system'
    | 'windows_companion';
  inputSchema: CapabilityInputSchema;
  outputDescription: string;
  requiredPermissions: CapabilityPermission[];
  riskLevel: CapabilityRiskLevel;
  availability: CapabilityAvailability | (() => CapabilityAvailability);
  timeoutMs: number;
  mutating: boolean;
  cloudExposureSafe: boolean;
  requiresApproval?: (args: Record<string, unknown>, ctx: CapabilityExecutionContext) => boolean;
  handler: (
    args: Record<string, unknown>,
    ctx: CapabilityExecutionContext,
  ) => Promise<ToolExecutionOutcome>;
  verifyResult?: (
    args: Record<string, unknown>,
    result: ToolExecutionOutcome,
    ctx: CapabilityExecutionContext,
  ) => Promise<CapabilityVerificationResult>;
  rollback?: (
    args: Record<string, unknown>,
    result: ToolExecutionOutcome,
    ctx: CapabilityExecutionContext,
  ) => Promise<{ ok: boolean; summary: string }>;
}

export interface PublicCapabilityMetadata {
  name: string;
  description: string;
  category: CapabilityDefinition['category'];
  inputSchema: CapabilityInputSchema;
  outputDescription: string;
  requiredPermissions: CapabilityPermission[];
  riskLevel: CapabilityRiskLevel;
  availability: CapabilityAvailability;
  timeoutMs: number;
  mutating: boolean;
  requiresExplicitApproval: boolean;
  supportsVerification: boolean;
  supportsRollback: boolean;
}

export type AgentPlanStepStatus =
  | 'pending'
  | 'awaiting_approval'
  | 'running'
  | 'verified'
  | 'failed'
  | 'skipped'
  | 'rolled_back'
  | 'cancelled';

export interface AgentPlanStep {
  stepId: string;
  index: number;
  title: string;
  description: string;
  toolName: string;
  args: Record<string, unknown>;
  dependsOn: string[];
  status: AgentPlanStepStatus;
  attempts: number;
  startedAt?: string;
  completedAt?: string;
  outputSummary?: string;
  outputData?: Record<string, unknown>;
  error?: string;
  verificationEvidence?: string;
  rolledBack?: boolean;
  rollbackHandle?: Record<string, unknown>;
}

export interface AgentToolObservation {
  id: string;
  timestamp: string;
  stepId: string;
  toolName: string;
  ok: boolean;
  summary: string;
  latencyMs: number;
  verificationPassed: boolean;
  verificationEvidence: string;
  errorCode?: string;
}

export interface PendingApprovalRequest {
  stepId: string;
  toolName: string;
  args: Record<string, unknown>;
  riskLevel: CapabilityRiskLevel;
  requiredPermissions: CapabilityPermission[];
  reason: string;
  requestedAt: string;
}

export interface AgentRunArtifact {
  kind: 'document' | 'note' | 'task' | 'memory' | 'folder' | 'windows_action';
  id: string;
  label: string;
  downloadUrl?: string;
}

export interface AgentExecutionRun {
  id: string;
  sessionId: string;
  objective: string;
  state: AgentTaskState;
  language: string;
  primaryProvider: 'gemini' | 'groq';
  model: string;
  plan: AgentPlanStep[];
  currentStepIndex: number;
  observations: AgentToolObservation[];
  replansUsed: number;
  maxReplans: number;
  pendingApproval: PendingApprovalRequest | null;
  artifacts: AgentRunArtifact[];
  verificationSummary: string | null;
  finalSummary: string | null;
  error: string | null;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  latencyMs: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface WindowsCompanionCapabilitySpec {
  protocolVersion: string;
  status: 'architectural_slot_not_connected' | 'connected' | 'disconnected' | 'emergency_stopped';
  transport: string;
  supportedPlannedOperations: Array<{
    action: string;
    description: string;
    riskLevel: CapabilityRiskLevel;
    requiresExplicitApproval: boolean;
  }>;
  safetyBoundary: string;
}

export interface CompanionRemoteCapabilityInfo {
  name: string;
  description: string;
  category: string;
  permission: string;
  riskLevel: 'low' | 'medium' | 'moderate' | 'high';
  readOnly: boolean;
  enabled: boolean;
  requireConfirmation: boolean;
  timeoutMs: number;
  inputSchema?: {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

export interface CompanionAuditEntry {
  id: string;
  requestId: string;
  toolName: string;
  status: string;
  summary: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  verified: boolean;
  durationMs: number;
  createdAt: number;
}

export interface CompanionStatusSnapshot {
  connected: boolean;
  configured: boolean;
  hostedEnvironmentLikely: boolean;
  baseUrl: string;
  protocolVersion: string | null;
  platform: string | null;
  windowsHost: boolean;
  machineName: string | null;
  authorizedFolders: Record<string, string>;
  emergencyStop: {
    active: boolean;
    reason: string | null;
    triggeredAt: number | null;
  };
  capabilityCount: number;
  capabilities: CompanionRemoteCapabilityInfo[];
  lastConnectedAt: string | null;
  lastError: string | null;
}
