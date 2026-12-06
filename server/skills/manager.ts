import crypto from 'node:crypto';
import type { CapabilityRegistry } from '../agent/registry.ts';
import { defaultCapabilityRegistry } from '../agent/registry.ts';
import type { CapabilityDefinition } from '../agent/types.ts';
import { upsertMemoryIntelligently } from '../memory/engine.ts';
import {
  deleteDynamicSkill,
  getDynamicSkill,
  listCapabilityGaps,
  listDynamicSkills,
  upsertCapabilityGap,
  upsertDynamicSkill,
} from '../storage.ts';
import { detectCapabilityGap, type GapAnalysisInput } from './gapDetector.ts';
import {
  buildDeterministicWorkflowDraft,
  generateSkillProposal,
  type SkillProviderId,
} from './generator.ts';
import {
  executeCodeSkillInVerifiedSandbox,
  executeDeclarativeWorkflowSteps,
  probeSandboxAvailability,
  runIsolatedSkillTests,
  verifyOsSandboxRuntime,
} from './sandbox.ts';
import type {
  CapabilityGapReport,
  DynamicSkillImplementation,
  DynamicSkillManifest,
  DynamicSkillRecord,
  DynamicSkillVersionRecord,
  SkillLifecycleSseEvent,
  SkillTestCaseSpec,
  WorkflowStepSpec,
} from './types.ts';
import {
  computeSkillVersionHash,
  validateDynamicSkill,
  verifySkillApprovalIntegrity,
} from './validator.ts';

type SkillEventListener = (event: SkillLifecycleSseEvent) => void;
const skillEventListeners = new Set<SkillEventListener>();

export function subscribeSkillEvents(listener: SkillEventListener): () => void {
  skillEventListeners.add(listener);
  return () => {
    skillEventListeners.delete(listener);
  };
}

function emitSkillEvent(ev: Omit<SkillLifecycleSseEvent, 'timestamp'>): void {
  const full: SkillLifecycleSseEvent = {
    timestamp: Date.now(),
    ...ev,
  };
  for (const listener of skillEventListeners) {
    try {
      listener(full);
    } catch {
      // Ignore subscriber write failures
    }
  }
}

function bumpPatchVersion(version: string): string {
  const parts = version.split('.').map((n) => Number(n));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return '1.0.1';
  }
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

/**
 * Wraps an approved, verified, ACTIVE declarative workflow into a CapabilityDefinition
 * registered directly inside CapabilityRegistry so Gemini, Groq, Live Voice, and the
 * Agent Orchestrator all share one governed capability source.
 */
function buildRegistryCapabilityFromSkill(
  record: DynamicSkillRecord,
  registry: CapabilityRegistry,
): CapabilityDefinition {
  return {
    name: record.skillId,
    description: `${record.manifest.description} [Dynamic Workflow v${record.version}]`,
    category: 'system',
    inputSchema: record.manifest.inputSchema,
    outputDescription: record.manifest.outputDescription,
    requiredPermissions: record.manifest.requiredPermissions,
    riskLevel: record.manifest.riskLevel,
    availability: 'available',
    timeoutMs: 25000,
    mutating: record.manifest.mutating,
    cloudExposureSafe: true,
    requiresApproval:
      record.manifest.riskLevel === 'high'
        ? () => true
        : undefined,
    handler: async (args, ctx) => {
      const started = Date.now();
      // Re-fetch durable record & verify approval hash + lifecycle state before EVERY execution!
      const latest = await getDynamicSkill(record.id);
      if (!latest) {
        return {
          ok: false,
          errorCode: 'SKILL_NOT_FOUND',
          data: { error: `Dynamic skill "${record.skillId}" no longer exists.` },
          summary: `Skill "${record.skillId}" not found.`,
        };
      }
      if (latest.status !== 'ACTIVE') {
        return {
          ok: false,
          errorCode: 'SKILL_NOT_ACTIVE',
          data: { status: latest.status, skillId: latest.skillId },
          summary: `Skill "${latest.skillId}" is "${latest.status}" and blocked from execution.`,
        };
      }
      const integrity = verifySkillApprovalIntegrity(latest);
      if (!integrity.valid) {
        return {
          ok: false,
          errorCode: 'APPROVAL_INTEGRITY_MISMATCH',
          data: { error: integrity.reason },
          summary: integrity.reason || 'Approval integrity check failed.',
        };
      }
      let outcome;
      if (latest.implementation.type === 'executable_code') {
        const probe = await verifyOsSandboxRuntime();
        if (!probe.osSandboxAvailable) {
          return {
            ok: false,
            errorCode: 'SANDBOX_ISOLATION_UNAVAILABLE',
            data: {
              error: probe.reason,
              sandboxStatus: 'unavailable_awaiting_local_verification',
            },
            summary: probe.reason,
          };
        }
        outcome = await executeCodeSkillInVerifiedSandbox({
          skill: latest,
          inputArgs: args,
          signal: ctx.signal,
        });
      } else {
        outcome = await executeDeclarativeWorkflowSteps({
          skill: latest,
          inputArgs: args,
          registry,
          sessionId: ctx.sessionId,
          runId: ctx.runId,
          approvalGranted: ctx.approvalGranted || ctx.initiator === 'direct_user',
          signal: ctx.signal,
        });
      }

      const latencyMs = Date.now() - started;
      const usageEv = {
        timestamp: new Date().toISOString(),
        runId: ctx.runId,
        ok: outcome.ok,
        latencyMs,
        summary: outcome.summary,
        errorCode: outcome.errorCode,
      };
      latest.usageCount += 1;
      latest.usageHistory = [usageEv, ...latest.usageHistory.slice(0, 24)];
      if (!outcome.ok) {
        latest.failureHistory = [usageEv, ...latest.failureHistory.slice(0, 24)];
      }
      latest.updatedAt = new Date().toISOString();
      await upsertDynamicSkill(latest);

      return outcome;
    },
    verifyResult: async (_args, result) => ({
      verified: result.ok,
      evidence: result.ok
        ? `Dynamic skill "${record.skillId}" v${record.version} executed & verified all workflow steps.`
        : `Dynamic skill "${record.skillId}" failed (${result.errorCode ?? 'ERROR'}).`,
    }),
  };
}

/**
 * Synchronizes all persisted ACTIVE dynamic skills (declarative workflows or
 * OS-sandbox-verified skills with valid SHA-256 approval integrity) into CapabilityRegistry.
 */
export async function syncApprovedSkillsToRegistry(
  registry: CapabilityRegistry = defaultCapabilityRegistry,
): Promise<{ syncedCount: number; skippedIds: string[] }> {
  registry.unregisterPrefix('wf_');
  registry.unregisterPrefix('skill_');

  const skills = await listDynamicSkills();
  const probe = probeSandboxAvailability();
  let syncedCount = 0;
  const skippedIds: string[] = [];

  for (const skill of skills) {
    if (skill.status !== 'ACTIVE') {
      continue;
    }
    const integrity = verifySkillApprovalIntegrity(skill);
    if (!integrity.valid) {
      skippedIds.push(skill.skillId);
      continue;
    }
    if (
      skill.implementation.type === 'executable_code' &&
      !probe.osSandboxAvailable
    ) {
      // Never register executable generated code into live Node runtime without genuine OS sandbox
      skippedIds.push(skill.skillId);
      continue;
    }
    registry.register(buildRegistryCapabilityFromSkill(skill, registry));
    syncedCount += 1;
  }

  return { syncedCount, skippedIds };
}

export async function recordAndAnalyzeCapabilityGap(
  input: GapAnalysisInput,
): Promise<CapabilityGapReport> {
  const report = detectCapabilityGap(input);
  await upsertCapabilityGap(report);
  emitSkillEvent({
    type: 'gap_detected',
    gapId: report.id,
    detail: `${report.category}: ${report.summary}`,
  });
  return report;
}

export async function createValidateAndTestSkill(params: {
  manifest: DynamicSkillManifest;
  implementation: DynamicSkillImplementation;
  tests: SkillTestCaseSpec[];
  registry?: CapabilityRegistry;
  sourceGapId?: string;
  originObjective?: string;
  pendingResumeRunId?: string | null;
  changeNote?: string;
}): Promise<DynamicSkillRecord> {
  const registry = params.registry ?? defaultCapabilityRegistry;
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const contentHash = computeSkillVersionHash(params.manifest, params.implementation);
  const probe = probeSandboxAvailability();

  const initialRecord: DynamicSkillRecord = {
    id,
    skillId: params.manifest.skillId,
    status: 'GENERATED',
    version: params.manifest.version,
    contentHash,
    approvedVersionHash: null,
    approvedAt: null,
    approvedBy: null,
    rejectedReason: null,
    revokedReason: null,
    executionEnvironment:
      params.implementation.type === 'declarative_workflow'
        ? 'governed_capability_workflow'
        : probe.osSandboxAvailable
          ? 'external_os_sandbox'
          : 'unverified_no_os_sandbox',
    manifest: params.manifest,
    implementation: params.implementation,
    tests: params.tests,
    validationReport: null,
    testEvidence: null,
    versions: [],
    usageCount: 0,
    usageHistory: [],
    failureHistory: [],
    sourceGapId: params.sourceGapId,
    originObjective: params.originObjective,
    pendingResumeRunId: params.pendingResumeRunId ?? null,
    proceduralMemoryId: null,
    createdAt: now,
    updatedAt: now,
  };

  await upsertDynamicSkill(initialRecord);
  emitSkillEvent({
    type: 'skill_generated',
    skillRecordId: initialRecord.id,
    skillId: initialRecord.skillId,
    status: 'GENERATED',
    detail: `Generated ${initialRecord.manifest.implementationType} "${initialRecord.manifest.name}"`,
  });

  return validateAndTestExistingSkillRecord(initialRecord.id, registry, params.changeNote);
}

export async function validateAndTestExistingSkillRecord(
  idOrSkillId: string,
  registry: CapabilityRegistry = defaultCapabilityRegistry,
  changeNote = 'Initial proposal validation',
): Promise<DynamicSkillRecord> {
  const existing = await getDynamicSkill(idOrSkillId);
  if (!existing) {
    throw new Error(`Dynamic skill "${idOrSkillId}" not found.`);
  }

  existing.status = 'VALIDATING';
  existing.contentHash = computeSkillVersionHash(
    existing.manifest,
    existing.implementation,
  );
  // Invalidate any stale approval if hash drifted
  if (existing.approvedVersionHash && existing.approvedVersionHash !== existing.contentHash) {
    existing.approvedVersionHash = null;
    existing.approvedAt = null;
    existing.approvedBy = null;
  }
  existing.updatedAt = new Date().toISOString();
  await upsertDynamicSkill(existing);

  const validation = validateDynamicSkill({
    manifest: existing.manifest,
    implementation: existing.implementation,
    registry,
  });
  existing.validationReport = validation;

  emitSkillEvent({
    type: 'skill_validated',
    skillRecordId: existing.id,
    skillId: existing.skillId,
    status: validation.valid ? 'TESTING' : 'FAILED',
    detail: validation.summary,
  });

  if (!validation.valid) {
    existing.status = 'FAILED';
    existing.testEvidence = await runIsolatedSkillTests({
      skill: existing,
      validation,
      registry,
    });
    const verEntry: DynamicSkillVersionRecord = {
      version: existing.version,
      contentHash: existing.contentHash,
      manifest: structuredClone(existing.manifest),
      implementation: structuredClone(existing.implementation),
      tests: structuredClone(existing.tests),
      createdAt: new Date().toISOString(),
      changeNote,
      validationReport: existing.validationReport,
      testEvidence: existing.testEvidence,
    };
    existing.versions = [verEntry, ...existing.versions.filter((v) => v.contentHash !== existing.contentHash)].slice(0, 12);
    existing.updatedAt = new Date().toISOString();
    await upsertDynamicSkill(existing);
    emitSkillEvent({
      type: 'skill_failed',
      skillRecordId: existing.id,
      skillId: existing.skillId,
      status: 'FAILED',
      detail: validation.summary,
    });
    await syncApprovedSkillsToRegistry(registry);
    return existing;
  }

  existing.status = 'TESTING';
  existing.updatedAt = new Date().toISOString();
  await upsertDynamicSkill(existing);

  const testEvidence = await runIsolatedSkillTests({
    skill: existing,
    validation,
    registry,
  });
  existing.testEvidence = testEvidence;

  emitSkillEvent({
    type: 'skill_tested',
    skillRecordId: existing.id,
    skillId: existing.skillId,
    detail: testEvidence.summary,
  });

  if (existing.implementation.type === 'declarative_workflow') {
    existing.status = testEvidence.passed ? 'AWAITING_APPROVAL' : 'FAILED';
  } else {
    // Executable code: if OS sandbox unavailable, keep awaiting local validation (never mark tests passed!)
    existing.status = testEvidence.sandboxAvailable
      ? testEvidence.passed
        ? 'AWAITING_APPROVAL'
        : 'FAILED'
      : 'DISABLED';
  }

  const versionSnap: DynamicSkillVersionRecord = {
    version: existing.version,
    contentHash: existing.contentHash,
    manifest: structuredClone(existing.manifest),
    implementation: structuredClone(existing.implementation),
    tests: structuredClone(existing.tests),
    createdAt: new Date().toISOString(),
    changeNote,
    validationReport: existing.validationReport,
    testEvidence: existing.testEvidence,
  };
  existing.versions = [
    versionSnap,
    ...existing.versions.filter((v) => v.contentHash !== existing.contentHash),
  ].slice(0, 12);
  existing.updatedAt = new Date().toISOString();
  await upsertDynamicSkill(existing);

  emitSkillEvent({
    type: existing.status === 'AWAITING_APPROVAL' ? 'skill_awaiting_approval' : existing.status === 'FAILED' ? 'skill_failed' : 'skill_disabled',
    skillRecordId: existing.id,
    skillId: existing.skillId,
    status: existing.status,
    detail:
      existing.status === 'AWAITING_APPROVAL'
        ? `Ready for user approval (${existing.skillId} v${existing.version}).`
        : testEvidence.summary,
  });

  return existing;
}

export async function composeOrGenerateAndStageSkill(params: {
  objective: string;
  name?: string;
  description?: string;
  steps?: WorkflowStepSpec[];
  preferWorkflow?: boolean;
  provider?: SkillProviderId;
  geminiModel?: string;
  groqModel?: string;
  enableFallback?: boolean;
  gapId?: string;
  runId?: string;
  registry?: CapabilityRegistry;
  signal?: AbortSignal;
}): Promise<DynamicSkillRecord> {
  const registry = params.registry ?? defaultCapabilityRegistry;

  const draft =
    params.steps && params.steps.length > 0
      ? buildDeterministicWorkflowDraft({
          objective: params.objective,
          name: params.name,
          description: params.description,
          steps: params.steps,
          registry,
        })
      : await generateSkillProposal({
          objective: params.objective,
          preferWorkflow: params.preferWorkflow ?? true,
          provider: params.provider ?? 'gemini',
          geminiModel: params.geminiModel ?? 'gemini-4-hydrogen',
          groqModel: params.groqModel ?? 'llama-3.3-70b-versatile',
          enableFallback: params.enableFallback ?? true,
          registry,
          signal: params.signal,
        });

  return createValidateAndTestSkill({
    manifest: draft.manifest,
    implementation: draft.implementation,
    tests: draft.tests,
    registry,
    sourceGapId: params.gapId,
    originObjective: params.objective,
    pendingResumeRunId: params.runId ?? null,
    changeNote: `Generated via ${draft.generationSource}`,
  });
}

export async function approveDynamicSkill(
  idOrSkillId: string,
  opts?: {
    approvedBy?: string;
    activateImmediately?: boolean;
    registry?: CapabilityRegistry;
    expectedContentHash?: string;
    expectedUpdatedAt?: string;
  },
): Promise<{
  skill: DynamicSkillRecord;
  activated: boolean;
  note: string;
}> {
  const registry = opts?.registry ?? defaultCapabilityRegistry;
  const skill = await getDynamicSkill(idOrSkillId);
  if (!skill) {
    throw new Error(`Dynamic skill "${idOrSkillId}" not found.`);
  }
  const expected = { status: skill.status, contentHash: skill.contentHash, updatedAt: skill.updatedAt };
  if (opts?.expectedContentHash !== undefined && (skill.status !== 'AWAITING_APPROVAL' ||
      computeSkillVersionHash(skill.manifest, skill.implementation) !== opts.expectedContentHash ||
      (opts.expectedUpdatedAt !== undefined && skill.updatedAt !== opts.expectedUpdatedAt))) {
    throw new Error('The displayed skill approval is stale.');
  }

  // Re-verify validation right before approving
  const validation = validateDynamicSkill({
    manifest: skill.manifest,
    implementation: skill.implementation,
    registry,
  });
  skill.validationReport = validation;
  if (!validation.valid) {
    skill.status = 'FAILED';
    skill.updatedAt = new Date().toISOString();
    await upsertDynamicSkill(skill, expected);
    throw new Error(`Cannot approve invalid skill: ${validation.summary}`);
  }

  const probe = probeSandboxAvailability();
  if (
    skill.implementation.type === 'executable_code' &&
    !probe.osSandboxAvailable
  ) {
    skill.status = 'DISABLED';
    skill.executionEnvironment = 'unverified_no_os_sandbox';
    skill.updatedAt = new Date().toISOString();
    await upsertDynamicSkill(skill, expected);
    emitSkillEvent({
      type: 'skill_disabled',
      skillRecordId: skill.id,
      skillId: skill.skillId,
      status: 'DISABLED',
      detail: probe.reason,
    });
    return {
      skill,
      activated: false,
      note: `Executable skill kept DISABLED: ${probe.reason}`,
    };
  }

  if (!skill.testEvidence?.passed) {
    throw new Error(
      `Cannot approve "${skill.skillId}": isolated sandbox tests have not passed.`,
    );
  }

  const currentHash = computeSkillVersionHash(skill.manifest, skill.implementation);
  const now = new Date().toISOString();
  skill.contentHash = currentHash;
  skill.approvedVersionHash = currentHash;
  skill.approvedAt = now;
  skill.approvedBy = opts?.approvedBy || 'local_user';
  skill.rejectedReason = null;
  skill.revokedReason = null;

  const activate = opts?.activateImmediately !== false;
  skill.status = activate ? 'ACTIVE' : 'APPROVED';
  skill.updatedAt = now;
  await upsertDynamicSkill(skill, expected);

  // Store approved procedural workflow into Persistent Memory (Phase 4 integration)
  if (skill.implementation.type === 'declarative_workflow') {
    const stepNames = skill.implementation.steps
      .map((s) => `${s.capabilityName}`)
      .join(' -> ');
    const memOutcome = await upsertMemoryIntelligently({
      title: `Skill Workflow: ${skill.manifest.name}`,
      content: `Approved reusable workflow "${skill.skillId}" (v${skill.version}): ${skill.manifest.description}. Steps: ${stepNames}. Trigger hints: ${skill.manifest.triggerHints.join(', ')}.`,
      category: 'procedure',
      memoryType: 'procedural',
      confidence: 'confirmed',
      certaintyScore: 0.98,
      importance: 4,
      source: 'system',
      tags: ['dynamic_skill', skill.skillId, ...skill.manifest.triggerHints.slice(0, 4)],
      conflictKey: `skill:${skill.skillId}`,
    });
    const updated = { ...skill, proceduralMemoryId: memOutcome.record.id };
    await upsertDynamicSkill(updated, skill);
    skill.proceduralMemoryId = updated.proceduralMemoryId;
  }

  await syncApprovedSkillsToRegistry(registry);

  emitSkillEvent({
    type: activate ? 'skill_activated' : 'skill_approved',
    skillRecordId: skill.id,
    skillId: skill.skillId,
    status: skill.status,
    detail: activate
      ? `Approved & activated "${skill.skillId}" v${skill.version} (hash ${currentHash.slice(0, 10)}).`
      : `Approved "${skill.skillId}" v${skill.version}.`,
  });

  return {
    skill,
    activated: activate,
    note: activate
      ? `Skill "${skill.skillId}" v${skill.version} approved, verified, and registered in CapabilityRegistry.`
      : `Skill "${skill.skillId}" v${skill.version} approved.`,
  };
}

export async function rejectDynamicSkill(
  idOrSkillId: string,
  reason = 'Rejected by user.',
  registry: CapabilityRegistry = defaultCapabilityRegistry,
  expected?: Pick<DynamicSkillRecord, 'status' | 'contentHash' | 'updatedAt'>,
): Promise<DynamicSkillRecord> {
  const skill = await getDynamicSkill(idOrSkillId);
  if (!skill) throw new Error(`Dynamic skill "${idOrSkillId}" not found.`);
  skill.status = 'REJECTED';
  skill.approvedVersionHash = null;
  skill.rejectedReason = reason;
  skill.updatedAt = new Date().toISOString();
  await upsertDynamicSkill(skill, expected);
  await syncApprovedSkillsToRegistry(registry);
  emitSkillEvent({
    type: 'skill_rejected',
    skillRecordId: skill.id,
    skillId: skill.skillId,
    status: 'REJECTED',
    detail: reason,
  });
  return skill;
}

export async function setDynamicSkillEnabled(
  idOrSkillId: string,
  enabled: boolean,
  registry: CapabilityRegistry = defaultCapabilityRegistry,
): Promise<DynamicSkillRecord> {
  const skill = await getDynamicSkill(idOrSkillId);
  if (!skill) throw new Error(`Dynamic skill "${idOrSkillId}" not found.`);

  if (!enabled) {
    if (skill.status === 'REVOKED') {
      throw new Error(`Revoked skill "${skill.skillId}" cannot be toggled without re-approval.`);
    }
    skill.status = 'DISABLED';
    skill.updatedAt = new Date().toISOString();
    await upsertDynamicSkill(skill);
    await syncApprovedSkillsToRegistry(registry);
    emitSkillEvent({
      type: 'skill_disabled',
      skillRecordId: skill.id,
      skillId: skill.skillId,
      status: 'DISABLED',
      detail: `Skill "${skill.skillId}" disabled by user.`,
    });
    return skill;
  }

  // Re-activating requires intact approval hash AND valid sandbox availability!
  const probe = probeSandboxAvailability();
  if (skill.implementation.type === 'executable_code' && !probe.osSandboxAvailable) {
    throw new Error(probe.reason);
  }
  const currentHash = computeSkillVersionHash(skill.manifest, skill.implementation);
  if (!skill.approvedVersionHash || skill.approvedVersionHash !== currentHash) {
    throw new Error(
      `Skill "${skill.skillId}" lacks valid approval for current version hash (${currentHash.slice(0, 10)}); re-approval required.`,
    );
  }
  if (skill.status === 'REVOKED') {
    throw new Error(`Skill "${skill.skillId}" was revoked and requires fresh validation and approval.`);
  }
  skill.status = 'ACTIVE';
  skill.updatedAt = new Date().toISOString();
  await upsertDynamicSkill(skill);
  await syncApprovedSkillsToRegistry(registry);
  emitSkillEvent({
    type: 'skill_activated',
    skillRecordId: skill.id,
    skillId: skill.skillId,
    status: 'ACTIVE',
    detail: `Skill "${skill.skillId}" activated.`,
  });
  return skill;
}

export async function revokeDynamicSkill(
  idOrSkillId: string,
  reason = 'Revoked by user.',
  registry: CapabilityRegistry = defaultCapabilityRegistry,
): Promise<DynamicSkillRecord> {
  const skill = await getDynamicSkill(idOrSkillId);
  if (!skill) throw new Error(`Dynamic skill "${idOrSkillId}" not found.`);
  skill.status = 'REVOKED';
  skill.approvedVersionHash = null;
  skill.revokedReason = reason;
  skill.updatedAt = new Date().toISOString();
  await upsertDynamicSkill(skill);
  await syncApprovedSkillsToRegistry(registry);
  emitSkillEvent({
    type: 'skill_revoked',
    skillRecordId: skill.id,
    skillId: skill.skillId,
    status: 'REVOKED',
    detail: reason,
  });
  return skill;
}

/**
 * Updates a skill's manifest or implementation source. Any edit IMMEDIATELY invalidates
 * prior approval and unregisters the capability until re-validated, re-tested, and re-approved.
 */
export async function updateDynamicSkillDefinition(
  idOrSkillId: string,
  patch: {
    manifestPatch?: Partial<DynamicSkillManifest>;
    implementation?: DynamicSkillImplementation;
    tests?: SkillTestCaseSpec[];
    changeNote?: string;
  },
  registry: CapabilityRegistry = defaultCapabilityRegistry,
): Promise<DynamicSkillRecord> {
  const existing = await getDynamicSkill(idOrSkillId);
  if (!existing) throw new Error(`Dynamic skill "${idOrSkillId}" not found.`);

  const nextVersion = bumpPatchVersion(existing.version);
  existing.manifest = {
    ...existing.manifest,
    ...(patch.manifestPatch ?? {}),
    skillId: existing.skillId,
    version: nextVersion,
  };
  existing.version = nextVersion;
  if (patch.implementation) {
    existing.implementation = patch.implementation;
  }
  if (patch.tests) {
    existing.tests = patch.tests;
  }

  // Cryptographically invalidate previous approval immediately!
  existing.approvedVersionHash = null;
  existing.approvedAt = null;
  existing.approvedBy = null;
  existing.updatedAt = new Date().toISOString();
  await upsertDynamicSkill(existing);
  await syncApprovedSkillsToRegistry(registry);

  emitSkillEvent({
    type: 'skill_updated',
    skillRecordId: existing.id,
    skillId: existing.skillId,
    detail: `Skill "${existing.skillId}" modified -> v${nextVersion}; prior approval invalidated.`,
  });

  return validateAndTestExistingSkillRecord(
    existing.id,
    registry,
    patch.changeNote || `Modified definition -> v${nextVersion}`,
  );
}

export async function rollbackDynamicSkillVersion(
  idOrSkillId: string,
  targetVersion: string,
  registry: CapabilityRegistry = defaultCapabilityRegistry,
): Promise<DynamicSkillRecord> {
  const existing = await getDynamicSkill(idOrSkillId);
  if (!existing) throw new Error(`Dynamic skill "${idOrSkillId}" not found.`);

  const target = existing.versions.find((v) => v.version === targetVersion);
  if (!target) {
    throw new Error(`Version "${targetVersion}" not found for skill "${existing.skillId}".`);
  }

  existing.version = target.version;
  existing.manifest = structuredClone(target.manifest);
  existing.implementation = structuredClone(target.implementation);
  existing.tests = structuredClone(target.tests);
  existing.contentHash = computeSkillVersionHash(
    existing.manifest,
    existing.implementation,
  );
  // Require fresh user approval after rollback unless restored version matches previously approved hash?
  // Safer security posture: reset approval and re-stage through validation/testing -> AWAITING_APPROVAL.
  existing.approvedVersionHash = null;
  existing.approvedAt = null;
  existing.approvedBy = null;
  existing.updatedAt = new Date().toISOString();
  await upsertDynamicSkill(existing);
  await syncApprovedSkillsToRegistry(registry);

  const restaged = await validateAndTestExistingSkillRecord(
    existing.id,
    registry,
    `Rolled back to v${targetVersion}`,
  );
  emitSkillEvent({
    type: 'skill_rolled_back',
    skillRecordId: restaged.id,
    skillId: restaged.skillId,
    status: restaged.status,
    detail: `Rolled back "${restaged.skillId}" to v${targetVersion}; ready for re-approval.`,
  });
  return restaged;
}

export async function removeDynamicSkillRecord(
  idOrSkillId: string,
  registry: CapabilityRegistry = defaultCapabilityRegistry,
): Promise<boolean> {
  const deleted = await deleteDynamicSkill(idOrSkillId);
  await syncApprovedSkillsToRegistry(registry);
  return deleted;
}

export async function getDynamicSkillsOverview() {
  const [skills, gaps] = await Promise.all([
    listDynamicSkills(),
    listCapabilityGaps(),
  ]);
  return {
    skills,
    gaps,
    sandbox: probeSandboxAvailability(),
  };
}
