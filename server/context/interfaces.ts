import type { StoredMemory, StoredTask } from '../storage.ts';

export type MemorySensitivity = 'standard' | 'private';

export type LanguageProfile =
  | 'english'
  | 'hindi'
  | 'gujarati'
  | 'hinglish'
  | 'gujlish'
  | 'multilingual';

export interface PersistentMemoryProvider {
  readonly name: string;
  listAll(): Promise<StoredMemory[]>;
  queryRelevant(
    query: string,
    options?: { limit?: number; includePrivate?: boolean },
  ): Promise<StoredMemory[]>;
}

export interface EnvironmentObservation {
  id: string;
  source: 'runtime' | 'audio' | 'workspace' | 'client';
  label: string;
  summary: string;
  sensitivity: MemorySensitivity;
  observedAt: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface EnvironmentObserver {
  readonly name: string;
  capture(input?: {
    channel?: 'text' | 'live-voice' | 'live-transcribe';
    activeSection?: string;
    voiceMode?: string;
    query?: string;
    extraObservations?: EnvironmentObservation[];
  }): Promise<EnvironmentObservation[]>;
}

export interface ToolDescriptor {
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
    | 'windows_companion'
    | 'automation';
  mutating: boolean;
  cloudExposureSafe: boolean;
}

export interface ToolExecutionOutcome {
  ok: boolean;
  data: Record<string, unknown>;
  summary: string;
  mutatedStore?: 'memory' | 'tasks' | 'notes' | 'documents' | 'files' | 'windows';
}

export interface ToolRegistry {
  listDescriptors(): ToolDescriptor[];
  getDescriptor(name: string): ToolDescriptor | undefined;
  execute(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolExecutionOutcome>;
}

export interface ExecutionRecord {
  id: string;
  turnIndex: number;
  toolName: string;
  ok: boolean;
  summary: string;
  mutatedStore?: 'memory' | 'tasks' | 'notes' | 'documents' | 'files' | 'windows';
  timestamp: string;
}

export interface EntityBinding {
  key: string;
  value: string;
  kind: 'person' | 'task' | 'topic' | 'codename' | 'reference' | 'fact';
  sourceTurn: number;
  updatedAt: string;
}

export interface ConversationTurnRecord {
  id: string;
  turnIndex: number;
  userPrompt: string;
  assistantResponse: string;
  language: LanguageProfile;
  topic: string | null;
  objective: string | null;
  source: 'text' | 'live-voice';
  toolsUsed: string[];
  interrupted: boolean;
  timestamp: string;
  estimatedTokens: number;
}

export interface InterruptedTurnContext {
  prompt: string;
  partialResponse: string;
  source: 'text' | 'live-voice';
  interruptedAt: string;
}

export interface WorkingMemoryState {
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  currentObjective: string | null;
  activeTopic: string | null;
  preferredLanguage: LanguageProfile;
  activeTaskIds: string[];
  activeTaskTitles: string[];
  lastReferencedEntity: string | null;
  entities: EntityBinding[];
  recentExecutions: ExecutionRecord[];
  pendingFollowUp: string | null;
  interruptedTurn: InterruptedTurnContext | null;
  compressedSummary: string;
  summarizedTurnCount: number;
  turns: ConversationTurnRecord[];
}

export interface TokenBudgetReport {
  maxContextTokens: number;
  usedTokens: number;
  systemTokens: number;
  workingMemoryTokens: number;
  retrievedMemoryTokens: number;
  taskStateTokens: number;
  observationAndToolsTokens: number;
  historyTokens: number;
  promptTokens: number;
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

export interface EngineeredContextPackage {
  sanitizedPrompt: string;
  systemInstruction: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  languageProfile: LanguageProfile;
  detectedTopic: string | null;
  detectedObjective: string | null;
  topicSwitched: boolean;
  isFollowUp: boolean;
  budget: TokenBudgetReport;
  redactedCategories: string[];
  selectedMemoryIds: string[];
  selectedTaskIds: string[];
}

export interface TaskStateContextInput {
  tasks: StoredTask[];
}
