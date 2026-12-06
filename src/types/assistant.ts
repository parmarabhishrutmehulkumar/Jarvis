export enum AssistantState {
  STANDBY = 'STANDBY',
  LISTENING = 'LISTENING',
  THINKING = 'THINKING',
  EXECUTING = 'EXECUTING',
  SPEAKING = 'SPEAKING',
  ERROR = 'ERROR',
}

export type NavSection = 'core' | 'memory' | 'tasks' | 'skills' | 'settings';

export type OrbGeometryMode = 'auto' | 'sphere' | 'lattice' | 'torus' | 'geodesic';

export type VoiceMode = 'live-voice' | 'live-transcribe';

export type PresetVoiceName = 'Zephyr' | 'Kore' | 'Fenrir' | 'Puck' | 'Charon';

export type AIProviderId = 'gemini' | 'groq';

export interface ProviderModelOption {
  id: string;
  label: string;
  provider: AIProviderId;
  notes: string;
}

export interface TokenUsageMetrics {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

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

export interface AgentPlanStepSummary {
  stepId: string;
  index: number;
  title: string;
  description: string;
  toolName: string;
  args: Record<string, unknown>;
  status:
    | 'pending'
    | 'awaiting_approval'
    | 'running'
    | 'verified'
    | 'failed'
    | 'skipped'
    | 'rolled_back'
    | 'cancelled';
  attempts: number;
  outputSummary?: string;
  error?: string;
  verificationEvidence?: string;
  rolledBack?: boolean;
}

export interface AgentRunArtifact {
  kind: 'document' | 'note' | 'task' | 'memory' | 'folder' | 'windows_action';
  id: string;
  label: string;
  downloadUrl?: string;
}

export interface PendingApprovalSummary {
  stepId: string;
  toolName: string;
  args: Record<string, unknown>;
  riskLevel: 'low' | 'moderate' | 'high';
  requiredPermissions: string[];
  reason: string;
  requestedAt: string;
}

export interface AgentExecutionRunSummary {
  id: string;
  sessionId: string;
  objective: string;
  state: AgentTaskState;
  language: string;
  primaryProvider: AIProviderId;
  model: string;
  plan: AgentPlanStepSummary[];
  currentStepIndex: number;
  replansUsed: number;
  maxReplans: number;
  pendingApproval: PendingApprovalSummary | null;
  artifacts: AgentRunArtifact[];
  verificationSummary: string | null;
  finalSummary: string | null;
  error: string | null;
  usage: TokenUsageMetrics;
  latencyMs: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface NoteItem {
  id: string;
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GeneratedDocumentItem {
  id: string;
  filename: string;
  title: string;
  format: 'txt' | 'md' | 'json' | 'csv';
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  downloadUrl: string;
}

export interface UploadedFileItem {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  promptInjectionSignals: string[];
  createdAt: string;
}

export interface CapabilityRegistryEntry {
  name: string;
  description: string;
  category: string;
  requiredPermissions: string[];
  riskLevel: 'low' | 'moderate' | 'high';
  availability: 'available' | 'degraded' | 'unavailable' | 'companion_required';
  timeoutMs: number;
  mutating: boolean;
  requiresExplicitApproval: boolean;
  supportsVerification: boolean;
  supportsRollback: boolean;
}

export interface WindowsCompanionSpecSummary {
  protocolVersion: string;
  status: string;
  transport: string;
  safetyBoundary: string;
  supportedPlannedOperations: Array<{
    action: string;
    description: string;
    riskLevel: string;
    requiresExplicitApproval: boolean;
  }>;
}

export interface CompanionCapabilityInfo {
  name: string;
  description: string;
  category: string;
  permission: string;
  riskLevel: 'low' | 'medium' | 'high';
  readOnly: boolean;
  enabled: boolean;
  requireConfirmation: boolean;
  timeoutMs: number;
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

export interface CompanionPendingApproval {
  approvalId: string;
  requestId: string;
  toolName: string;
  args: Record<string, unknown>;
  reason: string;
  status: string;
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
  capabilities: CompanionCapabilityInfo[];
  lastConnectedAt: string | null;
  lastError: string | null;
}

export interface TranscriptEntry {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: string;
  stateAtCreation: AssistantState;
  source?: 'text' | 'live-voice' | 'live-transcribe' | 'audio-file' | 'diagnostic';
  provider?: AIProviderId;
  model?: string;
  latencyMs?: number;
  ttftMs?: number;
  usage?: TokenUsageMetrics;
  fallbackUsed?: boolean;
  fallbackFrom?: AIProviderId;
  toolsUsed?: string[];
  cancelled?: boolean;
  agentRun?: AgentExecutionRunSummary;
}

export type MemoryCategory =
  | 'preference'
  | 'fact'
  | 'context'
  | 'project'
  | 'decision'
  | 'procedure';

export type MemoryType = 'semantic' | 'episodic' | 'procedural';

export type MemoryConfidence = 'confirmed' | 'inferred';

export interface MemoryEntry {
  id: string;
  title: string;
  content: string;
  category: MemoryCategory;
  memoryType?: MemoryType;
  sensitivity?: 'standard' | 'private';
  confidence?: MemoryConfidence;
  certaintyScore?: number;
  importance?: number;
  source?: 'user' | 'assistant_tool' | 'auto_extracted' | 'system' | 'imported';
  projectName?: string;
  tags?: string[];
  conflictKey?: string;
  supersededBy?: string;
  supersedes?: string;
  version?: number;
  expiresAt?: string | null;
  lastAccessedAt?: string;
  accessCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryRetrievalMetrics {
  retrievalCount: number;
  lastRetrievalLatencyMs: number;
  avgRetrievalLatencyMs: number;
  lastRetrievedCount: number;
  lastMemoryTokensUsed: number;
  totalMemoryTokensServed: number;
  semanticEmbeddingHits: number;
  localFallbackHits: number;
  autoExtractedCount: number;
  deduplicatedCount: number;
  conflictsResolvedCount: number;
  expiredPrunedCount: number;
}

export interface StorageCapabilities {
  backendName: string;
  durableAcrossRestarts: boolean;
  windowsCompanionConnected: boolean;
  requiresWindowsCompanionForOsSync: boolean;
}

export type TaskStatus = 'pending' | 'in_progress' | 'completed';

export interface TaskItem {
  id: string;
  title: string;
  notes: string;
  status: TaskStatus;
  priority: 'low' | 'normal' | 'high';
  createdAt: string;
  updatedAt: string;
}

export interface AssistantSettings {
  lightweightMode: boolean;
  orbGeometry: OrbGeometryMode;
  voiceMode: VoiceMode;
  voiceName: PresetVoiceName;
  localSpeechSynthesis: boolean;
  includeMemoryContext: boolean;
  autoExtractMemory: boolean;
  semanticSearchEnabled: boolean;
  memoryRetentionDays: number;
  aiProvider: AIProviderId;
  geminiModel: string;
  groqModel: string;
  enableFallback: boolean;
  enableTools: boolean;
  requestTimeoutMs: number;
  maxRetries: number;
}

export interface SkillModuleInfo {
  id: string;
  name: string;
  category: 'provider' | 'speech' | 'memory' | 'automation';
  description: string;
  status: 'configured' | 'unconfigured' | 'browser_dependent' | 'planned';
  modelOrEngine: string;
}

export interface SystemCapabilities {
  geminiConfigured: boolean;
  groqConfigured: boolean;
  models: {
    lowLatencyChat: string;
    liveVoice: string;
    liveTranscribe: string;
    fileTranscribe: string;
  };
  providerCatalog: {
    gemini: ProviderModelOption[];
    groq: ProviderModelOption[];
  };
  skills: SkillModuleInfo[];
  storageCapabilities?: StorageCapabilities;
}

export interface ProviderDiagnosticResult {
  provider: AIProviderId;
  configured: boolean;
  reachable: boolean;
  status: 'healthy' | 'unconfigured' | 'rate_limited' | 'error';
  modelTested: string;
  latencyMs: number | null;
  availableModelsCount?: number;
  message: string;
  checkedAt: string;
}

export interface GatewayTelemetryRecord {
  id: string;
  timestamp: string;
  provider: AIProviderId;
  model: string;
  fallbackUsed: boolean;
  fallbackFrom?: AIProviderId;
  retries: number;
  latencyMs: number;
  ttftMs: number | null;
  usage: TokenUsageMetrics;
  toolsUsed: string[];
  status: 'success' | 'error' | 'cancelled' | 'rate_limited';
  errorMessage?: string;
}

export interface GatewayMetricsSummary {
  totalRequests: number;
  successfulRequests: number;
  errorRequests: number;
  cancelledRequests: number;
  rateLimitEvents: number;
  fallbackEvents: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  avgLatencyMs: number;
  byProvider: Record<
    AIProviderId,
    {
      requests: number;
      errors: number;
      tokens: number;
      avgLatencyMs: number;
    }
  >;
  recent: GatewayTelemetryRecord[];
}

export interface ContextBudgetSummary {
  maxContextTokens: number;
  usedTokens: number;
  verbatimTurnsIncluded: number;
  retrievedOlderTurnsIncluded: number;
  omittedTurnsCount: number;
  retrievedMemoriesCount: number;
  retrievedTasksCount: number;
  compressedSummaryUsed: boolean;
  redactionsCount: number;
  blockedPrivateItemsCount: number;
  memoryRetrievalLatencyMs?: number;
  memoryCompressionUsed?: boolean;
}

export interface WorkingMemorySnapshot {
  sessionId: string;
  turnCount: number;
  currentObjective: string | null;
  activeTopic: string | null;
  preferredLanguage: string;
  lastReferencedEntity: string | null;
  compressedSummary: string;
  interruptedTurn: {
    prompt: string;
    partialResponse: string;
    source: 'text' | 'live-voice';
    interruptedAt: string;
  } | null;
}

export interface StateTransitionEvent {
  from: AssistantState;
  to: AssistantState;
  reason: string;
  timestamp: string;
}
