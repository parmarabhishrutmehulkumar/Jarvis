import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  deleteAgentRun,
  deleteCapabilityGap,
  deleteDynamicSkill,
  deleteExecutionCheckpoint,
  deleteIdempotencyRecordsForRun,
  deleteMemory,
  deleteNote,
  deleteRecoveryDiagnosis,
  deleteTask,
  getExecutionCheckpoint,
  listMemories,
  listRecoveryDiagnoses,
  markIdempotencyRolledBack,
  upsertAgentRun,
} from '../server/storage.ts';
import {
  CapabilityRegistry,
  computeActionIdempotencyKey,
  createDefaultCapabilityRegistry,
  defaultCapabilityRegistry,
} from '../server/agent/registry.ts';
import {
  resumeAgentRunFromCheckpoint,
  rollbackAgentRun,
} from '../server/agent/orchestrator.ts';
import { deleteSession } from '../server/context/sessionStore.ts';
import {
  diagnoseFailure,
  selectAlternativeCapability,
} from '../server/recovery/classifier.ts';
import {
  computeExponentialBackoffMs,
  defaultServiceHealthMonitor,
  ServiceHealthMonitor,
} from '../server/recovery/health.ts';
import { repairDynamicWorkflowSkill } from '../server/recovery/skillRepair.ts';
import {
  approveDynamicSkill,
  composeOrGenerateAndStageSkill,
  removeDynamicSkillRecord,
  revokeDynamicSkill,
  syncApprovedSkillsToRegistry,
} from '../server/skills/manager.ts';
import {
  executeCodeSkillInVerifiedSandbox,
  probeSandboxAvailability,
  resetSandboxAttestationCacheForTests,
  runIsolatedSkillTests,
  signSandboxAttestationPayload,
  validateLoopbackSandboxEndpoint,
  verifyOsSandboxRuntime,
} from '../server/skills/sandbox.ts';
import { validateDynamicSkill } from '../server/skills/validator.ts';
import type { AgentExecutionRun } from '../server/agent/types.ts';
import type { DynamicSkillRecord, WorkflowStepSpec } from '../server/skills/types.ts';

const createdRunIds = new Set<string>();
const createdSkillIds = new Set<string>();
const createdGapIds = new Set<string>();
const createdNoteIds = new Set<string>();
const createdTaskIds = new Set<string>();
const createdMemIds = new Set<string>();
const createdSessionIds = new Set<string>();
const createdDiagIds = new Set<string>();

const ORIGINAL_SANDBOX_FLAG = process.env.PROJECT_X_VERIFIED_OS_SANDBOX;
const ORIGINAL_SANDBOX_ENDPOINT = process.env.PROJECT_X_SANDBOX_ENDPOINT;
const ORIGINAL_SANDBOX_SECRET = process.env.PROJECT_X_SANDBOX_ATTESTATION_SECRET;

afterEach(async () => {
  // Restore sandbox env vars & attestation cache
  if (ORIGINAL_SANDBOX_FLAG === undefined) delete process.env.PROJECT_X_VERIFIED_OS_SANDBOX;
  else process.env.PROJECT_X_VERIFIED_OS_SANDBOX = ORIGINAL_SANDBOX_FLAG;
  if (ORIGINAL_SANDBOX_ENDPOINT === undefined) delete process.env.PROJECT_X_SANDBOX_ENDPOINT;
  else process.env.PROJECT_X_SANDBOX_ENDPOINT = ORIGINAL_SANDBOX_ENDPOINT;
  if (ORIGINAL_SANDBOX_SECRET === undefined) delete process.env.PROJECT_X_SANDBOX_ATTESTATION_SECRET;
  else process.env.PROJECT_X_SANDBOX_ATTESTATION_SECRET = ORIGINAL_SANDBOX_SECRET;
  resetSandboxAttestationCacheForTests();

  defaultServiceHealthMonitor.resetAllForTests();

  for (const id of createdSkillIds) {
    await removeDynamicSkillRecord(id, defaultCapabilityRegistry).catch(() => undefined);
    await deleteDynamicSkill(id).catch(() => undefined);
  }
  createdSkillIds.clear();
  await syncApprovedSkillsToRegistry(defaultCapabilityRegistry);

  for (const id of createdRunIds) {
    await deleteExecutionCheckpoint(id).catch(() => undefined);
    await deleteIdempotencyRecordsForRun(id).catch(() => undefined);
    await deleteAgentRun(id).catch(() => undefined);
  }
  createdRunIds.clear();

  for (const id of createdGapIds) await deleteCapabilityGap(id).catch(() => undefined);
  createdGapIds.clear();
  for (const id of createdNoteIds) await deleteNote(id).catch(() => undefined);
  createdNoteIds.clear();
  for (const id of createdTaskIds) await deleteTask(id).catch(() => undefined);
  createdTaskIds.clear();
  for (const id of createdMemIds) await deleteMemory(id).catch(() => undefined);
  createdMemIds.clear();
  for (const id of createdSessionIds) await deleteSession(id).catch(() => undefined);
  createdSessionIds.clear();
  for (const id of createdDiagIds) await deleteRecoveryDiagnosis(id).catch(() => undefined);
  createdDiagIds.clear();

  // Clean up any procedural recovery memories / persisted diagnoses spawned by Phase 9 runs
  const mems = await listMemories();
  for (const m of mems) {
    if (
      m.tags.includes('self_healing') &&
      m.title.startsWith('Recovery Strategy:')
    ) {
      await deleteMemory(m.id).catch(() => undefined);
    }
  }
  const diags = await listRecoveryDiagnoses();
  for (const d of diags) {
    if (d.capabilityOrService.startsWith('phase9_') || d.capabilityOrService.startsWith('test_')) {
      await deleteRecoveryDiagnosis(d.id).catch(() => undefined);
    }
  }
});

describe('Phase 9: Self-Healing Intelligence, Recovery & Hardened Sandbox Security', () => {
  it('1. classifies failures accurately with evidence-based root-cause diagnosis', () => {
    const rateLimitDiag = diagnoseFailure({
      statusCode: 429,
      errorCode: 'RATE_LIMITED',
      message: 'Quota exceeded 429',
      component: 'gateway',
      capabilityOrService: 'gemini',
      latencyMs: 320,
    });
    assert.equal(rateLimitDiag.category, 'rate_limit');
    assert.equal(rateLimitDiag.retryable, true);
    assert.equal(rateLimitDiag.recoverableByFallback, true);
    assert.ok(rateLimitDiag.evidence.some((e) => e.includes('statusCode=429')));

    const timeoutDiag = diagnoseFailure({
      errorCode: 'TIMEOUT',
      message: 'Request timed out after 15000ms',
      component: 'capability_registry',
      capabilityOrService: 'web_research',
    });
    assert.equal(timeoutDiag.category, 'timeout');
    assert.equal(timeoutDiag.retryable, true);
    assert.equal(timeoutDiag.recoverableByReplan, true);

    const companionDiag = diagnoseFailure({
      errorCode: 'WINDOWS_COMPANION_DISCONNECTED',
      message: 'Local Windows Companion is disconnected.',
      component: 'windows_companion',
      capabilityOrService: 'win_create_folder',
      companionConnected: false,
    });
    assert.equal(companionDiag.category, 'companion_disconnected');
    assert.equal(companionDiag.retryable, false);
    assert.equal(companionDiag.recoverableByReplan, false);

    const sandboxDiag = diagnoseFailure({
      errorCode: 'SANDBOX_ISOLATION_UNAVAILABLE',
      message: 'Independent runtime OS-level sandbox attestation unavailable.',
      component: 'sandbox',
      capabilityOrService: 'skill_custom_code',
      osSandboxAvailable: false,
    });
    assert.equal(sandboxDiag.category, 'sandbox_unavailable');
    assert.equal(sandboxDiag.retryable, false);

    const authDiag = diagnoseFailure({
      errorCode: 'SENSITIVE_FIELD_BLOCKED',
      message: 'Blocked password field',
      component: 'windows_companion',
      capabilityOrService: 'win_ui_type',
    });
    assert.equal(authDiag.category, 'auth_or_permission');
    assert.equal(authDiag.retryable, false);
    assert.equal(authDiag.recoverableByFallback, false);
    assert.equal(authDiag.recoverableByReplan, false);

    const skillDiag = diagnoseFailure({
      errorCode: 'WORKFLOW_STEP_FAILED',
      message: 'Step failed during workflow execution',
      component: 'dynamic_skill',
      capabilityOrService: 'wf_demo_report',
    });
    assert.equal(skillDiag.category, 'skill_defect');
    assert.equal(skillDiag.recoverableByReplan, true);
  });

  it('2. computes exponential backoff with Retry-After and manages CLOSED -> OPEN -> HALF_OPEN -> CLOSED circuit breaker lifecycle', () => {
    const b0 = computeExponentialBackoffMs(0, { baseMs: 200, maxMs: 2000, jitterFraction: 0 });
    const b1 = computeExponentialBackoffMs(1, { baseMs: 200, maxMs: 2000, jitterFraction: 0 });
    const bRetryAfter = computeExponentialBackoffMs(0, {
      baseMs: 200,
      maxMs: 5000,
      retryAfterMs: 3200,
    });
    assert.equal(b0, 200);
    assert.equal(b1, 400);
    assert.equal(bRetryAfter, 3200);

    const monitor = new ServiceHealthMonitor({
      failureThreshold: 2,
      cooldownMs: 5000,
      halfOpenMaxProbes: 1,
    });

    const netDiag = diagnoseFailure({
      errorCode: 'UPSTREAM_TRANSIENT',
      message: 'Socket hang up',
      component: 'gateway',
      capabilityOrService: 'groq',
    });
    const permDiag = diagnoseFailure({
      errorCode: 'APPROVAL_REQUIRED',
      message: 'User approval required',
      component: 'capability_registry',
      capabilityOrService: 'delete_task',
    });

    // Policy/permission blocks MUST NOT trip circuit breakers
    monitor.recordFailure('groq', permDiag, 1000);
    monitor.recordFailure('groq', permDiag, 1100);
    assert.equal(monitor.canExecute('groq', 1200).state, 'CLOSED');
    assert.equal(monitor.canExecute('groq', 1200).allowed, true);

    // Infrastructure transient errors trip circuit after threshold (2)
    monitor.recordFailure('groq', netDiag, 2000);
    assert.equal(monitor.getServiceHealth('groq', 2000).state, 'CLOSED');
    monitor.recordFailure('groq', netDiag, 2100);
    assert.equal(monitor.getServiceHealth('groq', 2100).state, 'OPEN');

    const blockedCheck = monitor.canExecute('groq', 3000);
    assert.equal(blockedCheck.allowed, false);
    assert.equal(blockedCheck.state, 'OPEN');

    // After cooldown expires -> transitions to HALF_OPEN for bounded probe
    const halfOpenCheck = monitor.canExecute('groq', 8000);
    assert.equal(halfOpenCheck.allowed, true);
    assert.equal(halfOpenCheck.state, 'HALF_OPEN');
    // Concurrent extra half-open probes are bounded
    assert.equal(monitor.canExecute('groq', 8001).allowed, false);

    // Probe success closes the circuit cleanly
    monitor.recordSuccess('groq', 8100);
    assert.equal(monitor.getServiceHealth('groq', 8100).state, 'CLOSED');
    assert.equal(monitor.canExecute('groq', 8101).allowed, true);
  });

  it('3. enforces idempotency for mutating capabilities and allows re-execution only after rollback', async () => {
    const registry = new CapabilityRegistry();
    let executions = 0;

    registry.register({
      name: 'phase9_mutating_action',
      description: 'Test mutating action with idempotency tracking',
      category: 'notes',
      inputSchema: {
        type: 'object',
        properties: { label: { type: 'string', description: 'Label', minLength: 1 } },
        required: ['label'],
      },
      outputDescription: 'Execution sequence counter',
      requiredPermissions: ['write_workspace'],
      riskLevel: 'low',
      availability: 'available',
      timeoutMs: 3000,
      mutating: true,
      cloudExposureSafe: true,
      handler: async (args) => {
        executions += 1;
        return {
          ok: true,
          data: { execNumber: executions, label: args.label },
          summary: `Executed #${executions} (${String(args.label)})`,
          mutatedStore: 'notes',
        };
      },
    });

    const runId = `run_idem_${crypto.randomUUID().slice(0, 8)}`;
    createdRunIds.add(runId);
    const idempotencyKey = computeActionIdempotencyKey(
      runId,
      'step_0',
      'phase9_mutating_action',
      { label: 'alpha' },
    );

    const first = await registry.executeWithGovernance(
      'phase9_mutating_action',
      { label: 'alpha' },
      {
        sessionId: 'sess-idem',
        runId,
        stepId: 'step_0',
        idempotencyKey,
        initiator: 'agent_orchestrator',
      },
    );
    assert.equal(first.outcome.ok, true);
    assert.equal(first.idempotencyHit, undefined);
    assert.equal(executions, 1);

    // Replaying exact same step/args must hit idempotency ledger and avoid duplicate side effect
    const duplicate = await registry.executeWithGovernance(
      'phase9_mutating_action',
      { label: 'alpha' },
      {
        sessionId: 'sess-idem',
        runId,
        stepId: 'step_0',
        idempotencyKey,
        initiator: 'agent_orchestrator',
      },
    );
    assert.equal(duplicate.outcome.ok, true);
    assert.equal(duplicate.idempotencyHit, true);
    assert.equal(duplicate.outcome.data.execNumber, 1);
    assert.equal(executions, 1);

    // After rollback, re-execution is permitted intentionally
    const marked = await markIdempotencyRolledBack(runId);
    assert.equal(marked, 1);
    const afterRollback = await registry.executeWithGovernance(
      'phase9_mutating_action',
      { label: 'alpha' },
      {
        sessionId: 'sess-idem',
        runId,
        stepId: 'step_0',
        idempotencyKey,
        initiator: 'agent_orchestrator',
      },
    );
    assert.equal(afterRollback.outcome.ok, true);
    assert.equal(afterRollback.idempotencyHit, undefined);
    assert.equal(executions, 2);
  });

  it('4. persists checkpoints on PARTIALLY_COMPLETED runs and safely resumes remaining steps without duplicating verified side effects', async () => {
    const registry = new CapabilityRegistry();
    let stepOneCalls = 0;
    let stepTwoCalls = 0;
    let failStepTwo = true;

    registry.register({
      name: 'phase9_step_one',
      description: 'First deterministic step',
      category: 'notes',
      inputSchema: { type: 'object', properties: {}, required: [] },
      outputDescription: 'Step 1 receipt',
      requiredPermissions: ['write_workspace'],
      riskLevel: 'low',
      availability: 'available',
      timeoutMs: 3000,
      mutating: true,
      cloudExposureSafe: true,
      handler: async () => {
        stepOneCalls += 1;
        return {
          ok: true,
          data: { receipt: `s1-${stepOneCalls}` },
          summary: 'Step one succeeded',
          mutatedStore: 'notes',
        };
      },
      rollback: async () => ({ ok: true, summary: 'Rolled back step 1' }),
    });

    registry.register({
      name: 'phase9_step_two',
      description: 'Second deterministic step (flaky initially)',
      category: 'notes',
      inputSchema: { type: 'object', properties: {}, required: [] },
      outputDescription: 'Step 2 receipt',
      requiredPermissions: ['write_workspace'],
      riskLevel: 'low',
      availability: 'available',
      timeoutMs: 3000,
      mutating: true,
      cloudExposureSafe: true,
      handler: async () => {
        stepTwoCalls += 1;
        if (failStepTwo) {
          return {
            ok: false,
            errorCode: 'DEPENDENCY_MISSING',
            data: { error: 'Missing upstream dependency package' },
            summary: 'Missing dependency module_not_found',
          };
        }
        return {
          ok: true,
          data: { receipt: `s2-${stepTwoCalls}` },
          summary: 'Step two recovered cleanly',
        };
      },
    });

    const sessionId = `phase9-resume-${crypto.randomUUID().slice(0, 8)}`;
    createdSessionIds.add(sessionId);
    const runId = crypto.randomUUID();
    createdRunIds.add(runId);

    const initialRun: AgentExecutionRun = {
      id: runId,
      sessionId,
      objective: 'Verify checkpoint partial completion and resumption',
      state: 'PENDING',
      language: 'english',
      primaryProvider: 'gemini',
      model: 'gemini-4-hydrogen',
      plan: [
        {
          stepId: 'step_0',
          index: 0,
          title: 'Run step one',
          description: 'Mutate once',
          toolName: 'phase9_step_one',
          args: {},
          dependsOn: [],
          status: 'pending',
          attempts: 0,
        },
        {
          stepId: 'step_1',
          index: 1,
          title: 'Run step two',
          description: 'Dependent step',
          toolName: 'phase9_step_two',
          args: {},
          dependsOn: ['step_0'],
          status: 'pending',
          attempts: 0,
        },
      ],
      currentStepIndex: 0,
      observations: [],
      replansUsed: 0,
      maxReplans: 0,
      pendingApproval: null,
      artifacts: [],
      verificationSummary: null,
      finalSummary: null,
      error: null,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      latencyMs: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    };
    await upsertAgentRun(initialRun);

    // Run 1: step 0 succeeds, step 1 fails -> stops honestly as PARTIALLY_COMPLETED with checkpoint
    const firstAttempt = await resumeAgentRunFromCheckpoint(runId, registry);
    assert.equal(firstAttempt.resumed, false);
    assert.equal(firstAttempt.run?.state, 'PARTIALLY_COMPLETED');
    assert.equal(firstAttempt.run?.partialCompletion?.completedStepCount, 1);
    assert.equal(firstAttempt.run?.partialCompletion?.failedStepCount, 1);
    assert.equal(firstAttempt.run?.partialCompletion?.totalStepCount, 2);
    assert.equal(stepOneCalls, 1);
    assert.equal(stepTwoCalls, 1);

    const chk = await getExecutionCheckpoint(runId);
    assert.ok(chk);
    assert.equal(chk?.resumable, true);
    assert.deepEqual(chk?.completedStepIds, ['step_0']);

    // Resolve the underlying error and resume from checkpoint
    failStepTwo = false;
    const resumed = await resumeAgentRunFromCheckpoint(runId, registry);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.run?.state, 'COMPLETED');
    assert.equal(stepOneCalls, 1); // Step 0 was NOT re-executed!
    assert.equal(stepTwoCalls, 2);
    assert.ok(
      resumed.run?.recoveryActions?.some((a) => a.strategy === 'checkpoint_resume'),
    );

    // Procedural recovery strategy should be persisted automatically
    const mems = await listMemories();
    const recoveryProc = mems.find(
      (m) => m.memoryType === 'procedural' && m.tags.includes('self_healing'),
    );
    assert.ok(recoveryProc);
    if (recoveryProc) createdMemIds.add(recoveryProc.id);

    // Verify rollback also marks idempotency keys rolled back
    const rb = await rollbackAgentRun(runId, registry);
    assert.equal(rb.rolledBackSteps, 1);
  });

  it('5. refuses checkpoint resume while AWAITING_APPROVAL and safely selects alternative tools without bypassing policies', async () => {
    const runId = crypto.randomUUID();
    createdRunIds.add(runId);
    const awaitingRun: AgentExecutionRun = {
      id: runId,
      sessionId: 'sess-gate',
      objective: 'Delete sensitive note',
      state: 'AWAITING_APPROVAL',
      language: 'english',
      primaryProvider: 'gemini',
      model: 'gemini-4-hydrogen',
      plan: [
        {
          stepId: 'step_0',
          index: 0,
          title: 'Delete note',
          description: 'Needs approval',
          toolName: 'delete_note',
          args: { id: 'note-1' },
          dependsOn: [],
          status: 'awaiting_approval',
          attempts: 0,
        },
      ],
      currentStepIndex: 0,
      observations: [],
      replansUsed: 0,
      maxReplans: 2,
      pendingApproval: {
        stepId: 'step_0',
        toolName: 'delete_note',
        args: { id: 'note-1' },
        riskLevel: 'high',
        requiredPermissions: ['write_workspace'],
        reason: 'Destructive action',
        requestedAt: new Date().toISOString(),
      },
      artifacts: [],
      verificationSummary: null,
      finalSummary: null,
      error: null,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      latencyMs: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    };
    await upsertAgentRun(awaitingRun);

    const blockedResume = await resumeAgentRunFromCheckpoint(runId);
    assert.equal(blockedResume.resumed, false);
    assert.match(blockedResume.error ?? '', /AWAITING_APPROVAL/i);

    // Alternative capability fallback check
    const reg = createDefaultCapabilityRegistry();
    reg.register({
      name: 'win_browser_search',
      description: 'Playwright browser search',
      category: 'windows_companion',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Query' } },
        required: ['query'],
      },
      outputDescription: 'Browser search results',
      requiredPermissions: ['win_browser'],
      riskLevel: 'low',
      availability: 'available',
      timeoutMs: 5000,
      mutating: false,
      cloudExposureSafe: true,
      handler: async () => ({ ok: true, data: {}, summary: 'ok' }),
    });

    const netDiag = diagnoseFailure({
      errorCode: 'TIMEOUT',
      message: 'Web search timed out',
      component: 'capability_registry',
      capabilityOrService: 'web_research',
    });
    const alt = selectAlternativeCapability({
      failedToolName: 'web_research',
      failedArgs: { query: 'latest TypeScript release' },
      objective: 'Find latest TypeScript release',
      diagnosis: netDiag,
      registry: reg,
      attemptedTools: new Set(),
    });
    assert.equal(alt?.toolName, 'win_browser_search');

    // Never propose an alternative to work around auth/permission blocks
    const permDiag = diagnoseFailure({
      errorCode: 'APPROVAL_REQUIRED',
      message: 'Blocked by approval gate',
      component: 'capability_registry',
      capabilityOrService: 'web_research',
    });
    const blockedAlt = selectAlternativeCapability({
      failedToolName: 'web_research',
      failedArgs: { query: 'x' },
      objective: 'x',
      diagnosis: permDiag,
      registry: reg,
      attemptedTools: new Set(),
    });
    assert.equal(blockedAlt, null);
  });

  it('6. performs controlled skill repair with patch version bump, cleared SHA-256 approval, renewed AWAITING_APPROVAL gating, and blocks REVOKED skills', async () => {
    const steps: WorkflowStepSpec[] = [
      {
        stepId: 'step_0',
        title: 'Save brief',
        description: 'Persist note with initially mismatched template key & brittle assertion',
        capabilityName: 'create_note',
        argsTemplate: {
          title: 'Brief: {{input.nonexistentVar}}',
          content: 'Summary for {{input.topic}}',
        },
        dependsOn: [],
        onError: 'fail',
        verifyContains: 'BRITTLE_NON_EXISTENT_STRING',
      },
    ];

    const staged = await composeOrGenerateAndStageSkill({
      objective: 'Create repaired brief workflow',
      name: `Repair Flow ${crypto.randomUUID().slice(0, 6)}`,
      steps,
      preferWorkflow: true,
      registry: defaultCapabilityRegistry,
    });
    createdSkillIds.add(staged.id);
    // Initial dry-run detects brittle verifyContains assertion and refuses activation (FAILED)
    assert.equal(staged.status, 'FAILED');
    assert.equal(defaultCapabilityRegistry.get(staged.skillId), undefined);

    // Repair FAILED skill -> clears brittle verifyContains, fixes template, passes dry-run, stages AWAITING_APPROVAL
    const { repairedSkill, changesApplied } = await repairDynamicWorkflowSkill({
      idOrSkillId: staged.id,
      failureReason: 'VERIFICATION_FAILED due to brittle assertion & template variable',
      registry: defaultCapabilityRegistry,
    });

    assert.ok(changesApplied.length >= 1);
    assert.equal(repairedSkill.version, '1.0.1');
    assert.equal(repairedSkill.approvedVersionHash, null);
    assert.equal(repairedSkill.status, 'AWAITING_APPROVAL');
    // Must remain unregistered until user explicitly approves repaired version!
    assert.equal(defaultCapabilityRegistry.get(repairedSkill.skillId), undefined);

    const repairedImpl = repairedSkill.implementation;
    assert.equal(repairedImpl.type, 'declarative_workflow');
    if (repairedImpl.type === 'declarative_workflow') {
      assert.equal(repairedImpl.steps[0].verifyContains, undefined);
      assert.ok(String(repairedImpl.steps[0].argsTemplate.title).includes('{{input.topic}}'));
    }

    // Explicit approval activates repaired v1.0.1 and binds SHA-256 hash
    const { skill: approved } = await approveDynamicSkill(repairedSkill.id, {
      approvedBy: 'test_admin',
      activateImmediately: true,
      registry: defaultCapabilityRegistry,
    });
    if (approved.proceduralMemoryId) createdMemIds.add(approved.proceduralMemoryId);
    assert.equal(approved.status, 'ACTIVE');
    assert.ok(approved.approvedVersionHash);
    assert.ok(defaultCapabilityRegistry.get(approved.skillId));

    // Re-repairing an ACTIVE skill bumps to 1.0.2, clears approvedVersionHash, and revokes active registration pending re-approval
    const secondRepair = await repairDynamicWorkflowSkill({
      idOrSkillId: approved.id,
      failureReason: 'Manual health re-validation check',
      registry: defaultCapabilityRegistry,
    });
    assert.equal(secondRepair.repairedSkill.version, '1.0.2');
    assert.equal(secondRepair.repairedSkill.approvedVersionHash, null);
    assert.equal(secondRepair.repairedSkill.status, 'AWAITING_APPROVAL');
    assert.equal(defaultCapabilityRegistry.get(approved.skillId), undefined);

    // Revoked skills MUST NOT be auto-repaired
    const revoked = await revokeDynamicSkill(
      secondRepair.repairedSkill.id,
      'Security block',
      defaultCapabilityRegistry,
    );
    assert.equal(revoked.status, 'REVOKED');
    await assert.rejects(
      () =>
        repairDynamicWorkflowSkill({
          idOrSkillId: revoked.id,
          registry: defaultCapabilityRegistry,
        }),
      /REVOKED/i,
    );
  });

  it('7. fails closed on PROJECT_X_VERIFIED_OS_SANDBOX=true alone and enforces SSRF + HMAC-SHA256 attestation for external sandboxes', async () => {
    // A. Setting PROJECT_X_VERIFIED_OS_SANDBOX=true alone MUST NOT authorize executable code
    process.env.PROJECT_X_VERIFIED_OS_SANDBOX = 'true';
    process.env.PROJECT_X_SANDBOX_ENDPOINT = 'http://127.0.0.1:59999';
    process.env.PROJECT_X_SANDBOX_ATTESTATION_SECRET = '';
    resetSandboxAttestationCacheForTests();

    const failClosedProbe = probeSandboxAvailability();
    assert.equal(failClosedProbe.osSandboxAvailable, false);
    assert.equal(failClosedProbe.verificationMethod, 'none');
    assert.match(failClosedProbe.reason, /ignored/i);

    const execSkill: DynamicSkillRecord = {
      id: `exec-test-${crypto.randomUUID().slice(0, 6)}`,
      skillId: 'skill_sandbox_audit_check',
      status: 'APPROVED',
      version: '1.0.0',
      contentHash: 'abc123',
      approvedVersionHash: 'abc123',
      approvedAt: new Date().toISOString(),
      approvedBy: 'test_admin',
      rejectedReason: null,
      revokedReason: null,
      executionEnvironment: 'external_os_sandbox',
      manifest: {
        skillId: 'skill_sandbox_audit_check',
        name: 'Sandbox Audit Check',
        description: 'Pure uppercase',
        version: '1.0.0',
        implementationType: 'executable_code',
        category: 'analysis',
        triggerHints: ['audit'],
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', description: 'Text' } },
          required: ['text'],
        },
        outputDescription: 'Uppercase',
        outputSchema: {
          type: 'object',
          properties: { result: { type: 'string', description: 'Result' } },
          required: ['result'],
        },
        requiredPermissions: ['read_workspace'],
        dependencies: ['builtin'],
        documentation: 'Test doc',
        verificationCriteria: 'ok=true',
        rollbackStrategy: 'read-only',
        riskLevel: 'moderate',
        mutating: false,
      },
      implementation: {
        type: 'executable_code',
        language: 'javascript',
        entrypoint: 'run',
        sourceCode: 'export function run(args) { return { result: String(args.text).toUpperCase() }; }',
      },
      tests: [
        {
          id: 't1',
          description: 'Uppercase check',
          input: { text: 'hello' },
          expectedOk: true,
        },
      ],
      validationReport: null,
      testEvidence: null,
      versions: [],
      usageCount: 0,
      usageHistory: [],
      failureHistory: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const validation = validateDynamicSkill({
      manifest: execSkill.manifest,
      implementation: execSkill.implementation,
      registry: defaultCapabilityRegistry,
    });
    assert.equal(validation.valid, true);

    // Without live HMAC attestation, tests & execution fail closed cleanly
    const testNoSandbox = await runIsolatedSkillTests({
      skill: execSkill,
      validation,
      registry: defaultCapabilityRegistry,
    });
    assert.equal(testNoSandbox.sandboxAvailable, false);
    assert.equal(testNoSandbox.sandboxStatus, 'unavailable_awaiting_local_verification');

    const blockedExec = await executeCodeSkillInVerifiedSandbox({
      skill: execSkill,
      inputArgs: { text: 'hello' },
    });
    assert.equal(blockedExec.ok, false);
    assert.equal(blockedExec.errorCode, 'SANDBOX_ISOLATION_UNAVAILABLE');

    // B. SSRF policy rejects non-loopback endpoints
    const ssrfCheck = validateLoopbackSandboxEndpoint('http://169.254.169.254/latest');
    assert.equal(ssrfCheck.valid, false);
    assert.match(ssrfCheck.reason ?? '', /SSRF/i);

    // C. Live ephemeral loopback HTTP server: first return invalid isolationMechanism ('node_vm') -> rejected
    const sharedSecret = 'phase9-sandbox-attestation-secret-123456';
    let spoofWeakIsolation = true;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        res.setHeader('Content-Type', 'application/json');

        if (req.url === '/v1/sandbox/attest' && req.method === 'POST') {
          const isolationMechanism = spoofWeakIsolation
            ? 'node_vm'
            : 'linux_seccomp_nsjail';
          const nonce = String(parsed.nonce || '');
          const signature = signSandboxAttestationPayload({
            secret: sharedSecret,
            nonce,
            isolationMechanism,
            noNetworkAccess: true,
            noHostFilesystemWrite: true,
            noEnvInheritance: true,
            runnerVersion: '1.0.0',
          });
          res.end(
            JSON.stringify({
              ok: true,
              nonce,
              isolationMechanism,
              runnerVersion: '1.0.0',
              noNetworkAccess: true,
              noHostFilesystemWrite: true,
              noEnvInheritance: true,
              signature,
            }),
          );
          return;
        }

        if (req.url === '/v1/sandbox/execute' && req.method === 'POST') {
          if (req.headers['x-sandbox-attestation-secret'] !== sharedSecret) {
            res.statusCode = 401;
            res.end(JSON.stringify({ ok: false, errorCode: 'AUTH_FAILED', error: 'Unauthorized' }));
            return;
          }
          const args = (parsed.args ?? {}) as Record<string, unknown>;
          res.end(
            JSON.stringify({
              ok: true,
              data: { result: String(args.text ?? '').toUpperCase() },
              summary: 'Executed inside linux_seccomp_nsjail runner',
            }),
          );
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false }));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      process.env.PROJECT_X_SANDBOX_ENDPOINT = `http://127.0.0.1:${addr.port}`;
      process.env.PROJECT_X_SANDBOX_ATTESTATION_SECRET = sharedSecret;
      resetSandboxAttestationCacheForTests();

      // Rejects spoofed 'node_vm'
      const spoofedProbe = await verifyOsSandboxRuntime();
      assert.equal(spoofedProbe.osSandboxAvailable, false);
      assert.match(spoofedProbe.reason, /unsupported or non-OS isolation/i);

      // Accepts real OS-level mechanism with valid HMAC signature
      spoofWeakIsolation = false;
      const validProbe = await verifyOsSandboxRuntime();
      assert.equal(validProbe.osSandboxAvailable, true);
      assert.equal(validProbe.verificationMethod, 'cryptographic_runtime_attestation');
      assert.equal(validProbe.isolationMechanism, 'linux_seccomp_nsjail');

      const execOk = await executeCodeSkillInVerifiedSandbox({
        skill: execSkill,
        inputArgs: { text: 'verified' },
      });
      assert.equal(execOk.ok, true);
      assert.equal(execOk.data.result, 'VERIFIED');
      assert.equal(execOk.data.isolationMechanism, 'linux_seccomp_nsjail');
    } finally {
      resetSandboxAttestationCacheForTests();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
