import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  MemoryCategory,
  MemoryConfidence,
  MemorySource,
  MemoryType,
  PersistentMemoryRecord,
} from './memory/types.ts';

import type { AgentExecutionRun } from './agent/types.ts';
import { approvalKey, ApprovalConflict } from './agent/approval.ts';
import type { CapabilityGapReport, DynamicSkillRecord } from './skills/types.ts';
import type {
  ExecutionCheckpoint,
  IdempotencyRecord,
  RootCauseDiagnosis,
} from './recovery/types.ts';

export interface StoredMemory extends PersistentMemoryRecord {}

export interface StoredTask {
  id: string;
  title: string;
  notes: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority: 'low' | 'normal' | 'high';
  createdAt: string;
  updatedAt: string;
}

export interface StoredNote {
  id: string;
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StoredGeneratedDocument {
  id: string;
  filename: string;
  title: string;
  format: 'txt' | 'md' | 'json' | 'csv';
  mimeType: string;
  content: string;
  sizeBytes: number;
  createdAt: string;
}

export interface StoredUploadedFile {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  textContent: string;
  promptInjectionSignals: string[];
  createdAt: string;
}

export interface StoredSettings {
  lightweightMode: boolean;
  orbGeometry: 'auto' | 'sphere' | 'lattice' | 'torus' | 'geodesic';
  voiceMode: 'live-voice' | 'live-transcribe';
  voiceName: 'Zephyr' | 'Kore' | 'Fenrir' | 'Puck' | 'Charon';
  localSpeechSynthesis: boolean;
  includeMemoryContext: boolean;
  autoExtractMemory: boolean;
  semanticSearchEnabled: boolean;
  memoryRetentionDays: number;
  aiProvider: 'gemini' | 'groq';
  geminiModel: string;
  groqModel: string;
  enableFallback: boolean;
  enableTools: boolean;
  requestTimeoutMs: number;
  maxRetries: number;
  // Phase 10: Always-Available & Windows Lifecycle settings
  wakeWordEnabled: boolean;
  wakePhrase: string;
  wakeWordSensitivity: number;
  inactivityTimeoutSeconds: number;
  continuousFollowUp: boolean;
  activationChimeEnabled: boolean;
  autoStartOnWindowsLogin: boolean;
  minimizedTrayStartup: boolean;
  lifecycleNotifications: boolean;
  micMuted: boolean;
  assistantDisabled: boolean;
  micDevicePreferred: string;
  postSpeechCooldownMs: number;
}

interface StoreSchema {
  commandCenter: import('./commands/types.ts').CommandCenterState;
  memories: StoredMemory[];
  tasks: StoredTask[];
  notes: StoredNote[];
  generatedDocuments: StoredGeneratedDocument[];
  uploadedFiles: StoredUploadedFile[];
  agentRuns: AgentExecutionRun[];
  dynamicSkills: DynamicSkillRecord[];
  capabilityGaps: CapabilityGapReport[];
  checkpoints: ExecutionCheckpoint[];
  idempotencyRecords: IdempotencyRecord[];
  recoveryDiagnoses: RootCauseDiagnosis[];
  settings: StoredSettings;
}

const DATA_DIR = path.resolve(process.env.PROJECT_X_DATA_DIR ?? 'data');
const STORE_PATH = path.join(DATA_DIR, 'project-x-store.json');

const DEFAULT_STORE: StoreSchema = {
  commandCenter: { routines: [], reminders: [], usage: [], dailyCapUsd: 0 },
  memories: [],
  tasks: [],
  notes: [],
  generatedDocuments: [],
  uploadedFiles: [],
  agentRuns: [],
  dynamicSkills: [],
  capabilityGaps: [],
  checkpoints: [],
  idempotencyRecords: [],
  recoveryDiagnoses: [],
  settings: {
    lightweightMode: false,
    orbGeometry: 'auto',
    voiceMode: 'live-voice',
    voiceName: 'Zephyr',
    localSpeechSynthesis: false,
    includeMemoryContext: true,
    autoExtractMemory: true,
    semanticSearchEnabled: true,
    memoryRetentionDays: 0,
    aiProvider: 'gemini',
    geminiModel: 'gemini-4-hydrogen',
    groqModel: 'llama-3.3-70b-versatile',
    enableFallback: true,
    enableTools: true,
    requestTimeoutMs: 25000,
    maxRetries: 2,
    wakeWordEnabled: true,
    wakePhrase: 'hey jarvis',
    wakeWordSensitivity: 0.5,
    inactivityTimeoutSeconds: 45,
    continuousFollowUp: true,
    activationChimeEnabled: true,
    autoStartOnWindowsLogin: false,
    minimizedTrayStartup: true,
    lifecycleNotifications: true,
    micMuted: false,
    assistantDisabled: false,
    micDevicePreferred: 'default',
    postSpeechCooldownMs: 1200,
  },
};

let writeQueue: Promise<unknown> = Promise.resolve();

const STORE_LOCK_PATH = path.join(DATA_DIR, 'store.lock');
const STORE_LOCK_STALE_MS = 15_000;

/**
 * Acquires a cross-process advisory lock so that concurrent PROJECT X
 * processes (dev server, Electron desktop app, parallel test workers) can
 * safely read-modify-write the JSON store without clobbering each other.
 */
async function acquireStoreLock(): Promise<() => Promise<void>> {
  const token = `${process.pid}-${crypto.randomUUID()}`;
  for (;;) {
    try {
      await fs.mkdir(DATA_DIR, { recursive: true });
      const handle = await fs.open(STORE_LOCK_PATH, 'wx');
      await handle.writeFile(token, 'utf-8');
      return async () => {
        try {
          await handle.close();
          // Only remove the lock when it is still ours.
          const current = await fs.readFile(STORE_LOCK_PATH, 'utf-8').catch(() => '');
          if (current === token) await fs.unlink(STORE_LOCK_PATH).catch(() => {});
        } catch {
          /* best effort cleanup */
        }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') {
        throw error;
      }
      // Break stale locks left behind by a crashed process.
      try {
        const stat = await fs.stat(STORE_LOCK_PATH);
        if (Date.now() - stat.mtimeMs > STORE_LOCK_STALE_MS) {
          await fs.unlink(STORE_LOCK_PATH).catch(() => {});
        }
      } catch {
        /* lock vanished, retry */
      }
      await new Promise((resolve) => setTimeout(resolve, 20 + Math.floor(Math.random() * 30)));
    }
  }
}

/**
 * Applies a mutation to the durable store. The mutation always receives the
 * freshest on-disk snapshot (read under a cross-process lock), so no caller
 * can silently discard writes made by another process in the meantime.
 * In-process writes are additionally serialized through `writeQueue`.
 */
function mutateStore<T>(
  mutate: (store: StoreSchema) => T,
): Promise<T> {
  const run = async (): Promise<T> => {
    const release = await acquireStoreLock();
    try {
      const store = await ensureStore();
      const result = mutate(store);
      const tmpPath = `${STORE_PATH}.${crypto.randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmpPath, JSON.stringify(store, null, 2), 'utf-8');
        for (let attempt = 0; ; attempt++) {
          try {
            await fs.rename(tmpPath, STORE_PATH);
            break;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            // A concurrent reader or scanner can briefly prevent replacement on Windows.
            if (process.platform !== 'win32' || attempt >= 7 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error;
            await new Promise((resolve) => setTimeout(resolve, 12 * 2 ** attempt));
          }
        }
      } finally {
        await fs.unlink(tmpPath).catch(() => {});
      }
      return result;
    } finally {
      await release();
    }
  };
  writeQueue = (writeQueue as Promise<unknown>).catch(() => undefined).then(run, run);
  return writeQueue as Promise<T>;
}

function defaultMemoryTypeForCategory(category: MemoryCategory): MemoryType {
  if (category === 'procedure') return 'procedural';
  if (category === 'decision') return 'episodic';
  return 'semantic';
}

function hydrateMemoryRecord(raw: Partial<StoredMemory>): StoredMemory {
  const now = new Date().toISOString();
  const category: MemoryCategory =
    raw.category === 'preference' ||
    raw.category === 'fact' ||
    raw.category === 'context' ||
    raw.category === 'project' ||
    raw.category === 'decision' ||
    raw.category === 'procedure'
      ? raw.category
      : 'context';

  const memoryType: MemoryType =
    raw.memoryType === 'semantic' ||
    raw.memoryType === 'episodic' ||
    raw.memoryType === 'procedural'
      ? raw.memoryType
      : defaultMemoryTypeForCategory(category);

  const confidence: MemoryConfidence =
    raw.confidence === 'inferred' ? 'inferred' : 'confirmed';

  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : crypto.randomUUID(),
    title: typeof raw.title === 'string' ? raw.title : 'Untitled Memory',
    content: typeof raw.content === 'string' ? raw.content : '',
    category,
    memoryType,
    sensitivity: raw.sensitivity === 'private' ? 'private' : 'standard',
    confidence,
    certaintyScore:
      typeof raw.certaintyScore === 'number' && Number.isFinite(raw.certaintyScore)
        ? Math.max(0.1, Math.min(1, raw.certaintyScore))
        : confidence === 'confirmed'
          ? 1.0
          : 0.7,
    importance:
      typeof raw.importance === 'number' && Number.isFinite(raw.importance)
        ? Math.max(1, Math.min(5, Math.round(raw.importance)))
        : 3,
    source:
      raw.source === 'assistant_tool' ||
      raw.source === 'auto_extracted' ||
      raw.source === 'system' ||
      raw.source === 'imported'
        ? raw.source
        : 'user',
    projectName:
      typeof raw.projectName === 'string' && raw.projectName.trim()
        ? raw.projectName.trim()
        : undefined,
    tags: Array.isArray(raw.tags)
      ? raw.tags.filter((t): t is string => typeof t === 'string').slice(0, 12)
      : [],
    conflictKey:
      typeof raw.conflictKey === 'string' && raw.conflictKey.trim()
        ? raw.conflictKey.trim()
        : undefined,
    supersededBy:
      typeof raw.supersededBy === 'string' && raw.supersededBy
        ? raw.supersededBy
        : undefined,
    supersedes:
      typeof raw.supersedes === 'string' && raw.supersedes
        ? raw.supersedes
        : undefined,
    version:
      typeof raw.version === 'number' && Number.isFinite(raw.version)
        ? Math.max(1, Math.round(raw.version))
        : 1,
    expiresAt:
      typeof raw.expiresAt === 'string' && raw.expiresAt ? raw.expiresAt : null,
    lastAccessedAt:
      typeof raw.lastAccessedAt === 'string' ? raw.lastAccessedAt : undefined,
    accessCount:
      typeof raw.accessCount === 'number' && Number.isFinite(raw.accessCount)
        ? Math.max(0, Math.round(raw.accessCount))
        : 0,
    embedding: Array.isArray(raw.embedding) ? raw.embedding : undefined,
    embeddingHash:
      typeof raw.embeddingHash === 'string' ? raw.embeddingHash : undefined,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now,
  };
}

async function ensureStore(): Promise<StoreSchema> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const raw = await fs.readFile(STORE_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<StoreSchema>;
    return {
      commandCenter: {
        routines: Array.isArray(parsed.commandCenter?.routines) ? parsed.commandCenter.routines : [],
        reminders: Array.isArray(parsed.commandCenter?.reminders) ? parsed.commandCenter.reminders : [],
        usage: Array.isArray(parsed.commandCenter?.usage) ? parsed.commandCenter.usage : [],
        dailyCapUsd: typeof parsed.commandCenter?.dailyCapUsd === 'number' ? parsed.commandCenter.dailyCapUsd : 0,
      },
      memories: Array.isArray(parsed.memories)
        ? parsed.memories.map((m) => hydrateMemoryRecord(m))
        : [],
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
      notes: Array.isArray(parsed.notes) ? parsed.notes : [],
      generatedDocuments: Array.isArray(parsed.generatedDocuments)
        ? parsed.generatedDocuments
        : [],
      uploadedFiles: Array.isArray(parsed.uploadedFiles) ? parsed.uploadedFiles : [],
      agentRuns: Array.isArray(parsed.agentRuns) ? parsed.agentRuns : [],
      dynamicSkills: Array.isArray(parsed.dynamicSkills) ? parsed.dynamicSkills : [],
      capabilityGaps: Array.isArray(parsed.capabilityGaps) ? parsed.capabilityGaps : [],
      checkpoints: Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [],
      idempotencyRecords: Array.isArray(parsed.idempotencyRecords)
        ? parsed.idempotencyRecords
        : [],
      recoveryDiagnoses: Array.isArray(parsed.recoveryDiagnoses)
        ? parsed.recoveryDiagnoses
        : [],
      settings: {
        ...DEFAULT_STORE.settings,
        ...(parsed.settings ?? {}),
      },
    };
  } catch {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(STORE_PATH, JSON.stringify(DEFAULT_STORE, null, 2), 'utf-8');
    return structuredClone(DEFAULT_STORE);
  }
}



export async function listMemories(): Promise<StoredMemory[]> {
  const store = await ensureStore();
  return store.memories;
}

export async function replaceMemories(records: StoredMemory[]): Promise<void> {
  await mutateStore((store) => {
    store.memories = records.map((r) => hydrateMemoryRecord(r));
  });
}

export async function createMemory(input: {
  title: string;
  content: string;
  category: MemoryCategory;
  memoryType?: MemoryType;
  sensitivity?: 'standard' | 'private';
  confidence?: MemoryConfidence;
  certaintyScore?: number;
  importance?: number;
  source?: MemorySource;
  projectName?: string;
  tags?: string[];
  conflictKey?: string;
  expiresAt?: string | null;
}): Promise<StoredMemory> {
  const now = new Date().toISOString();
  const entry = hydrateMemoryRecord({
    id: crypto.randomUUID(),
    title: input.title,
    content: input.content,
    category: input.category,
    memoryType: input.memoryType ?? defaultMemoryTypeForCategory(input.category),
    sensitivity: input.sensitivity === 'private' ? 'private' : 'standard',
    confidence: input.confidence ?? 'confirmed',
    certaintyScore:
      input.certaintyScore ?? (input.confidence === 'inferred' ? 0.72 : 1.0),
    importance: input.importance ?? 3,
    source: input.source ?? 'user',
    projectName: input.projectName,
    tags: input.tags ?? [],
    conflictKey: input.conflictKey,
    expiresAt: input.expiresAt ?? null,
    accessCount: 0,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  await mutateStore((store) => {
    store.memories.unshift(entry);
  });
  return entry;
}

export async function updateMemory(
  id: string,
  patch: Partial<{
    title: string;
    content: string;
    category: MemoryCategory;
    memoryType: MemoryType;
    sensitivity: 'standard' | 'private';
    confidence: MemoryConfidence;
    certaintyScore: number;
    importance: number;
    projectName: string | undefined;
    tags: string[];
    conflictKey: string | undefined;
    supersededBy: string | undefined;
    expiresAt: string | null;
    embedding: number[] | undefined;
    embeddingHash: string | undefined;
    accessCount: number;
    lastAccessedAt: string;
  }>,
): Promise<StoredMemory | null> {
  return mutateStore((store) => {
  const idx = store.memories.findIndex((item) => item.id === id);
  if (idx === -1) return null;
  const existing = store.memories[idx];
  const updated = hydrateMemoryRecord({
    ...existing,
    ...patch,
    id: existing.id,
    version:
      patch.content !== undefined && patch.content !== existing.content
        ? existing.version + 1
        : existing.version,
    createdAt: existing.createdAt,
    updatedAt: new Date().toISOString(),
  });
  // Clear cached embedding if content/title changed without new embedding provided
  if (
    (patch.content !== undefined && patch.content !== existing.content) ||
    (patch.title !== undefined && patch.title !== existing.title)
  ) {
    if (patch.embedding === undefined) {
      updated.embedding = undefined;
      updated.embeddingHash = undefined;
    }
  }
  if (updated.sensitivity === 'private') {
    updated.embedding = undefined;
    updated.embeddingHash = undefined;
  }
  store.memories[idx] = updated;
  return updated;
  });
}

export async function deleteMemory(id: string): Promise<boolean> {
  return mutateStore((store) => {
  const next = store.memories.filter((item) => item.id !== id);
  if (next.length === store.memories.length) return false;
  store.memories = next;
  return true;
  });
}

export async function listTasks(): Promise<StoredTask[]> {
  const store = await ensureStore();
  return store.tasks;
}

export async function createTask(input: {
  title: string;
  notes: string;
  priority: 'low' | 'normal' | 'high';
}): Promise<StoredTask> {
  const now = new Date().toISOString();
  const task: StoredTask = {
    id: crypto.randomUUID(),
    title: input.title,
    notes: input.notes,
    status: 'pending',
    priority: input.priority,
    createdAt: now,
    updatedAt: now,
  };
  await mutateStore((store) => {
    store.tasks.unshift(task);
  });
  return task;
}

export async function updateTaskStatus(
  id: string,
  status: 'pending' | 'in_progress' | 'completed',
): Promise<StoredTask | null> {
  return mutateStore((store) => {
  const found = store.tasks.find((task) => task.id === id);
  if (!found) return null;
  found.status = status;
  found.updatedAt = new Date().toISOString();
  return found;
  });
}

export async function deleteTask(id: string): Promise<boolean> {
  return mutateStore((store) => {
  const next = store.tasks.filter((task) => task.id !== id);
  if (next.length === store.tasks.length) return false;
  store.tasks = next;
  return true;
  });
}

export async function getCommandCenter(): Promise<StoreSchema['commandCenter']> {
  return (await ensureStore()).commandCenter;
}

export function updateCommandCenter<T>(update: (state: StoreSchema['commandCenter']) => T): Promise<T> {
  return mutateStore((store) => update(store.commandCenter));
}

export async function getSettings(): Promise<StoredSettings> {
  const store = await ensureStore();
  return { ...store.settings, localSpeechSynthesis: false };
}

export async function updateSettings(
  patch: Partial<StoredSettings>,
): Promise<StoredSettings> {
  return mutateStore((store) => {
  store.settings = {
    ...store.settings,
    ...patch,
    localSpeechSynthesis: false,
  };
  return store.settings;
  });
}

// --- Notes CRUD ---

export async function listNotes(): Promise<StoredNote[]> {
  const store = await ensureStore();
  return store.notes;
}

export async function createNote(input: {
  title: string;
  content: string;
  tags?: string[];
  pinned?: boolean;
}): Promise<StoredNote> {
  const now = new Date().toISOString();
  const note: StoredNote = {
    id: crypto.randomUUID(),
    title: input.title,
    content: input.content,
    tags: Array.isArray(input.tags) ? input.tags.slice(0, 10) : [],
    pinned: Boolean(input.pinned),
    createdAt: now,
    updatedAt: now,
  };
  await mutateStore((store) => {
    store.notes.unshift(note);
  });
  return note;
}

export async function updateNote(
  id: string,
  patch: Partial<Pick<StoredNote, 'title' | 'content' | 'tags' | 'pinned'>>,
): Promise<StoredNote | null> {
  return mutateStore((store) => {
  const found = store.notes.find((n) => n.id === id);
  if (!found) return null;
  if (patch.title !== undefined) found.title = patch.title;
  if (patch.content !== undefined) found.content = patch.content;
  if (patch.tags !== undefined) found.tags = patch.tags.slice(0, 10);
  if (patch.pinned !== undefined) found.pinned = patch.pinned;
  found.updatedAt = new Date().toISOString();
  return found;
  });
}

export async function deleteNote(id: string): Promise<boolean> {
  return mutateStore((store) => {
  const next = store.notes.filter((n) => n.id !== id);
  if (next.length === store.notes.length) return false;
  store.notes = next;
  return true;
  });
}

// --- Generated Documents CRUD ---

export async function listGeneratedDocuments(): Promise<StoredGeneratedDocument[]> {
  const store = await ensureStore();
  return store.generatedDocuments;
}

export async function getGeneratedDocument(
  id: string,
): Promise<StoredGeneratedDocument | null> {
  const store = await ensureStore();
  return store.generatedDocuments.find((d) => d.id === id) ?? null;
}

export async function createGeneratedDocument(input: {
  filename: string;
  title: string;
  format: StoredGeneratedDocument['format'];
  mimeType: string;
  content: string;
}): Promise<StoredGeneratedDocument> {
  const doc: StoredGeneratedDocument = {
    id: crypto.randomUUID(),
    filename: input.filename,
    title: input.title,
    format: input.format,
    mimeType: input.mimeType,
    content: input.content,
    sizeBytes: Buffer.byteLength(input.content, 'utf8'),
    createdAt: new Date().toISOString(),
  };
  await mutateStore((store) => {
    store.generatedDocuments.unshift(doc);
    if (store.generatedDocuments.length > 50) {
      store.generatedDocuments = store.generatedDocuments.slice(0, 50);
    }
  });
  return doc;
}

export async function deleteGeneratedDocument(id: string): Promise<boolean> {
  return mutateStore((store) => {
  const next = store.generatedDocuments.filter((d) => d.id !== id);
  if (next.length === store.generatedDocuments.length) return false;
  store.generatedDocuments = next;
  return true;
  });
}

// --- Uploaded Files CRUD ---

export async function listUploadedFiles(): Promise<StoredUploadedFile[]> {
  const store = await ensureStore();
  return store.uploadedFiles;
}

export async function getUploadedFile(id: string): Promise<StoredUploadedFile | null> {
  const store = await ensureStore();
  return store.uploadedFiles.find((f) => f.id === id) ?? null;
}

export async function createUploadedFile(input: {
  filename: string;
  mimeType: string;
  textContent: string;
  promptInjectionSignals: string[];
}): Promise<StoredUploadedFile> {
  const file: StoredUploadedFile = {
    id: crypto.randomUUID(),
    filename: input.filename,
    mimeType: input.mimeType,
    sizeBytes: Buffer.byteLength(input.textContent, 'utf8'),
    textContent: input.textContent,
    promptInjectionSignals: input.promptInjectionSignals,
    createdAt: new Date().toISOString(),
  };
  await mutateStore((store) => {
    store.uploadedFiles.unshift(file);
    if (store.uploadedFiles.length > 30) {
      store.uploadedFiles = store.uploadedFiles.slice(0, 30);
    }
  });
  return file;
}

export async function deleteUploadedFile(id: string): Promise<boolean> {
  return mutateStore((store) => {
  const next = store.uploadedFiles.filter((f) => f.id !== id);
  if (next.length === store.uploadedFiles.length) return false;
  store.uploadedFiles = next;
  return true;
  });
}

// --- Agent Execution Runs CRUD ---

export async function listAgentRuns(sessionId?: string): Promise<AgentExecutionRun[]> {
  const store = await ensureStore();
  if (sessionId) {
    return store.agentRuns.filter((r) => r.sessionId === sessionId);
  }
  return store.agentRuns;
}

export async function getAgentRun(id: string): Promise<AgentExecutionRun | null> {
  const store = await ensureStore();
  return store.agentRuns.find((r) => r.id === id) ?? null;
}

export async function upsertAgentRun(
  run: AgentExecutionRun,
  expectedApprovalKey?: string,
): Promise<AgentExecutionRun> {
  const copy = structuredClone(run);
  await mutateStore((store) => {
    const idx = store.agentRuns.findIndex((r) => r.id === run.id);
    const current = store.agentRuns[idx];
    if (expectedApprovalKey !== undefined && (current?.state !== 'AWAITING_APPROVAL' ||
        approvalKey(current.pendingApproval) !== expectedApprovalKey)) {
      throw new ApprovalConflict('This approval is no longer pending.');
    }
    if (idx >= 0) store.agentRuns[idx] = copy;
    else store.agentRuns.unshift(copy);
    // Keep all pending requests, even when there are more than 40 runs.
    store.agentRuns = store.agentRuns.filter((entry, index) => index < 40 || entry.state === 'AWAITING_APPROVAL');
  });
  return copy;
}

export async function deleteAgentRun(id: string): Promise<boolean> {
  return mutateStore((store) => {
    const next = store.agentRuns.filter((r) => r.id !== id);
    const deleted = next.length !== store.agentRuns.length;
    store.agentRuns = next;
    return deleted;
  });
}

// --- Phase 8: Dynamic Skills & Capability Gaps CRUD ---

export async function listDynamicSkills(): Promise<DynamicSkillRecord[]> {
  const store = await ensureStore();
  return store.dynamicSkills;
}

export async function getDynamicSkill(idOrSkillId: string): Promise<DynamicSkillRecord | null> {
  const store = await ensureStore();
  return (
    store.dynamicSkills.find(
      (s) => s.id === idOrSkillId || s.skillId === idOrSkillId,
    ) ?? null
  );
}

export async function upsertDynamicSkill(
  record: DynamicSkillRecord,
  expected?: Pick<DynamicSkillRecord, 'status' | 'contentHash' | 'updatedAt'>,
): Promise<DynamicSkillRecord> {
  const copy = structuredClone(record);
  await mutateStore((store) => {
    const idx = store.dynamicSkills.findIndex((s) => s.id === copy.id || s.skillId === copy.skillId);
    const previous = store.dynamicSkills[idx];
    if (expected && (!previous || previous.status !== expected.status || previous.contentHash !== expected.contentHash ||
        previous.updatedAt !== expected.updatedAt)) throw new Error('The displayed skill approval is stale.');
    if (idx >= 0) store.dynamicSkills[idx] = copy;
    else store.dynamicSkills.unshift(copy);
    store.dynamicSkills = store.dynamicSkills.filter((entry, index) => index < 80 || entry.status === 'AWAITING_APPROVAL');
  });
  return copy;
}

export async function deleteDynamicSkill(idOrSkillId: string): Promise<boolean> {
  return mutateStore((store) => {
    const next = store.dynamicSkills.filter((s) => s.id !== idOrSkillId && s.skillId !== idOrSkillId);
    const deleted = next.length !== store.dynamicSkills.length;
    store.dynamicSkills = next;
    return deleted;
  });
}

export async function listCapabilityGaps(): Promise<CapabilityGapReport[]> {
  const store = await ensureStore();
  return store.capabilityGaps;
}

export async function upsertCapabilityGap(
  gap: CapabilityGapReport,
): Promise<CapabilityGapReport> {
  const copy = structuredClone(gap);
  await mutateStore((store) => {
    const idx = store.capabilityGaps.findIndex((g) => g.id === gap.id);
    if (idx >= 0) {
      store.capabilityGaps[idx] = copy;
    } else {
      store.capabilityGaps.unshift(copy);
    }
    if (store.capabilityGaps.length > 60) {
      store.capabilityGaps = store.capabilityGaps.slice(0, 60);
    }
  });
  return copy;
}

export async function deleteCapabilityGap(id: string): Promise<boolean> {
  return mutateStore((store) => {
  const next = store.capabilityGaps.filter((g) => g.id !== id);
  if (next.length === store.capabilityGaps.length) return false;
  store.capabilityGaps = next;
  return true;
  });
}

export async function listExecutionCheckpoints(
  sessionId?: string,
): Promise<ExecutionCheckpoint[]> {
  const store = await ensureStore();
  if (!sessionId) return store.checkpoints;
  return store.checkpoints.filter((c) => c.sessionId === sessionId);
}

export async function getExecutionCheckpoint(
  runId: string,
): Promise<ExecutionCheckpoint | null> {
  const store = await ensureStore();
  return store.checkpoints.find((c) => c.runId === runId) ?? null;
}

export async function upsertExecutionCheckpoint(
  checkpoint: ExecutionCheckpoint,
): Promise<ExecutionCheckpoint> {
  const copy = structuredClone(checkpoint);
  await mutateStore((store) => {
    const idx = store.checkpoints.findIndex((c) => c.runId === checkpoint.runId);
    if (idx >= 0) {
      store.checkpoints[idx] = copy;
    } else {
      store.checkpoints.unshift(copy);
    }
    if (store.checkpoints.length > 60) {
      store.checkpoints = store.checkpoints.slice(0, 60);
    }
  });
  return copy;
}

export async function deleteExecutionCheckpoint(runId: string): Promise<boolean> {
  return mutateStore((store) => {
  const next = store.checkpoints.filter((c) => c.runId !== runId);
  if (next.length === store.checkpoints.length) return false;
  store.checkpoints = next;
  return true;
  });
}

export async function getIdempotencyRecord(
  key: string,
): Promise<IdempotencyRecord | null> {
  const store = await ensureStore();
  return store.idempotencyRecords.find((r) => r.key === key) ?? null;
}

export async function upsertIdempotencyRecord(
  record: IdempotencyRecord,
): Promise<IdempotencyRecord> {
  const copy = structuredClone(record);
  await mutateStore((store) => {
    const idx = store.idempotencyRecords.findIndex((r) => r.key === record.key);
    if (idx >= 0) {
      store.idempotencyRecords[idx] = copy;
    } else {
      store.idempotencyRecords.unshift(copy);
    }
    if (store.idempotencyRecords.length > 250) {
      store.idempotencyRecords = store.idempotencyRecords.slice(0, 250);
    }
  });
  return copy;
}

export async function markIdempotencyRolledBack(runId: string, stepIds?: readonly string[]): Promise<number> {
  return mutateStore((store) => {
    let updated = 0;
    for (const rec of store.idempotencyRecords) {
      if (rec.runId === runId && !rec.rolledBack && (!stepIds || stepIds.includes(rec.stepId))) {
        rec.rolledBack = true;
        updated += 1;
      }
    }
    return updated;
  });
}

export async function deleteIdempotencyRecordsForRun(
  runId: string,
): Promise<number> {
  return mutateStore((store) => {
    const before = store.idempotencyRecords.length;
    store.idempotencyRecords = store.idempotencyRecords.filter(
      (r) => r.runId !== runId,
    );
    return before - store.idempotencyRecords.length;
  });
}

export async function listRecoveryDiagnoses(): Promise<RootCauseDiagnosis[]> {
  const store = await ensureStore();
  return store.recoveryDiagnoses;
}

export async function recordPersistedDiagnosis(
  diagnosis: RootCauseDiagnosis,
): Promise<RootCauseDiagnosis> {
  const copy = structuredClone(diagnosis);
  await mutateStore((store) => {
    const idx = store.recoveryDiagnoses.findIndex((d) => d.id === diagnosis.id);
    if (idx >= 0) {
      store.recoveryDiagnoses[idx] = copy;
    } else {
      store.recoveryDiagnoses.unshift(copy);
    }
    if (store.recoveryDiagnoses.length > 80) {
      store.recoveryDiagnoses = store.recoveryDiagnoses.slice(0, 80);
    }
  });
  return copy;
}

export async function deleteRecoveryDiagnosis(id: string): Promise<boolean> {
  return mutateStore((store) => {
  const next = store.recoveryDiagnoses.filter((d) => d.id !== id);
  if (next.length === store.recoveryDiagnoses.length) return false;
  store.recoveryDiagnoses = next;
  return true;
  });
}



