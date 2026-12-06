export type MemoryType = 'semantic' | 'episodic' | 'procedural';

export type MemoryCategory =
  | 'preference'
  | 'fact'
  | 'context'
  | 'project'
  | 'decision'
  | 'procedure';

export type MemoryConfidence = 'confirmed' | 'inferred';

export type MemorySource =
  | 'user'
  | 'assistant_tool'
  | 'auto_extracted'
  | 'system'
  | 'imported';

export interface PersistentMemoryRecord {
  id: string;
  title: string;
  content: string;
  category: MemoryCategory;
  memoryType: MemoryType;
  sensitivity: 'standard' | 'private';
  confidence: MemoryConfidence;
  certaintyScore: number;
  importance: number; // 1 (low) to 5 (critical)
  source: MemorySource;
  projectName?: string;
  tags: string[];
  conflictKey?: string;
  supersededBy?: string;
  supersedes?: string;
  version: number;
  expiresAt?: string | null;
  lastAccessedAt?: string;
  accessCount: number;
  embedding?: number[];
  embeddingHash?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemorySearchResultItem {
  memory: PersistentMemoryRecord;
  score: number;
  semanticScore: number;
  lexicalScore: number;
  recencyScore: number;
  importanceScore: number;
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

export interface ProjectXMemoryExportBundle {
  schemaVersion: '1.0';
  exportedAt: string;
  runtimeOrigin: 'project-x-web-server';
  companionTarget: 'windows-companion-pending';
  memories: PersistentMemoryRecord[];
  tasks: Array<{
    id: string;
    title: string;
    notes: string;
    status: 'pending' | 'in_progress' | 'completed';
    priority: 'low' | 'normal' | 'high';
    createdAt: string;
    updatedAt: string;
  }>;
  storageCapabilities: {
    activeLocalStore: string;
    durableAcrossRestarts: boolean;
    windowsCompanionConnected: boolean;
  };
}

export interface DurableMemoryStorageInterface {
  readonly backendName: string;
  readonly durableAcrossRestarts: boolean;
  readonly requiresWindowsCompanionForOsSync: boolean;
  readAllMemories(): Promise<PersistentMemoryRecord[]>;
  writeAllMemories(records: PersistentMemoryRecord[]): Promise<void>;
  exportBundle(options?: {
    includePrivate?: boolean;
  }): Promise<ProjectXMemoryExportBundle>;
  importBundle(
    bundle: ProjectXMemoryExportBundle,
  ): Promise<{ imported: number; skippedDuplicates: number; updated: number }>;
}
