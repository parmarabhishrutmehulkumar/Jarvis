import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  createTask,
  deleteMemory,
  deleteTask,
  listMemories,
  updateMemory,
  updateTaskStatus,
} from '../server/storage.ts';
import {
  formatCompressedMemoriesForPrompt,
  getMemoryMetrics,
  retrieveRelevantMemories,
  runMemoryMaintenance,
  upsertMemoryIntelligently,
} from '../server/memory/engine.ts';
import {
  executeExplicitMemoryCommand,
  extractLongTermMemoriesFromTurn,
  parseExplicitMemoryCommand,
} from '../server/memory/extractor.ts';
import { durableMemoryStorage } from '../server/memory/storageAdapter.ts';
import { assembleEngineeredContext } from '../server/context/retrieval.ts';
import {
  deleteSession,
  getSessionSnapshot,
} from '../server/context/sessionStore.ts';
import { executeServerTool, TOOL_DESCRIPTORS } from '../server/tools.ts';

const createdMemoryIds = new Set<string>();
const createdTaskIds = new Set<string>();
const createdSessionIds = new Set<string>();

function trackMem(id: string): string {
  createdMemoryIds.add(id);
  return id;
}

afterEach(async () => {
  for (const id of createdMemoryIds) {
    await deleteMemory(id);
  }
  createdMemoryIds.clear();

  for (const tid of createdTaskIds) {
    await deleteTask(tid);
  }
  createdTaskIds.clear();

  for (const sid of createdSessionIds) {
    await deleteSession(sid);
  }
  createdSessionIds.clear();
});

describe('Phase 4: Persistent Memory & Personal Intelligence', () => {
  it('persists semantic, episodic, procedural memories and task history durably across reads', async () => {
    const sem = await upsertMemoryIntelligently({
      title: 'Project Helios Stack',
      content: 'Project Helios uses React 19, Three.js, and Node WebSockets.',
      category: 'project',
      memoryType: 'semantic',
      projectName: 'Helios',
      importance: 5,
      confidence: 'confirmed',
    });
    trackMem(sem.record.id);

    const epi = await upsertMemoryIntelligently({
      title: 'Helios Architecture Decision',
      content: 'Decided to store memories atomically with temp-file rename.',
      category: 'decision',
      memoryType: 'episodic',
      projectName: 'Helios',
      importance: 4,
      confidence: 'confirmed',
    });
    trackMem(epi.record.id);

    const proc = await upsertMemoryIntelligently({
      title: 'Release Checklist Procedure',
      content: 'Always run tsc --noEmit and npm test before restarting server.',
      category: 'procedure',
      memoryType: 'procedural',
      importance: 4,
      confidence: 'confirmed',
    });
    trackMem(proc.record.id);

    const task = await createTask({
      title: 'Verify Helios Deployment Gate',
      notes: 'Confirm smoke checks pass',
      priority: 'high',
    });
    createdTaskIds.add(task.id);
    await updateTaskStatus(task.id, 'completed');

    // Re-read from disk-backed durable store
    const allFromDisk = await durableMemoryStorage.readAllMemories();
    assert.ok(allFromDisk.some((m) => m.id === sem.record.id && m.memoryType === 'semantic'));
    assert.ok(allFromDisk.some((m) => m.id === epi.record.id && m.memoryType === 'episodic'));
    assert.ok(allFromDisk.some((m) => m.id === proc.record.id && m.memoryType === 'procedural'));

    const sid = `test-mem-${crypto.randomUUID().slice(0, 8)}`;
    createdSessionIds.add(sid);
    const wm = await getSessionSnapshot(sid);

    const ctx = assembleEngineeredContext({
      workingMemory: wm,
      prompt: 'Review Project Helios release workflow and completed deployment gate.',
      memories: [sem.record, epi.record, proc.record],
      tasks: [{ ...task, status: 'completed' }],
      observations: [],
      tools: TOOL_DESCRIPTORS,
      includeMemoryContext: true,
    });

    assert.match(ctx.systemInstruction, /Project Helios Stack/);
    assert.match(ctx.systemInstruction, /Verify Helios Deployment Gate/);
  });

  it('selectively auto-extracts long-term information when enabled and skips trivial/private turns', async () => {
    const beforeIds = new Set((await listMemories()).map((m) => m.id));

    // Disabled setting extracts zero entries
    const disabledCount = await extractLongTermMemoriesFromTurn({
      userPrompt: 'My preferred language is Gujarati and we decided to ship Friday.',
      assistantResponse: 'Noted.',
      autoExtractEnabled: false,
    });
    assert.equal(disabledCount, 0);

    // Small talk extracts zero entries
    const smallTalkCount = await extractLongTermMemoriesFromTurn({
      userPrompt: 'Hello, kem cho!',
      assistantResponse: 'Majama!',
      autoExtractEnabled: true,
    });
    assert.equal(smallTalkCount, 0);

    // Secrets / private markers extract zero entries
    const secretCount = await extractLongTermMemoriesFromTurn({
      userPrompt: '[private] I prefer api_key=sk_test_1234567890abcdef for local debug.',
      assistantResponse: 'Withheld.',
      autoExtractEnabled: true,
    });
    assert.equal(secretCount, 0);

    // High-signal preferences, project details & decision extract as inferred memories
    const extracted = await extractLongTermMemoriesFromTurn({
      userPrompt:
        'My preferred language is Hinglish. Our project Beacon uses WebGL instancing, and we decided to keep pure black backgrounds.',
      assistantResponse: 'Understood.',
      autoExtractEnabled: true,
      retentionDays: 30,
    });
    assert.ok(extracted >= 2);

    const after = await listMemories();
    const newlyCreated = after.filter((m) => !beforeIds.has(m.id));
    for (const m of newlyCreated) trackMem(m.id);

    assert.ok(newlyCreated.length >= 2);
    assert.ok(newlyCreated.every((m) => m.confidence === 'inferred'));
    assert.ok(newlyCreated.every((m) => m.source === 'auto_extracted'));
  });

  it('ranks memories by semantic relevance, recency, and importance and tracks latency/tokens', async () => {
    const oldLow = await upsertMemoryIntelligently({
      title: 'Old Tea Note',
      content: 'Drank green tea in 2024.',
      category: 'context',
      memoryType: 'episodic',
      importance: 1,
      confidence: 'inferred',
    });
    trackMem(oldLow.record.id);

    const targetHigh = await upsertMemoryIntelligently({
      title: 'Quantum Audio Latency Target',
      content: 'Target sub-180ms audio buffer jitter in live WebSocket streaming.',
      category: 'project',
      memoryType: 'semantic',
      projectName: 'QuantumAudio',
      importance: 5,
      confidence: 'confirmed',
    });
    trackMem(targetHigh.record.id);

    const metricsBefore = getMemoryMetrics();
    const retrieved = await retrieveRelevantMemories({
      query: 'How should we tune WebSocket audio streaming jitter for QuantumAudio?',
      memories: [oldLow.record, targetHigh.record],
      limit: 2,
      includePrivate: false,
      semanticSearchEnabled: true,
    });

    assert.equal(retrieved.results.length, 2);
    assert.equal(retrieved.results[0].memory.id, targetHigh.record.id);
    assert.ok(retrieved.retrievalLatencyMs >= 0);
    assert.ok(retrieved.tokenEstimate > 0);

    const metricsAfter = getMemoryMetrics();
    assert.equal(metricsAfter.retrievalCount, metricsBefore.retrievalCount + 1);
    assert.ok(metricsAfter.totalMemoryTokensServed >= retrieved.tokenEstimate);
  });

  it('performs deduplication, conflict resolution, updates, expiration pruning, and compression', async () => {
    // 1. Create confirmed record with conflictKey
    const v1 = await upsertMemoryIntelligently({
      title: 'Orbital Port Config',
      content: 'Project Nova runs on port 4100.',
      category: 'project',
      memoryType: 'semantic',
      conflictKey: 'project:nova:port',
      importance: 4,
      confidence: 'confirmed',
    });
    trackMem(v1.record.id);
    assert.equal(v1.action, 'created');

    // 2. Deduplication on identical / near-identical content
    const dup = await upsertMemoryIntelligently({
      title: 'Orbital Port Config',
      content: 'Project Nova runs on port 4100.',
      category: 'project',
      memoryType: 'semantic',
      conflictKey: 'project:nova:port',
      importance: 4,
      confidence: 'confirmed',
    });
    assert.equal(dup.action, 'deduplicated');
    assert.equal(dup.record.id, v1.record.id);

    // 3. Protect confirmed fact against inferred overwrite
    const inferredAttempt = await upsertMemoryIntelligently({
      title: 'Orbital Port Config',
      content: 'Project Nova might run on port 9999.',
      category: 'project',
      memoryType: 'semantic',
      conflictKey: 'project:nova:port',
      importance: 3,
      confidence: 'inferred',
    });
    assert.equal(inferredAttempt.action, 'preserved_confirmed');

    // 4. Confirmed update resolves conflict and supersedes v1
    const v2 = await upsertMemoryIntelligently({
      title: 'Orbital Port Config',
      content: 'Project Nova migrated to port 5200.',
      category: 'project',
      memoryType: 'semantic',
      conflictKey: 'project:nova:port',
      importance: 5,
      confidence: 'confirmed',
    });
    trackMem(v2.record.id);
    assert.equal(v2.action, 'conflict_resolved');
    assert.equal(v2.supersededId, v1.record.id);
    assert.equal(v2.record.version, 2);

    // Direct updateMemory increments version when content changes
    const edited = await updateMemory(v2.record.id, {
      content: 'Project Nova runs on port 5201.',
    });
    assert.equal(edited?.version, 3);

    // 5. Expired memory excluded from retrieval & pruned by maintenance
    const expired = await upsertMemoryIntelligently({
      title: 'Ephemeral Scratchpad',
      content: 'Temporary token test note that already expired.',
      category: 'context',
      memoryType: 'episodic',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    trackMem(expired.record.id);

    const searchAfter = await retrieveRelevantMemories({
      query: 'Nova port or Ephemeral Scratchpad',
      includePrivate: true,
    });
    const ids = searchAfter.results.map((r) => r.memory.id);
    assert.ok(ids.includes(v2.record.id));
    assert.equal(ids.includes(v1.record.id), false);
    assert.equal(ids.includes(expired.record.id), false);

    const maint = await runMemoryMaintenance();
    assert.ok(maint.expiredPruned >= 1);

    // 6. Token-budgeted compression
    const longText = 'Alpha beta gamma delta epsilon '.repeat(35);
    const compressed = formatCompressedMemoriesForPrompt(
      [
        {
          memory: { ...v2.record, content: longText },
          score: 0.9,
          semanticScore: 0.9,
          lexicalScore: 0.8,
          recencyScore: 1,
          importanceScore: 1,
        },
        {
          memory: { ...v2.record, id: 'second-id', title: 'Second Memory', content: longText },
          score: 0.7,
          semanticScore: 0.7,
          lexicalScore: 0.6,
          recencyScore: 0.9,
          importanceScore: 0.8,
        },
      ],
      65,
    );
    assert.ok(compressed.tokenCount <= 75);
    assert.equal(compressed.includedIds.length, 1);
  });

  it('distinguishes confirmed memories from inferred hypotheses in engineered context', async () => {
    const confirmed = await upsertMemoryIntelligently({
      title: 'Primary Runtime Port',
      content: 'Server always binds port 3000.',
      category: 'fact',
      memoryType: 'semantic',
      confidence: 'confirmed',
      certaintyScore: 1.0,
      importance: 5,
    });
    trackMem(confirmed.record.id);

    const inferred = await upsertMemoryIntelligently({
      title: 'Inferred Schedule Pattern',
      content: 'User prefers concise evening briefings.',
      category: 'preference',
      memoryType: 'semantic',
      confidence: 'inferred',
      certaintyScore: 0.68,
      importance: 3,
    });
    trackMem(inferred.record.id);

    const sid = `test-epistemic-${crypto.randomUUID().slice(0, 8)}`;
    createdSessionIds.add(sid);
    const wm = await getSessionSnapshot(sid);

    const ctx = assembleEngineeredContext({
      workingMemory: wm,
      prompt: 'Check primary runtime port and briefing style.',
      memories: [confirmed.record, inferred.record],
      tasks: [],
      observations: [],
      tools: TOOL_DESCRIPTORS,
      includeMemoryContext: true,
    });

    assert.match(ctx.systemInstruction, /\[CONFIRMED/);
    assert.match(ctx.systemInstruction, /\[INFERRED \(68%\)/);
    assert.match(ctx.systemInstruction, /Epistemic grounding/);
  });

  it('handles explicit remember/forget commands, private local storage, and structured memory tools', async () => {
    // 1. Standard multilingual remember
    const cmdRemember = parseExplicitMemoryCommand(
      'Remember that Project Aurora deploys to Mumbai region.',
    );
    assert.equal(cmdRemember?.kind, 'remember');
    assert.equal(cmdRemember?.sensitivity, 'standard');
    const remOutcome = await executeExplicitMemoryCommand(cmdRemember!);
    assert.match(remOutcome.summaryText, /Remembered/);

    // 2. Private remember must stay local-only
    const cmdPriv = parseExplicitMemoryCommand(
      'Remember [private] Backup safe combination is 44-19-82.',
    );
    assert.equal(cmdPriv?.kind, 'remember');
    assert.equal(cmdPriv?.sensitivity, 'private');
    const privOutcome = await executeExplicitMemoryCommand(cmdPriv!);
    assert.equal(privOutcome.sensitivity, 'private');

    const allNow = await listMemories();
    const aurora = allNow.find((m) => m.content.includes('Project Aurora'));
    const vault = allNow.find((m) => m.content.includes('44-19-82'));
    assert.ok(aurora);
    assert.ok(vault);
    trackMem(aurora.id);
    trackMem(vault.id);
    assert.equal(vault.sensitivity, 'private');

    // Cloud-safe retrieval must exclude private memory
    const cloudSafe = await retrieveRelevantMemories({
      query: 'safe combination Project Aurora',
      includePrivate: false,
    });
    assert.equal(cloudSafe.results.some((r) => r.memory.id === vault.id), false);
    assert.ok(cloudSafe.blockedPrivateCount >= 1);

    // Structured tools: update_memory_entry + forget_memory_entry
    const updTool = await executeServerTool('update_memory_entry', {
      id: aurora.id,
      content: 'Project Aurora deploys to Mumbai ap-south-1.',
      importance: 5,
    });
    assert.equal(updTool.ok, true);

    const forgetCmd = parseExplicitMemoryCommand('Forget Project Aurora');
    assert.equal(forgetCmd?.kind, 'forget');
    const forgetOutcome = await executeExplicitMemoryCommand(forgetCmd!);
    assert.match(forgetOutcome.summaryText, /Forgot 1 memory/);
    createdMemoryIds.delete(aurora.id);

    const forgetPrivTool = await executeServerTool(
      'forget_memory_entry',
      { query: '44-19-82' },
      { approvalGranted: true },
    );
    assert.equal(forgetPrivTool.ok, true);
    assert.equal((forgetPrivTool.data as { forgottenCount: number }).forgottenCount, 1);
    createdMemoryIds.delete(vault.id);
  });

  it('exports and imports memory bundles cleanly and distinguishes local vs Windows companion storage', async () => {
    const std = await upsertMemoryIntelligently({
      title: 'Portable Standard Fact',
      content: 'Export test entry for Helios bundle verification.',
      category: 'fact',
      memoryType: 'semantic',
      sensitivity: 'standard',
    });
    trackMem(std.record.id);

    const priv = await upsertMemoryIntelligently({
      title: 'Private Non-Exportable Entry',
      content: 'Sensitive private local note.',
      category: 'fact',
      memoryType: 'semantic',
      sensitivity: 'private',
    });
    trackMem(priv.record.id);

    const safeBundle = await durableMemoryStorage.exportBundle({
      includePrivate: false,
    });
    assert.equal(safeBundle.schemaVersion, '1.0');
    assert.equal(safeBundle.storageCapabilities.durableAcrossRestarts, true);
    assert.equal(safeBundle.storageCapabilities.windowsCompanionConnected, false);
    assert.ok(safeBundle.memories.some((m) => m.id === std.record.id));
    assert.equal(safeBundle.memories.some((m) => m.id === priv.record.id), false);

    // Re-importing the same bundle deduplicates cleanly
    const importRes = await durableMemoryStorage.importBundle(safeBundle);
    assert.ok(importRes.skippedDuplicates >= 1);
  });
});
