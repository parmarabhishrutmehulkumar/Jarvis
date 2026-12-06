import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { StoredMemory, StoredTask } from '../server/storage.ts';
import { createMemory, deleteMemory } from '../server/storage.ts';
import {
  clearSessionObservations,
  JsonPersistentMemoryProvider,
  recordSessionObservation,
  RuntimeEnvironmentObserver,
  ServerToolRegistry,
} from '../server/context/adapters.ts';
import {
  filterCloudSafeMemories,
  filterCloudSafeObservations,
  sanitizeForCloudProvider,
} from '../server/context/privacy.ts';
import {
  assembleEngineeredContext,
  detectLanguageProfile,
  estimateTokens,
} from '../server/context/retrieval.ts';
import {
  deleteSession,
  getSessionSnapshot,
  recordCompletedTurn,
  recordInterruptedTurn,
  resetSession,
} from '../server/context/sessionStore.ts';
import { executeServerTool, TOOL_DESCRIPTORS } from '../server/tools.ts';

const createdSessions: string[] = [];
const createdMemoryIds: string[] = [];

function makeSessionId(prefix: string): string {
  const id = `test-${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  createdSessions.push(id);
  return id;
}

afterEach(async () => {
  while (createdSessions.length > 0) {
    const id = createdSessions.pop()!;
    clearSessionObservations(id);
    await deleteSession(id);
  }
  while (createdMemoryIds.length > 0) {
    const memId = createdMemoryIds.pop()!;
    await deleteMemory(memId);
  }
});

describe('Context Engineering Suite', () => {
  it('resolves contextual references and multilingual follow-up instructions', async () => {
    const sessionId = makeSessionId('refs');

    const tasks: StoredTask[] = [
      {
        id: 'task-telemetry-1',
        title: 'Calibrate Orbital Telemetry Pipeline',
        notes: 'Check latency spikes above 400ms',
        status: 'in_progress',
        priority: 'high',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'task-misc-2',
        title: 'Order studio coffee beans',
        notes: '',
        status: 'pending',
        priority: 'low',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];

    await recordCompletedTurn({
      sessionId,
      userPrompt: 'My codename is Silver Falcon and I am working on "Calibrate Orbital Telemetry Pipeline".',
      assistantResponse: 'Acknowledged, Silver Falcon. Tracking the telemetry calibration task.',
      activeTaskIds: ['task-telemetry-1'],
      activeTaskTitles: ['Calibrate Orbital Telemetry Pipeline'],
    });

    const wmAfterTurn1 = await getSessionSnapshot(sessionId);
    assert.ok(wmAfterTurn1.activeTopic);
    assert.ok(wmAfterTurn1.currentObjective);
    assert.equal(wmAfterTurn1.lastReferencedEntity, 'Calibrate Orbital Telemetry Pipeline');

    // Hinglish follow-up using demonstrative reference ("iska", "aage batao")
    const followUpEng = assembleEngineeredContext({
      workingMemory: wmAfterTurn1,
      prompt: 'Iska status update karo aur aage batao.',
      memories: [],
      tasks,
      observations: [],
      tools: TOOL_DESCRIPTORS,
      includeMemoryContext: true,
    });

    assert.equal(followUpEng.isFollowUp, true);
    assert.equal(followUpEng.topicSwitched, false);
    assert.equal(followUpEng.languageProfile, 'hinglish');
    assert.match(followUpEng.systemInstruction, /Last Referenced Target: Calibrate Orbital Telemetry Pipeline/);
    assert.match(followUpEng.systemInstruction, /codename=Silver Falcon/);
    assert.match(followUpEng.systemInstruction, /Calibrate Orbital Telemetry Pipeline/);

    // Gujlish follow-up ("te task complete kar")
    const gujlishFollow = assembleEngineeredContext({
      workingMemory: wmAfterTurn1,
      prompt: 'te task complete kar aagal',
      memories: [],
      tasks,
      observations: [],
      tools: TOOL_DESCRIPTORS,
      includeMemoryContext: true,
    });
    assert.equal(gujlishFollow.isFollowUp, true);
    assert.equal(gujlishFollow.languageProfile, 'gujlish');
  });

  it('detects topic switching and updates active objective without losing entity history', async () => {
    const sessionId = makeSessionId('topic-switch');

    await recordCompletedTurn({
      sessionId,
      userPrompt: 'Help me optimize Three.js particle shaders for 60fps performance.',
      assistantResponse: 'Use instanced attributes and keep pixel ratio capped on integrated GPUs.',
    });

    const wmBeforeSwitch = await getSessionSnapshot(sessionId);
    const originalTopic = wmBeforeSwitch.activeTopic;
    assert.ok(originalTopic);

    const switchedCtx = assembleEngineeredContext({
      workingMemory: wmBeforeSwitch,
      prompt: 'By the way, switch to planning my Ahmedabad to Mumbai flight itinerary.',
      memories: [],
      tasks: [],
      observations: [],
      tools: TOOL_DESCRIPTORS,
      includeMemoryContext: false,
    });

    assert.equal(switchedCtx.topicSwitched, true);
    assert.notEqual(switchedCtx.detectedTopic, originalTopic);
    assert.match(switchedCtx.systemInstruction, /topic switched/i);

    const wmAfterSwitch = await recordCompletedTurn({
      sessionId,
      userPrompt: 'By the way, switch to planning my Ahmedabad to Mumbai flight itinerary.',
      assistantResponse: 'Got it, planning your Ahmedabad to Mumbai flight options now.',
    });
    assert.notEqual(wmAfterSwitch.activeTopic, originalTopic);
    assert.match(wmAfterSwitch.currentObjective ?? '', /Ahmedabad to Mumbai/i);
  });

  it('retains interrupted turn context across text and voice channels until resolved', async () => {
    const sessionId = makeSessionId('interrupt');

    const interruptedState = await recordInterruptedTurn({
      sessionId,
      userPrompt: 'Explain how token budgeting works in PROJECT X.',
      partialResponse: 'Token budgeting partitions the context window across working memory, tasks, and',
      source: 'live-voice',
    });

    assert.ok(interruptedState.interruptedTurn);
    assert.equal(interruptedState.interruptedTurn?.source, 'live-voice');
    assert.match(
      interruptedState.interruptedTurn?.partialResponse ?? '',
      /partitions the context window/,
    );

    const resumeCtx = assembleEngineeredContext({
      workingMemory: interruptedState,
      prompt: 'Continue from where you stopped.',
      memories: [],
      tasks: [],
      observations: [],
      tools: TOOL_DESCRIPTORS,
      includeMemoryContext: false,
    });

    assert.equal(resumeCtx.isFollowUp, true);
    assert.match(resumeCtx.systemInstruction, /Interrupted Previous Turn \(live-voice\)/);
    assert.match(resumeCtx.systemInstruction, /partitions the context window/);

    // Completing the resumed turn clears interruptedTurn
    const resolvedState = await recordCompletedTurn({
      sessionId,
      userPrompt: 'Continue from where you stopped.',
      assistantResponse: '...retrieved history so total prompt tokens never exceed the ceiling.',
      interrupted: false,
    });
    assert.equal(resolvedState.interruptedTurn, null);
  });

  it('compresses older turns, dynamically retrieves relevant turns, and enforces token budgets', async () => {
    const sessionId = makeSessionId('retention');

    // Turns 1-2: specific technical fact to retrieve later
    await recordCompletedTurn({
      sessionId,
      userPrompt: 'For the Apollo database migration, always run snapshot_verify_v2 before cutover.',
      assistantResponse: 'Noted: Apollo migration requires snapshot_verify_v2 prior to cutover.',
    });
    await recordCompletedTurn({
      sessionId,
      userPrompt: 'Also confirm the Apollo rollback window is strictly 15 minutes.',
      assistantResponse: 'Recorded Apollo rollback window of 15 minutes.',
    });

    // Turns 3-9: unrelated noise across languages to push Turns 1-2 out of recent window
    const fillerTurns = [
      ['आज मौसम कैसा है?', 'आज मौसम साफ और सुहावना है।'],
      ['મને ગુજરાતી કવિતા સંભળાવો.', 'સવારના કિરણોમાં નવી આશા છે.'],
      ['Aaj dinner mein kya banayein?', 'Dal tadka aur jeera rice ek accha option hai.'],
      ['Atyare coffee peeva no time thayo che.', 'Bilkul, ek cup filter coffee sari rahese.'],
      ['Tell me a fun fact about Saturn rings.', 'Saturn rings are mostly water ice particles.'],
      ['What is the speed of sound in dry air?', 'Roughly 343 meters per second at 20C.'],
      ['Suggest two stretch exercises for desk work.', 'Try neck rolls and shoulder blade squeezes.'],
    ];

    for (const [u, a] of fillerTurns) {
      await recordCompletedTurn({
        sessionId,
        userPrompt: u,
        assistantResponse: a,
      });
    }

    const wm = await getSessionSnapshot(sessionId);
    assert.ok(wm.summarizedTurnCount >= 4);
    assert.ok(wm.compressedSummary.length > 0);

    // Query referencing Turns 1-2 under a strict token budget (1050 tokens)
    const memories: StoredMemory[] = [
      {
        id: 'mem-apollo',
        title: 'Apollo Production Rule',
        content: 'Maintenance window opens Sunday 02:00 UTC.',
        category: 'context',
        memoryType: 'semantic',
        sensitivity: 'standard',
        confidence: 'confirmed',
        certaintyScore: 1,
        importance: 4,
        source: 'user',
        tags: ['apollo'],
        version: 1,
        accessCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'mem-unrelated',
        title: 'Favorite Tea',
        content: 'Assam masala chai without sugar.',
        category: 'preference',
        memoryType: 'semantic',
        sensitivity: 'standard',
        confidence: 'confirmed',
        certaintyScore: 1,
        importance: 2,
        source: 'user',
        tags: [],
        version: 1,
        accessCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];

    const engineered = assembleEngineeredContext({
      workingMemory: wm,
      prompt: 'Go back to the Apollo migration: what command runs before cutover and how long is the rollback?',
      memories,
      tasks: [],
      observations: [],
      tools: TOOL_DESCRIPTORS,
      includeMemoryContext: true,
      maxContextTokens: 1050,
    });

    assert.ok(engineered.budget.usedTokens <= 1050);
    assert.equal(engineered.budget.compressedSummaryUsed, true);
    assert.ok(engineered.budget.omittedTurnsCount > 0);
    assert.ok(engineered.budget.retrievedOlderTurnsIncluded >= 1);

    const combinedHistory = engineered.history.map((h) => h.content).join('\n');
    assert.match(combinedHistory, /snapshot_verify_v2|rollback window/i);
    assert.doesNotMatch(combinedHistory, /Saturn rings/);
  });

  it('prevents unauthorized disclosure of secrets, PII, and private memories to cloud providers', async () => {
    const fakeGeminiLikeKey = 'AIzaSyFakeSecretValue1234567890ABCDEF';
    const fakeGroqLikeKey = 'gsk_1234567890abcdefghijklmnop';
    const rawPrompt = [
      `My email is jane.doe@example.com, phone +1 415-555-0199, SSN 123-45-6789.`,
      `Do not leak api_key=${fakeGeminiLikeKey} or ${fakeGroqLikeKey}.`,
      `DB: postgres://admin:supersecret@db.internal:5432/prod`,
    ].join(' ');

    const scrubbed = sanitizeForCloudProvider(rawPrompt);
    assert.ok(scrubbed.redactionsCount >= 5);
    assert.doesNotMatch(scrubbed.sanitizedText, /jane\.doe@example\.com/);
    assert.doesNotMatch(scrubbed.sanitizedText, /415-555-0199/);
    assert.doesNotMatch(scrubbed.sanitizedText, /123-45-6789/);
    assert.doesNotMatch(scrubbed.sanitizedText, /AIzaSyFakeSecretValue/);
    assert.doesNotMatch(scrubbed.sanitizedText, /gsk_1234567890/);
    assert.doesNotMatch(scrubbed.sanitizedText, /supersecret/);

    // Explicit private memory + private observation must be withheld completely
    const privateMem = await createMemory({
      title: 'Bank PIN',
      content: 'Vault code is 994422',
      category: 'fact',
      sensitivity: 'private',
    });
    createdMemoryIds.push(privateMem.id);

    const standardMem = await createMemory({
      title: 'Editor Preference',
      content: 'Prefer concise monospace readouts.',
      category: 'preference',
      sensitivity: 'standard',
    });
    createdMemoryIds.push(standardMem.id);

    const memFilter = filterCloudSafeMemories([privateMem, standardMem]);
    assert.equal(memFilter.blockedCount, 1);
    assert.equal(memFilter.safeMemories.length, 1);
    assert.equal(memFilter.safeMemories[0].title, 'Editor Preference');

    const obsFilter = filterCloudSafeObservations([
      {
        id: 'obs-1',
        source: 'workspace',
        label: 'Local Secret',
        summary: '[private] Passport number X998811',
        sensitivity: 'private',
        observedAt: new Date().toISOString(),
      },
      {
        id: 'obs-2',
        source: 'runtime',
        label: 'Channel',
        summary: 'Active modality: text',
        sensitivity: 'standard',
        observedAt: new Date().toISOString(),
      },
    ]);
    assert.equal(obsFilter.blockedCount, 1);
    assert.equal(obsFilter.safeObservations.length, 1);

    // Server tool list_memory_entries must also withhold private entries
    const toolRes = await executeServerTool('list_memory_entries', {});
    assert.equal(toolRes.ok, true);
    const items = toolRes.data.items as Array<{ id: string }>;
    assert.equal(items.some((i) => i.id === privateMem.id), false);
    assert.ok((toolRes.data.withheldPrivateCount as number) >= 1);
  });

  it('supports multilingual detection, extensible interfaces, and full session reset', async () => {
    assert.equal(detectLanguageProfile('Hello, check active tasks.'), 'english');
    assert.equal(detectLanguageProfile('आज के कार्य दिखाएं।'), 'hindi');
    assert.equal(detectLanguageProfile('આજના કાર્યો બતાવો.'), 'gujarati');
    assert.equal(detectLanguageProfile('Namaste, aage kya karna hai?'), 'hinglish');
    assert.equal(detectLanguageProfile('Kem cho? Atyare shu karvanu chhe?'), 'gujlish');
    assert.ok(estimateTokens('નમસ્તે') >= estimateTokens('hi'));

    const sessionId = makeSessionId('reset');
    recordSessionObservation(sessionId, {
      source: 'workspace',
      label: 'Active Tab',
      summary: 'Inspecting telemetry dashboard',
    });

    const memoryProvider = new JsonPersistentMemoryProvider();
    const observer = new RuntimeEnvironmentObserver(sessionId);
    const toolRegistry = new ServerToolRegistry();

    const [obsList, toolDescriptors] = await Promise.all([
      observer.capture({ channel: 'text' }),
      Promise.resolve(toolRegistry.listDescriptors()),
    ]);
    assert.ok(Array.isArray(await memoryProvider.listAll()));
    assert.ok(obsList.some((o) => o.label === 'Active Tab'));
    assert.ok(toolDescriptors.some((t) => t.name === 'get_current_datetime'));

    await recordCompletedTurn({
      sessionId,
      userPrompt: 'Start working on Project Obsidian.',
      assistantResponse: 'Working on Project Obsidian.',
      executionRecords: [
        {
          toolName: 'get_current_datetime',
          ok: true,
          summary: 'Retrieved current date and time',
        },
      ],
    });

    const populated = await getSessionSnapshot(sessionId);
    assert.equal(populated.turnCount, 1);
    assert.equal(populated.recentExecutions.length, 1);

    clearSessionObservations(sessionId);
    const reset = await resetSession(sessionId);
    assert.equal(reset.turnCount, 0);
    assert.equal(reset.turns.length, 0);
    assert.equal(reset.currentObjective, null);
    assert.equal(reset.activeTopic, null);
    assert.equal(reset.compressedSummary, '');
    assert.equal(reset.interruptedTurn, null);
    assert.equal(reset.entities.length, 0);
    assert.equal(reset.recentExecutions.length, 0);

    const obsAfterReset = await observer.capture({ channel: 'text' });
    assert.equal(obsAfterReset.some((o) => o.label === 'Active Tab'), false);
  });
});
