import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ConversationTurnRecord,
  EntityBinding,
  ExecutionRecord,
  LanguageProfile,
  WorkingMemoryState,
} from './interfaces.ts';
import type { ToolMutationTarget } from '../agent/types.ts';
import {
  analyzeTopicAndObjective,
  compressTurnSummary,
  detectLanguageProfile,
  estimateTokens,
  extractEntitiesFromText,
} from './retrieval.ts';
import { isExplicitlyPrivateText, sanitizeForCloudProvider } from './privacy.ts';

const DATA_DIR = path.resolve(process.env.PROJECT_X_DATA_DIR ?? 'data');
const SESSIONS_PATH = path.join(DATA_DIR, 'context-sessions.json');
const MAX_STORED_SESSIONS = 25;
const VERBATIM_WINDOW_FOR_COMPRESSION = 4;
const MAX_TURNS_PER_SESSION = 60;
const MAX_ENTITIES_PER_SESSION = 18;
const MAX_EXECUTIONS_PER_SESSION = 12;

interface PersistedSessionMap {
  sessions: Record<string, WorkingMemoryState>;
}

let memoryCache: Map<string, WorkingMemoryState> | null = null;
let writeQueue: Promise<void> = Promise.resolve();

function createBlankWorkingMemory(sessionId: string): WorkingMemoryState {
  const now = new Date().toISOString();
  return {
    sessionId,
    createdAt: now,
    updatedAt: now,
    turnCount: 0,
    currentObjective: null,
    activeTopic: null,
    preferredLanguage: 'english',
    activeTaskIds: [],
    activeTaskTitles: [],
    lastReferencedEntity: null,
    entities: [],
    recentExecutions: [],
    pendingFollowUp: null,
    interruptedTurn: null,
    compressedSummary: '',
    summarizedTurnCount: 0,
    turns: [],
  };
}

async function ensureCache(): Promise<Map<string, WorkingMemoryState>> {
  if (memoryCache) return memoryCache;
  try {
    const raw = await fs.readFile(SESSIONS_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<PersistedSessionMap>;
    const map = new Map<string, WorkingMemoryState>();
    if (parsed.sessions && typeof parsed.sessions === 'object') {
      for (const [id, state] of Object.entries(parsed.sessions)) {
        if (state && typeof state === 'object') {
          map.set(id, {
            ...createBlankWorkingMemory(id),
            ...state,
          });
        }
      }
    }
    memoryCache = map;
  } catch {
    memoryCache = new Map<string, WorkingMemoryState>();
  }
  return memoryCache;
}

async function persistCache(): Promise<void> {
  const cache = await ensureCache();
  // Prune oldest sessions if above MAX_STORED_SESSIONS
  if (cache.size > MAX_STORED_SESSIONS) {
    const sorted = Array.from(cache.values()).sort((a, b) =>
      a.updatedAt.localeCompare(b.updatedAt),
    );
    const toRemove = sorted.length - MAX_STORED_SESSIONS;
    for (let i = 0; i < toRemove; i++) {
      cache.delete(sorted[i].sessionId);
    }
  }
  const obj: PersistedSessionMap = {
    sessions: Object.fromEntries(cache.entries()),
  };
  writeQueue = writeQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(SESSIONS_PATH, JSON.stringify(obj, null, 2), 'utf-8');
  });
  return writeQueue;
}

export function normalizeSessionId(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return 'default-session';
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 80);
  return cleaned || 'default-session';
}

export async function getOrCreateSession(
  rawSessionId?: string | null,
): Promise<WorkingMemoryState> {
  const sessionId = normalizeSessionId(rawSessionId);
  const cache = await ensureCache();
  let state = cache.get(sessionId);
  if (!state) {
    state = createBlankWorkingMemory(sessionId);
    cache.set(sessionId, state);
  }
  return state;
}

export async function getSessionSnapshot(
  rawSessionId?: string | null,
): Promise<WorkingMemoryState> {
  const state = await getOrCreateSession(rawSessionId);
  return structuredClone(state);
}

function mergeEntities(
  existing: EntityBinding[],
  incoming: EntityBinding[],
): EntityBinding[] {
  const map = new Map<string, EntityBinding>();
  for (const item of existing) {
    map.set(`${item.key.toLowerCase()}::${item.value.toLowerCase()}`, item);
  }
  for (const item of incoming) {
    map.set(`${item.key.toLowerCase()}::${item.value.toLowerCase()}`, item);
  }
  return Array.from(map.values())
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    .slice(-MAX_ENTITIES_PER_SESSION);
}

export async function recordCompletedTurn(params: {
  sessionId?: string | null;
  userPrompt: string;
  assistantResponse: string;
  source?: 'text' | 'live-voice';
  toolsUsed?: string[];
  executionRecords?: Array<{
    toolName: string;
    ok: boolean;
    summary: string;
    mutatedStore?: ToolMutationTarget;
  }>;
  activeTaskIds?: string[];
  activeTaskTitles?: string[];
  interrupted?: boolean;
}): Promise<WorkingMemoryState> {
  const sessionId = normalizeSessionId(params.sessionId);
  const state = await getOrCreateSession(sessionId);
  const nowIso = new Date().toISOString();

  const sanitizedUser = isExplicitlyPrivateText(params.userPrompt)
    ? '[Private prompt withheld]'
    : sanitizeForCloudProvider(params.userPrompt).sanitizedText;
  const sanitizedAssistant = isExplicitlyPrivateText(params.assistantResponse)
    ? '[Private response withheld]'
    : sanitizeForCloudProvider(params.assistantResponse).sanitizedText;

  const lang: LanguageProfile = detectLanguageProfile(
    sanitizedUser,
    state.preferredLanguage,
  );
  const topicAnalysis = analyzeTopicAndObjective({
    prompt: sanitizedUser,
    currentTopic: state.activeTopic,
    currentObjective: state.currentObjective,
  });

  state.turnCount += 1;
  state.updatedAt = nowIso;
  state.preferredLanguage = lang;
  state.activeTopic = topicAnalysis.topic;
  state.currentObjective = topicAnalysis.objective;

  const extracted = [
    ...extractEntitiesFromText(sanitizedUser, state.turnCount, nowIso),
    ...extractEntitiesFromText(sanitizedAssistant, state.turnCount, nowIso),
  ];
  state.entities = mergeEntities(state.entities, extracted);
  if (extracted.length > 0) {
    state.lastReferencedEntity = extracted[extracted.length - 1].value;
  }

  if (params.activeTaskIds) {
    state.activeTaskIds = params.activeTaskIds.slice(0, 10);
  }
  if (params.activeTaskTitles && params.activeTaskTitles.length > 0) {
    state.activeTaskTitles = params.activeTaskTitles.slice(0, 10);
    state.lastReferencedEntity =
      params.activeTaskTitles[0] || state.lastReferencedEntity;
  }

  if (params.executionRecords && params.executionRecords.length > 0) {
    const additions: ExecutionRecord[] = params.executionRecords.map((rec) => ({
      id: crypto.randomUUID(),
      turnIndex: state.turnCount,
      toolName: rec.toolName,
      ok: rec.ok,
      summary: sanitizeForCloudProvider(rec.summary).sanitizedText,
      mutatedStore: rec.mutatedStore,
      timestamp: nowIso,
    }));
    state.recentExecutions = [
      ...state.recentExecutions,
      ...additions,
    ].slice(-MAX_EXECUTIONS_PER_SESSION);
  }

  const record: ConversationTurnRecord = {
    id: crypto.randomUUID(),
    turnIndex: state.turnCount,
    userPrompt: sanitizedUser,
    assistantResponse: sanitizedAssistant,
    language: lang,
    topic: state.activeTopic,
    objective: state.currentObjective,
    source: params.source ?? 'text',
    toolsUsed: params.toolsUsed ?? [],
    interrupted: Boolean(params.interrupted),
    timestamp: nowIso,
    estimatedTokens:
      estimateTokens(sanitizedUser) + estimateTokens(sanitizedAssistant),
  };

  state.turns.push(record);

  // If this turn wasn't interrupted, clear prior pending interruption marker
  if (!params.interrupted) {
    state.interruptedTurn = null;
    state.pendingFollowUp =
      sanitizedAssistant.trim().endsWith('?')
        ? sanitizedAssistant.split('\n').pop()?.slice(-140) ?? null
        : null;
  }

  // Compress turns that fall behind the recent verbatim window
  const unsummarizedCount = state.turns.length - state.summarizedTurnCount;
  if (unsummarizedCount > VERBATIM_WINDOW_FOR_COMPRESSION) {
    const cutoff = state.turns.length - VERBATIM_WINDOW_FOR_COMPRESSION;
    const toSummarize = state.turns.slice(state.summarizedTurnCount, cutoff);
    if (toSummarize.length > 0) {
      state.compressedSummary = compressTurnSummary(
        toSummarize,
        state.compressedSummary,
      );
      state.summarizedTurnCount = cutoff;
    }
  }

  if (state.turns.length > MAX_TURNS_PER_SESSION) {
    const overflow = state.turns.length - MAX_TURNS_PER_SESSION;
    state.turns = state.turns.slice(overflow);
    state.summarizedTurnCount = Math.max(0, state.summarizedTurnCount - overflow);
  }

  await persistCache();
  return structuredClone(state);
}

export async function recordInterruptedTurn(params: {
  sessionId?: string | null;
  userPrompt: string;
  partialResponse: string;
  source?: 'text' | 'live-voice';
}): Promise<WorkingMemoryState> {
  const sessionId = normalizeSessionId(params.sessionId);
  const state = await getOrCreateSession(sessionId);
  const nowIso = new Date().toISOString();

  const cleanPrompt = isExplicitlyPrivateText(params.userPrompt)
    ? '[Private prompt withheld]'
    : sanitizeForCloudProvider(params.userPrompt).sanitizedText;
  const cleanPartial = isExplicitlyPrivateText(params.partialResponse)
    ? '[Private partial output withheld]'
    : sanitizeForCloudProvider(params.partialResponse).sanitizedText;

  const topicAnalysis = analyzeTopicAndObjective({
    prompt: cleanPrompt,
    currentTopic: state.activeTopic,
    currentObjective: state.currentObjective,
  });

  state.updatedAt = nowIso;
  state.activeTopic = topicAnalysis.topic;
  state.currentObjective = topicAnalysis.objective;
  state.interruptedTurn = {
    prompt: cleanPrompt,
    partialResponse: cleanPartial,
    source: params.source ?? 'text',
    interruptedAt: nowIso,
  };
  state.pendingFollowUp = `Interrupted while addressing: ${cleanPrompt.slice(0, 90)}`;

  // Also log the interrupted turn so retrieval/history reflects it if resumed
  state.turnCount += 1;
  state.turns.push({
    id: crypto.randomUUID(),
    turnIndex: state.turnCount,
    userPrompt: cleanPrompt,
    assistantResponse: cleanPartial || '(Interrupted before output)',
    language: detectLanguageProfile(cleanPrompt, state.preferredLanguage),
    topic: state.activeTopic,
    objective: state.currentObjective,
    source: params.source ?? 'text',
    toolsUsed: [],
    interrupted: true,
    timestamp: nowIso,
    estimatedTokens: estimateTokens(cleanPrompt) + estimateTokens(cleanPartial),
  });

  await persistCache();
  return structuredClone(state);
}

export async function resetSession(
  rawSessionId?: string | null,
): Promise<WorkingMemoryState> {
  const sessionId = normalizeSessionId(rawSessionId);
  const cache = await ensureCache();
  const fresh = createBlankWorkingMemory(sessionId);
  cache.set(sessionId, fresh);
  await persistCache();
  return structuredClone(fresh);
}

export async function deleteSession(rawSessionId?: string | null): Promise<void> {
  const sessionId = normalizeSessionId(rawSessionId);
  const cache = await ensureCache();
  if (cache.delete(sessionId)) {
    await persistCache();
  }
}
