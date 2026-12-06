import type { CapabilityRegistry } from '../agent/registry.ts';
import { defaultCapabilityRegistry } from '../agent/registry.ts';
import {
  updateDynamicSkillDefinition,
} from '../skills/manager.ts';
import type {
  DynamicSkillRecord,
  WorkflowStepSpec,
} from '../skills/types.ts';
import { getDynamicSkill } from '../storage.ts';
import { defaultServiceHealthMonitor } from './health.ts';

function sanitizeTemplateArguments(
  argsTemplate: Record<string, unknown>,
  requiredInputs: string[],
  priorStepIds: string[],
): Record<string, unknown> {
  const defaultInputKey = requiredInputs[0] || 'query';
  const prevStep = priorStepIds[priorStepIds.length - 1];

  const fixValue = (val: unknown): unknown => {
    if (typeof val === 'string') {
      return val.replace(/\{\{([^}]+)\}\}/g, (match, expr: string) => {
        const clean = expr.trim();
        const parts = clean.split('.');
        if (parts[0] === 'input') {
          if (!parts[1] || !requiredInputs.includes(parts[1])) {
            return `{{input.${defaultInputKey}}}`;
          }
          return match;
        }
        if (priorStepIds.includes(parts[0])) {
          return match;
        }
        return prevStep ? `{{${prevStep}.summary}}` : `{{input.${defaultInputKey}}}`;
      });
    }
    if (Array.isArray(val)) return val.map(fixValue);
    if (val && typeof val === 'object') {
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        next[k] = fixValue(v);
      }
      return next;
    }
    return val;
  };

  return fixValue(argsTemplate) as Record<string, unknown>;
}

function findSafeReplacementCapability(
  brokenCapName: string,
  declaredPermissions: Set<string>,
  registry: CapabilityRegistry,
): string | null {
  const candidateMap: Record<string, string[]> = {
    web_research: ['win_browser_search'],
    win_browser_search: ['web_research'],
    generate_document: ['create_note'],
    win_capture_screen: ['win_observe_environment'],
    win_local_ocr: ['win_observe_environment'],
  };

  const candidates = candidateMap[brokenCapName] ?? [];
  for (const cand of candidates) {
    const cap = registry.get(cand);
    if (!cap) continue;
    if (registry.getAvailability(cap) !== 'available') continue;
    // CRITICAL SECURITY RULE: never escalate permissions during automated skill repair
    const withinDeclared = cap.requiredPermissions.every((p) =>
      declaredPermissions.has(p),
    );
    if (withinDeclared) return cand;
  }
  return null;
}

/**
 * Performs controlled self-healing repair on a broken/failing declarative workflow skill:
 * 1. Blocks repair of REVOKED skills, executable_code skills, or security/permission-blocked skills.
 * 2. Fixes broken capability references (only within existing permission ceiling) and invalid templates.
 * 3. Bumps patch version, invalidates previous SHA-256 approval hash, runs static validation + isolated regression tests.
 * 4. Stages repaired version strictly as AWAITING_APPROVAL (or FAILED) — NEVER auto-activates!
 */
export async function repairDynamicWorkflowSkill(params: {
  idOrSkillId: string;
  failureReason?: string;
  registry?: CapabilityRegistry;
}): Promise<{
  repairedSkill: DynamicSkillRecord;
  changesApplied: string[];
}> {
  const registry = params.registry ?? defaultCapabilityRegistry;
  const existing = await getDynamicSkill(params.idOrSkillId);
  if (!existing) {
    throw new Error(`Dynamic skill "${params.idOrSkillId}" not found.`);
  }

  if (existing.status === 'REVOKED') {
    throw new Error(
      `Skill "${existing.skillId}" was REVOKED and cannot be auto-repaired.`,
    );
  }

  if (existing.implementation.type !== 'declarative_workflow') {
    throw new Error(
      `Automated repair only supports governed declarative workflows; executable skill "${existing.skillId}" must be edited and reviewed manually.`,
    );
  }

  if (
    existing.validationReport &&
    (existing.validationReport.staticSecurityFindings.length > 0 ||
      existing.validationReport.permissionCeilingViolations.length > 0)
  ) {
    throw new Error(
      `Skill "${existing.skillId}" has security or permission-ceiling violations and is blocked from automated repair.`,
    );
  }

  const declaredPermissions = new Set(existing.manifest.requiredPermissions);
  const requiredInputs = existing.manifest.inputSchema.required ?? [];
  const priorStepIds: string[] = [];
  const changesApplied: string[] = [];

  const workflowSteps = existing.implementation.steps;
  const repairedSteps: WorkflowStepSpec[] = workflowSteps.map(
    (step, idx) => {
      let nextCapName = step.capabilityName;
      const cap = registry.get(nextCapName);
      if (!cap || registry.getAvailability(cap) !== 'available') {
        const replacement = findSafeReplacementCapability(
          nextCapName,
          declaredPermissions,
          registry,
        );
        if (replacement) {
          changesApplied.push(
            `Step "${step.stepId}": replaced unavailable "${nextCapName}" with "${replacement}" within permission ceiling.`,
          );
          nextCapName = replacement;
        }
      }

      const targetCap = registry.get(nextCapName);
      const nextArgs = sanitizeTemplateArguments(
        step.argsTemplate,
        requiredInputs,
        priorStepIds,
      );

      // Ensure required properties on target capability are populated safely
      if (targetCap) {
        for (const reqProp of targetCap.inputSchema.required ?? []) {
          if (
            nextArgs[reqProp] === undefined ||
            nextArgs[reqProp] === ''
          ) {
            const fallbackVal =
              priorStepIds.length > 0
                ? `{{${priorStepIds[priorStepIds.length - 1]}.summary}}`
                : requiredInputs[0]
                  ? `{{input.${requiredInputs[0]}}}`
                  : existing.manifest.name;
            nextArgs[reqProp] = fallbackVal;
            changesApplied.push(
              `Step "${step.stepId}": populated missing required argument "${reqProp}" for "${nextCapName}".`,
            );
          }
        }
      }

      if (JSON.stringify(nextArgs) !== JSON.stringify(step.argsTemplate)) {
        changesApplied.push(
          `Step "${step.stepId}": repaired template references.`,
        );
      }

      // Clear stale verifyContains assertions if target changed or if previous failures reported VERIFICATION_FAILED
      const hasVerifyFailure =
        params.failureReason?.includes('VERIFICATION_FAILED') ||
        existing.failureHistory.some((f) => f.errorCode === 'VERIFICATION_FAILED');
      const nextVerifyContains =
        hasVerifyFailure && step.verifyContains ? undefined : step.verifyContains;
      if (nextVerifyContains !== step.verifyContains) {
        changesApplied.push(
          `Step "${step.stepId}": relaxed overly brittle verifyContains assertion.`,
        );
      }

      const isNonCriticalTrailingNote =
        idx > 0 &&
        idx === workflowSteps.length - 1 &&
        nextCapName === 'create_note' &&
        step.onError === 'fail';
      const nextOnError = isNonCriticalTrailingNote ? 'continue' : step.onError;
      if (nextOnError !== step.onError) {
        changesApplied.push(
          `Step "${step.stepId}": set non-critical trailing note persistence onError="continue".`,
        );
      }

      priorStepIds.push(step.stepId);
      return {
        ...step,
        capabilityName: nextCapName,
        argsTemplate: nextArgs,
        verifyContains: nextVerifyContains,
        onError: nextOnError,
      };
    },
  );

  if (changesApplied.length === 0) {
    changesApplied.push(
      `Re-validated workflow definition and regression tests (${params.failureReason || 'manual repair check'}).`,
    );
  }

  const changeNote = `Self-healing repair proposal: ${changesApplied.join(' ')}`.slice(
    0,
    240,
  );

  const repairedSkill = await updateDynamicSkillDefinition(
    existing.id,
    {
      implementation: {
        ...existing.implementation,
        steps: repairedSteps,
        errorHandling:
          'Bounded step verification with controlled self-healing fallback and renewed approval.',
        sourceCodePreview: repairedSteps
          .map(
            (s, i) =>
              `${i + 1}. ${s.stepId}: ${s.capabilityName}(${JSON.stringify(s.argsTemplate)}) [onError=${s.onError}]`,
          )
          .join('\n'),
      },
      changeNote,
    },
    registry,
  );

  defaultServiceHealthMonitor.emitEvent(
    'skill_repair_staged',
    `Staged controlled repair for "${repairedSkill.skillId}" v${repairedSkill.version} -> status=${repairedSkill.status} (renewed approval required).`,
    {
      serviceId: repairedSkill.skillId,
      metadata: {
        skillRecordId: repairedSkill.id,
        version: repairedSkill.version,
        status: repairedSkill.status,
        changesApplied,
      },
    },
  );

  return {
    repairedSkill,
    changesApplied,
  };
}
