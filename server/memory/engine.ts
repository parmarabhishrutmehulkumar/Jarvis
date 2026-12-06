import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import {
  createMemory,
  deleteMemory,
  listMemories,
  replaceMemories,
  type StoredMemory,
  updateMemory,
} from '../storage.ts';
import {
  filterCloudSafeMemories,
  isExplicitlyPrivateText,
  sanitizeForCloudProvider,
} from '../context/privacy.ts';
import { estimateTokens, tokenizeMultilingual } from '../context/retrieval.ts';
import type {
  MemoryCategory,
  MemoryConfidence,
  MemoryRetrievalMetrics,
  MemorySearchResultItem,
  MemorySource,
  MemoryType,
  PersistentMemoryRecord,
} from './types.ts';

const metrics: MemoryRetrievalMetrics = {
  retrievalCount: 0,
  lastRetrievalLatencyMs: 0,
  avgRetrievalLatencyMs: 0,
  lastRetrievedCount: 0,
  lastMemoryTokensUsed: 0,
  totalMemoryTokensServed: 0,
  semanticEmbeddingHits: 0,
  localFallbackHits: 0,
  autoExtractedCount: 0,
  deduplicatedCount: 0,
  conflictsResolvedCount: 0,
  expiredPrunedCount: 0,
};

let totalLatencyAccum = 0;

let cachedAiKey: string | undefined;
let cachedAiClient: GoogleGenAI | null = null;
let embeddingScopeUnavailable = false;

function getEmbedClient(): GoogleGenAI | null {
  if (embeddingScopeUnavailable) return null;
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) return null;
  if (!cachedAiClient || cachedAiKey !== key) {
    cachedAiKey = key;
    cachedAiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
  }
  return cachedAiClient;
}

export function getMemoryMetrics(): MemoryRetrievalMetrics {
  return { ...metrics };
}

export function incrementAutoExtractedCount(count = 1): void {
  metrics.autoExtractedCount += count;
}

export function computeContentHash(title: string, content: string): string {
  return crypto
    .createHash('sha256')
    .update(`${title.trim().toLowerCase()}::${content.trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 16);
}

export function isMemoryExpired(
  memory: Pick<PersistentMemoryRecord, 'expiresAt'>,
  nowMs = Date.now(),
): boolean {
  if (!memory.expiresAt) return false;
  const ts = Date.parse(memory.expiresAt);
  if (!Number.isFinite(ts)) return false;
  return ts <= nowMs;
}

export function isMemoryActive(
  memory: PersistentMemoryRecord,
  nowMs = Date.now(),
): boolean {
  if (memory.supersededBy) return false;
  if (isMemoryExpired(memory, nowMs)) return false;
  return true;
}

function normalizedWordSet(text: string): Set<string> {
  const tokens = tokenizeMultilingual(text);
  return new Set(tokens);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function trigramMap(text: string): Map<string, number> {
  const clean = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const map = new Map<string, number>();
  if (clean.length < 3) {
    if (clean) map.set(clean, 1);
    return map;
  }
  for (let i = 0; i <= clean.length - 3; i++) {
    const tri = clean.slice(i, i + 3);
    map.set(tri, (map.get(tri) ?? 0) + 1);
  }
  return map;
}

export function computeLocalSemanticSimilarity(aText: string, bText: string): number {
  const aMap = trigramMap(aText);
  const bMap = trigramMap(bText);
  if (aMap.size === 0 || bMap.size === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of aMap.entries()) {
    normA += v * v;
    const bv = bMap.get(k);
    if (bv) dot += v * bv;
  }
  for (const v of bMap.values()) {
    normB += v * v;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return Math.max(0, dot / (Math.sqrt(normA) * Math.sqrt(normB)));
}

async function embedTextWithTimeout(
  text: string,
  timeoutMs = 1100,
): Promise<number[] | null> {
  const ai = getEmbedClient();
  if (!ai) return null;
  try {
    const res = await Promise.race([
      ai.models.embedContent({
        model: 'gemini-embedding-2',
        contents: text.slice(0, 1200),
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    const values = res?.embeddings?.[0]?.values;
    return Array.isArray(values) && values.length > 0 ? values : null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (/PERMISSION_DENIED|ACCESS_TOKEN_SCOPE_INSUFFICIENT|API_KEY_INVALID/i.test(msg)) {
      embeddingScopeUnavailable = true;
    }
    return null;
  }
}

function scheduleBackgroundEmbedding(memory: StoredMemory): void {
  if (memory.sensitivity === 'private' || embeddingScopeUnavailable) return;
  const hash = computeContentHash(memory.title, memory.content);
  if (memory.embedding && memory.embeddingHash === hash) return;
  void embedTextWithTimeout(`${memory.title}\n${memory.content}`, 2500).then(
    async (vec) => {
      if (vec) {
        await updateMemory(memory.id, {
          embedding: vec,
          embeddingHash: hash,
        }).catch(() => undefined);
      }
    },
  );
}

export interface UpsertMemoryCandidate {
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
}

export interface UpsertMemoryOutcome {
  record: StoredMemory;
  action: 'created' | 'deduplicated' | 'conflict_resolved' | 'preserved_confirmed';
  supersededId?: string;
}

export async function upsertMemoryIntelligently(
  candidate: UpsertMemoryCandidate,
): Promise<UpsertMemoryOutcome> {
  const nowMs = Date.now();
  const all = await listMemories();
  const active = all.filter((m) => isMemoryActive(m, nowMs));

  const sensitivity: 'standard' | 'private' =
    candidate.sensitivity === 'private' ||
    isExplicitlyPrivateText(candidate.title) ||
    isExplicitlyPrivateText(candidate.content)
      ? 'private'
      : 'standard';

  const cleanTitle =
    sensitivity === 'private'
      ? candidate.title.trim().slice(0, 120)
      : sanitizeForCloudProvider(candidate.title.trim().slice(0, 120)).sanitizedText;
  const cleanContent =
    sensitivity === 'private'
      ? candidate.content.trim().slice(0, 2000)
      : sanitizeForCloudProvider(candidate.content.trim().slice(0, 2000)).sanitizedText;

  const candConfidence: MemoryConfidence = candidate.confidence ?? 'confirmed';
  const candWords = normalizedWordSet(`${cleanTitle} ${cleanContent}`);

  // 1. Deduplication check: identical conflictKey + identical meaning, or high content similarity
  for (const existing of active) {
    if (existing.sensitivity !== sensitivity) continue;
    const sameContent =
      existing.content.trim().toLowerCase() === cleanContent.toLowerCase() &&
      existing.title.trim().toLowerCase() === cleanTitle.toLowerCase();
    const existingWords = normalizedWordSet(`${existing.title} ${existing.content}`);
    const similarity = jaccardSimilarity(candWords, existingWords);

    if (sameContent || (similarity >= 0.84 && existing.category === candidate.category)) {
      metrics.deduplicatedCount += 1;
      const mergedTags = Array.from(
        new Set([...(existing.tags ?? []), ...(candidate.tags ?? [])]),
      ).slice(0, 12);
      const updated = await updateMemory(existing.id, {
        confidence:
          candConfidence === 'confirmed' || existing.confidence === 'confirmed'
            ? 'confirmed'
            : 'inferred',
        certaintyScore: Math.max(
          existing.certaintyScore,
          candidate.certaintyScore ?? (candConfidence === 'confirmed' ? 1.0 : 0.75),
        ),
        importance: Math.max(existing.importance, candidate.importance ?? 3),
        tags: mergedTags,
        accessCount: existing.accessCount + 1,
        lastAccessedAt: new Date().toISOString(),
        expiresAt:
          candidate.expiresAt !== undefined ? candidate.expiresAt : existing.expiresAt,
      });
      return {
        record: updated ?? existing,
        action: 'deduplicated',
      };
    }
  }

  // 2. Conflict resolution check: matching conflictKey OR matching exact title+category
  const conflicting = active.find((existing) => {
    if (
      candidate.conflictKey &&
      existing.conflictKey &&
      candidate.conflictKey.toLowerCase() === existing.conflictKey.toLowerCase()
    ) {
      return true;
    }
    return (
      existing.category === candidate.category &&
      existing.title.trim().toLowerCase() === cleanTitle.toLowerCase()
    );
  });

  if (conflicting) {
    // Protect confirmed user facts from silent overwrite by low-confidence auto-inferences
    if (conflicting.confidence === 'confirmed' && candConfidence === 'inferred') {
      return {
        record: conflicting,
        action: 'preserved_confirmed',
      };
    }

    const replacement = await createMemory({
      title: cleanTitle,
      content: cleanContent,
      category: candidate.category,
      memoryType: candidate.memoryType,
      sensitivity,
      confidence: candConfidence,
      certaintyScore:
        candidate.certaintyScore ?? (candConfidence === 'confirmed' ? 1.0 : 0.76),
      importance: Math.max(conflicting.importance, candidate.importance ?? 4),
      source: candidate.source ?? 'user',
      projectName: candidate.projectName ?? conflicting.projectName,
      tags: Array.from(
        new Set([...(conflicting.tags ?? []), ...(candidate.tags ?? [])]),
      ).slice(0, 12),
      conflictKey: candidate.conflictKey ?? conflicting.conflictKey,
      expiresAt: candidate.expiresAt ?? null,
    });

    // Mark superseded link on old record + store supersedes on replacement
    const allLatest = await listMemories();
    const mapped = allLatest.map((item) => {
      if (item.id === conflicting.id) {
        return { ...item, supersededBy: replacement.id };
      }
      if (item.id === replacement.id) {
        return {
          ...item,
          supersedes: conflicting.id,
          version: conflicting.version + 1,
        };
      }
      return item;
    });
    await replaceMemories(mapped);
    metrics.conflictsResolvedCount += 1;
    scheduleBackgroundEmbedding(replacement);
    return {
      record: {
        ...replacement,
        supersedes: conflicting.id,
        version: conflicting.version + 1,
      },
      action: 'conflict_resolved',
      supersededId: conflicting.id,
    };
  }

  // 3. Clean create
  const created = await createMemory({
    title: cleanTitle,
    content: cleanContent,
    category: candidate.category,
    memoryType: candidate.memoryType,
    sensitivity,
    confidence: candConfidence,
    certaintyScore:
      candidate.certaintyScore ?? (candConfidence === 'confirmed' ? 1.0 : 0.72),
    importance: candidate.importance ?? 3,
    source: candidate.source ?? 'user',
    projectName: candidate.projectName,
    tags: candidate.tags ?? [],
    conflictKey: candidate.conflictKey,
    expiresAt: candidate.expiresAt ?? null,
  });

  scheduleBackgroundEmbedding(created);
  return { record: created, action: 'created' };
}

export async function forgetMemoriesByQuery(query: string): Promise<{
  forgottenCount: number;
  forgottenIds: string[];
  forgottenTitles: string[];
}> {
  const cleanQuery = query.trim().toLowerCase();
  if (!cleanQuery) {
    return { forgottenCount: 0, forgottenIds: [], forgottenTitles: [] };
  }

  const all = await listMemories();
  const queryTokens = tokenizeMultilingual(cleanQuery);

  const matched = all.filter((item) => {
    const haystack =
      `${item.title} ${item.content} ${item.projectName ?? ''} ${item.conflictKey ?? ''} ${item.tags.join(' ')}`.toLowerCase();
    if (haystack.includes(cleanQuery)) return true;
    if (queryTokens.length === 0) return false;
    const itemTokens = new Set(tokenizeMultilingual(haystack));
    let hits = 0;
    for (const qt of queryTokens) {
      if (itemTokens.has(qt)) hits += 1;
    }
    return hits >= Math.max(1, Math.ceil(queryTokens.length * 0.6));
  });

  const forgottenIds: string[] = [];
  const forgottenTitles: string[] = [];
  for (const m of matched) {
    const ok = await deleteMemory(m.id);
    if (ok) {
      forgottenIds.push(m.id);
      forgottenTitles.push(m.title);
    }
  }

  return {
    forgottenCount: forgottenIds.length,
    forgottenIds,
    forgottenTitles,
  };
}

export async function runMemoryMaintenance(): Promise<{
  expiredPruned: number;
  remainingCount: number;
}> {
  const nowMs = Date.now();
  const all = await listMemories();
  const kept = all.filter((m) => !isMemoryExpired(m, nowMs));
  const expiredPruned = all.length - kept.length;
  if (expiredPruned > 0) {
    await replaceMemories(kept);
    metrics.expiredPrunedCount += expiredPruned;
  }
  return { expiredPruned, remainingCount: kept.length };
}

export async function retrieveRelevantMemories(params: {
  query: string;
  memories?: StoredMemory[];
  limit?: number;
  includePrivate?: boolean;
  semanticSearchEnabled?: boolean;
  activeTopic?: string | null;
  projectHint?: string | null;
  recordMetrics?: boolean;
}): Promise<{
  results: MemorySearchResultItem[];
  retrievalLatencyMs: number;
  usedSemanticEmbeddings: boolean;
  blockedPrivateCount: number;
  redactionsCount: number;
  redactedCategories: string[];
  tokenEstimate: number;
}> {
  const startedAt = Date.now();
  const nowMs = Date.now();
  const rawMemories = params.memories ?? (await listMemories());
  const limit = Math.max(1, Math.min(20, params.limit ?? 6));

  // Exclude expired & superseded first
  const activeMemories = rawMemories.filter((m) => isMemoryActive(m, nowMs));

  let candidateMemories = activeMemories;
  let blockedPrivateCount = 0;
  let redactionsCount = 0;
  const redactedCategories: string[] = [];

  if (!params.includePrivate) {
    const filtered = filterCloudSafeMemories(activeMemories);
    candidateMemories = filtered.safeMemories;
    blockedPrivateCount = filtered.blockedCount;
    redactionsCount = filtered.redactionsCount;
    redactedCategories.push(...filtered.redactedCategories);
  }

  const effectiveQuery = sanitizeForCloudProvider(
    `${params.query} ${params.activeTopic ?? ''} ${params.projectHint ?? ''}`,
  ).sanitizedText.trim();
  const queryTokens = tokenizeMultilingual(effectiveQuery);

  let queryEmbedding: number[] | null = null;
  if (params.semanticSearchEnabled !== false && candidateMemories.length > 0) {
    // Only attempt remote embedding when there is at least one cached vector or standard records
    const hasEmbeddedCandidate = candidateMemories.some(
      (m) => Array.isArray(m.embedding) && m.embedding.length > 0,
    );
    if (hasEmbeddedCandidate) {
      queryEmbedding = await embedTextWithTimeout(effectiveQuery, 900);
    }
    // Kick off lazy background embedding for un-embedded standard memories
    for (const m of candidateMemories.slice(0, 6)) {
      scheduleBackgroundEmbedding(m);
    }
  }

  let usedSemanticEmbeddings = Boolean(queryEmbedding);

  const scored: MemorySearchResultItem[] = candidateMemories.map((m) => {
    const candidateText = `${m.title} ${m.content} ${m.projectName ?? ''} ${m.tags.join(' ')}`;

    // 1. Semantic score (vector cosine when available, blended with local semantic trigram cosine)
    const localSim = computeLocalSemanticSimilarity(effectiveQuery, candidateText);
    let semanticScore = localSim;
    if (
      queryEmbedding &&
      Array.isArray(m.embedding) &&
      m.embedding.length === queryEmbedding.length
    ) {
      const vecSim = cosineSimilarity(queryEmbedding, m.embedding);
      semanticScore = vecSim * 0.72 + localSim * 0.28;
    }

    // 2. Lexical score
    const candTokens = new Set(tokenizeMultilingual(candidateText));
    let lexicalHits = 0;
    for (const qt of queryTokens) {
      if (candTokens.has(qt)) lexicalHits += 1;
      else {
        for (const ct of candTokens) {
          if (qt.length >= 4 && ct.length >= 4 && (ct.startsWith(qt.slice(0, 4)) || qt.startsWith(ct.slice(0, 4)))) {
            lexicalHits += 0.5;
            break;
          }
        }
      }
    }
    const lexicalScore =
      queryTokens.length > 0
        ? Math.min(1, lexicalHits / Math.max(1, Math.min(queryTokens.length, 4)))
        : 0;

    // 3. Recency score (14-day half-life decay based on updatedAt / lastAccessedAt)
    const refIso = m.lastAccessedAt || m.updatedAt || m.createdAt;
    const ageHours = Math.max(0, (nowMs - Date.parse(refIso)) / (1000 * 60 * 60));
    const recencyScore = Number.isFinite(ageHours)
      ? Math.exp(-ageHours / (24 * 14))
      : 0.5;

    // 4. Importance & epistemic certainty score
    const baseImp = Math.max(1, Math.min(5, m.importance)) / 5;
    const certaintyWeight = m.confidence === 'confirmed' ? 1.0 : 0.75 * m.certaintyScore;
    const importanceScore = baseImp * certaintyWeight;

    // Bonus for preferences/procedures/project alignment
    let affinityBoost = 0;
    if (m.category === 'preference') affinityBoost += 0.08;
    if (
      params.projectHint &&
      m.projectName &&
      params.projectHint.toLowerCase().includes(m.projectName.toLowerCase())
    ) {
      affinityBoost += 0.25;
    }

    const totalScore =
      semanticScore * 0.44 +
      lexicalScore * 0.30 +
      recencyScore * 0.14 +
      importanceScore * 0.12 +
      affinityBoost;

    return {
      memory: m,
      score: Number(totalScore.toFixed(4)),
      semanticScore: Number(semanticScore.toFixed(4)),
      lexicalScore: Number(lexicalScore.toFixed(4)),
      recencyScore: Number(recencyScore.toFixed(4)),
      importanceScore: Number(importanceScore.toFixed(4)),
    };
  });

  scored.sort((a, b) => b.score - a.score);
  const topResults = scored.slice(0, limit);

  const formattedPreview = formatCompressedMemoriesForPrompt(topResults, 450).block;
  const tokenEstimate = estimateTokens(formattedPreview);
  const retrievalLatencyMs = Date.now() - startedAt;

  if (params.recordMetrics !== false) {
    metrics.retrievalCount += 1;
    metrics.lastRetrievalLatencyMs = retrievalLatencyMs;
    totalLatencyAccum += retrievalLatencyMs;
    metrics.avgRetrievalLatencyMs = Math.round(
      totalLatencyAccum / metrics.retrievalCount,
    );
    metrics.lastRetrievedCount = topResults.length;
    metrics.lastMemoryTokensUsed = tokenEstimate;
    metrics.totalMemoryTokensServed += tokenEstimate;
    if (usedSemanticEmbeddings) {
      metrics.semanticEmbeddingHits += 1;
    } else {
      metrics.localFallbackHits += 1;
    }
  }

  return {
    results: topResults,
    retrievalLatencyMs,
    usedSemanticEmbeddings,
    blockedPrivateCount,
    redactionsCount,
    redactedCategories: Array.from(new Set(redactedCategories)),
    tokenEstimate,
  };
}

export function formatCompressedMemoriesForPrompt(
  items: MemorySearchResultItem[],
  maxTokens: number,
): { block: string; includedIds: string[]; tokenCount: number } {
  if (items.length === 0 || maxTokens <= 24) {
    return { block: '', includedIds: [], tokenCount: 0 };
  }

  const lines: string[] = [];
  const includedIds: string[] = [];
  let runningTokens = 8;

  for (const entry of items) {
    const m = entry.memory;
    const epistemicTag =
      m.confidence === 'confirmed'
        ? `CONFIRMED · ${m.memoryType}/${m.category}`
        : `INFERRED (${Math.round(m.certaintyScore * 100)}%) · ${m.memoryType}/${m.category}`;
    const projectTag = m.projectName ? ` · project:${m.projectName}` : '';
    const snippetMax = Math.max(40, Math.min(180, Math.floor((maxTokens - runningTokens) * 2.5)));
    const trimmedContent =
      m.content.length > snippetMax
        ? `${m.content.slice(0, snippetMax - 3)}...`
        : m.content;
    const line = `- [${epistemicTag}${projectTag} · imp:${m.importance}] ${m.title}: ${trimmedContent}`;
    const lineTokens = estimateTokens(line);

    if (runningTokens + lineTokens > maxTokens && lines.length > 0) {
      break;
    }
    lines.push(line);
    includedIds.push(m.id);
    runningTokens += lineTokens;
  }

  const block = lines.length > 0 ? `[Relevant Memory]\n${lines.join('\n')}` : '';
  return {
    block,
    includedIds,
    tokenCount: estimateTokens(block),
  };
}
