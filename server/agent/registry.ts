import crypto from 'node:crypto';
import { FunctionDeclaration, Type } from '@google/genai';
import type { ChatCompletionTool } from 'groq-sdk/resources/chat/completions';
import type { ToolDescriptor } from '../context/interfaces.ts';
import {
  getIdempotencyRecord,
  upsertIdempotencyRecord,
} from '../storage.ts';
import { diagnoseFailure } from '../recovery/classifier.ts';
import { defaultServiceHealthMonitor } from '../recovery/health.ts';
import {
  AGENT_LIMITS,
  evaluatePermissionPolicy,
  validateToolArguments,
} from './permissions.ts';
import { buildStarterCapabilities, WINDOWS_COMPANION_SPEC } from './starterTools.ts';
import type {
  CapabilityAvailability,
  CapabilityDefinition,
  CapabilityExecutionContext,
  CapabilitySchemaProperty,
  CapabilityVerificationResult,
  PublicCapabilityMetadata,
  ToolExecutionOutcome,
} from './types.ts';

function toGeminiType(t: CapabilitySchemaProperty['type']): Type {
  switch (t) {
    case 'number':
      return Type.NUMBER;
    case 'boolean':
      return Type.BOOLEAN;
    case 'array':
      return Type.ARRAY;
    case 'object':
      return Type.OBJECT;
    case 'string':
    default:
      return Type.STRING;
  }
}

function toJsonSchemaProperty(
  spec: CapabilitySchemaProperty,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: spec.type,
    description: spec.description,
  };
  if (spec.enum) out.enum = spec.enum;
  if (spec.type === 'array') {
    out.items = { type: spec.itemType ?? 'string' };
  }
  return out;
}

export interface GovernedExecutionResult {
  outcome: ToolExecutionOutcome;
  verification: CapabilityVerificationResult;
  latencyMs: number;
  requiresApproval: boolean;
  approvalReason?: string;
  idempotencyHit?: boolean;
}

function stableArgsHash(args: Record<string, unknown>): string {
  const sortObj = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortObj);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        out[k] = sortObj((v as Record<string, unknown>)[k]);
      }
      return out;
    }
    return v;
  };
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(sortObj(args)))
    .digest('hex')
    .slice(0, 24);
}

export function computeActionIdempotencyKey(
  runId: string | undefined,
  stepId: string,
  toolName: string,
  args: Record<string, unknown>,
): string {
  const scope = runId || 'ad_hoc';
  return `${scope}:${stepId}:${toolName}:${stableArgsHash(args)}`;
}

export class CapabilityRegistry {
  private readonly capabilities = new Map<string, CapabilityDefinition>();
  private executionBoundary = new AbortController();

  cancelCurrentExecution(): void {
    if (this.executionBoundary.signal.aborted) return;
    this.executionBoundary.abort(new Error('Execution stopped by the user.'));
    this.executionBoundary = new AbortController();
  }

  setExecutionEnabled(enabled: boolean): void {
    if (!enabled) this.executionBoundary.abort(new Error('OPHION is disabled.'));
    else if (this.executionBoundary.signal.aborted) this.executionBoundary = new AbortController();
  }

  register(def: CapabilityDefinition): void {
    this.capabilities.set(def.name, def);
  }

  unregisterPrefix(prefix: string): number {
    let removed = 0;
    for (const key of this.capabilities.keys()) {
      if (key.startsWith(prefix)) {
        this.capabilities.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  get(name: string): CapabilityDefinition | undefined {
    return this.capabilities.get(name);
  }

  getAvailability(def: CapabilityDefinition): CapabilityAvailability {
    return typeof def.availability === 'function'
      ? def.availability()
      : def.availability;
  }

  listAll(): CapabilityDefinition[] {
    return Array.from(this.capabilities.values());
  }

  listCallableCapabilities(): CapabilityDefinition[] {
    return this.listAll().filter((cap) => {
      const avail = this.getAvailability(cap);
      return avail === 'available' || avail === 'degraded';
    });
  }

  listToolDescriptors(): ToolDescriptor[] {
    return this.listCallableCapabilities().map((cap) => ({
      name: cap.name,
      description: cap.description,
      category: cap.category,
      mutating: cap.mutating,
      cloudExposureSafe: cap.cloudExposureSafe,
    }));
  }

  listPublicMetadata(): PublicCapabilityMetadata[] {
    return this.listAll().map((cap) => ({
      name: cap.name,
      description: cap.description,
      category: cap.category,
      inputSchema: cap.inputSchema,
      outputDescription: cap.outputDescription,
      ...(cap.outputSchema ? { outputSchema: cap.outputSchema } : {}),
      requiredPermissions: cap.requiredPermissions,
      riskLevel: cap.riskLevel,
      availability: this.getAvailability(cap),
      timeoutMs: cap.timeoutMs,
      mutating: cap.mutating,
      requiresExplicitApproval: Boolean(
        cap.riskLevel === 'high' || cap.requiresApproval,
      ),
      supportsVerification: Boolean(cap.verifyResult),
      supportsRollback: Boolean(cap.rollback),
    }));
  }

  getGeminiFunctionDeclarations(opts?: {
    includeUnavailable?: boolean;
  }): FunctionDeclaration[] {
    const caps = opts?.includeUnavailable
      ? this.listAll()
      : this.listCallableCapabilities();

    return caps.map((cap) => {
      const properties: Record<string, Record<string, unknown>> = {};
      for (const [key, prop] of Object.entries(cap.inputSchema.properties)) {
        const entry: Record<string, unknown> = {
          type: toGeminiType(prop.type),
          description: prop.description,
        };
        if (prop.enum) entry.enum = prop.enum;
        if (prop.type === 'array') {
          entry.items = { type: prop.itemType === 'number' ? Type.NUMBER : Type.STRING };
        }
        properties[key] = entry;
      }

      return {
        name: cap.name,
        description: cap.description,
        parameters: {
          type: Type.OBJECT,
          properties: properties as unknown as Record<string, never>,
          required: cap.inputSchema.required,
        },
      };
    });
  }

  getGroqTools(opts?: { includeUnavailable?: boolean }): ChatCompletionTool[] {
    const caps = opts?.includeUnavailable
      ? this.listAll()
      : this.listCallableCapabilities();

    return caps.map((cap) => {
      const properties: Record<string, unknown> = {};
      for (const [key, prop] of Object.entries(cap.inputSchema.properties)) {
        properties[key] = toJsonSchemaProperty(prop);
      }
      return {
        type: 'function',
        function: {
          name: cap.name,
          description: cap.description,
          parameters: {
            type: 'object',
            properties,
            required: cap.inputSchema.required,
          },
        },
      };
    });
  }

  async executeWithGovernance(
    name: string,
    rawArgs: unknown,
    ctx: CapabilityExecutionContext,
  ): Promise<GovernedExecutionResult> {
    const startedAt = Date.now();
    const boundary = this.executionBoundary.signal;
    const disabled = (): GovernedExecutionResult => ({
      outcome: { ok: false, errorCode: 'ASSISTANT_DISABLED', summary: 'OPHION is disabled.', data: {} },
      verification: { verified: false, evidence: 'Execution blocked by the lifecycle state.' },
      latencyMs: Date.now() - startedAt,
      requiresApproval: false,
    });
    if (boundary.aborted) return disabled();
    const cap = this.capabilities.get(name);
    if (!cap) {
      return {
        outcome: {
          ok: false,
          errorCode: 'UNKNOWN_TOOL',
          data: { error: `Unknown tool "${name}" is not registered in the Capability Registry.` },
          summary: `Unknown tool "${name}" rejected`,
        },
        verification: {
          verified: false,
          evidence: 'Tool not found in registry.',
        },
        latencyMs: Date.now() - startedAt,
        requiresApproval: false,
      };
    }

    // 1. Deterministic Schema Validation
    const validation = validateToolArguments(cap.inputSchema, rawArgs);
    if (!validation.valid) {
      return {
        outcome: {
          ok: false,
          errorCode: 'INVALID_ARGUMENTS',
          data: {
            error: `Schema validation failed for "${name}".`,
            validationErrors: validation.errors,
          },
          summary: `Invalid arguments for "${name}": ${validation.errors.join(' ')}`,
        },
        verification: {
          verified: false,
          evidence: 'Rejected by schema validator before execution.',
        },
        latencyMs: Date.now() - startedAt,
        requiresApproval: false,
      };
    }

    // 2. Deterministic Permission & Availability Policy Check
    const policy = evaluatePermissionPolicy(cap, validation.sanitizedArgs, ctx);
    if (!policy.allowed) {
      return {
        outcome: {
          ok: false,
          errorCode: policy.errorCode || 'PERMISSION_DENIED',
          data: {
            error: policy.reason,
            capability: name,
            availability: this.getAvailability(cap),
          },
          summary: policy.reason,
        },
        verification: {
          verified: false,
          evidence: `Blocked by permission kernel (${policy.errorCode}).`,
        },
        latencyMs: Date.now() - startedAt,
        requiresApproval: false,
      };
    }

    if (policy.requiresApproval) {
      return {
        outcome: {
          ok: false,
          errorCode: 'APPROVAL_REQUIRED',
          data: {
            requiresApproval: true,
            toolName: name,
            args: validation.sanitizedArgs,
            riskLevel: cap.riskLevel,
            requiredPermissions: cap.requiredPermissions,
            reason: policy.reason,
          },
          summary: policy.reason,
        },
        verification: {
          verified: false,
          evidence: 'Execution paused awaiting explicit user approval.',
        },
        latencyMs: Date.now() - startedAt,
        requiresApproval: true,
        approvalReason: policy.reason,
      };
    }

    // 2.5 Idempotency guard for mutating capabilities (prevents duplicate side effects on retry/resume)
    const argsHash = stableArgsHash(validation.sanitizedArgs);
    if (ctx.idempotencyKey && cap.mutating) {
      const existingIdem = await getIdempotencyRecord(ctx.idempotencyKey);
      if (
        existingIdem &&
        !existingIdem.rolledBack &&
        existingIdem.capabilityName === name &&
        existingIdem.argsHash === argsHash
      ) {
        defaultServiceHealthMonitor.emitEvent(
          'idempotency_hit',
          `Skipped duplicate mutating "${name}" via idempotency key ${ctx.idempotencyKey.slice(0, 24)}.`,
          {
            runId: ctx.runId,
            sessionId: ctx.sessionId,
            serviceId: name,
          },
        );
        return {
          outcome: {
            ok: true,
            data: structuredClone(existingIdem.outcomeData),
            summary: existingIdem.outcomeSummary,
            mutatedStore: existingIdem.mutatedStore as ToolExecutionOutcome['mutatedStore'],
            rollbackHandle: existingIdem.rollbackHandle,
          },
          verification: {
            verified: true,
            evidence: `${existingIdem.verificationEvidence} (Idempotency replay guard)`,
          },
          latencyMs: Date.now() - startedAt,
          requiresApproval: false,
          idempotencyHit: true,
        };
      }
    }

    // 3. Timeout-bounded Execution
    if (boundary.aborted) return disabled();
    const executionSignal = ctx.signal ? AbortSignal.any([boundary, ctx.signal]) : boundary;
    const timeoutMs = cap.timeoutMs || AGENT_LIMITS.DEFAULT_TIMEOUT_MS;
    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(new Error(`Tool "${name}" timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    const onParentAbort = () => {
      timeoutController.abort(executionSignal.reason);
    };
    {
      if (executionSignal.aborted) {
        clearTimeout(timer);
        return {
          outcome: {
            ok: false,
            errorCode: 'CANCELLED',
            data: { error: `Tool "${name}" cancelled before execution.` },
            summary: `Cancelled "${name}"`,
          },
          verification: {
            verified: false,
            evidence: 'Cancelled via abort signal.',
          },
          latencyMs: Date.now() - startedAt,
          requiresApproval: false,
        };
      }
      executionSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    let outcome: ToolExecutionOutcome;
    try {
      outcome = await Promise.race([
        cap.handler(validation.sanitizedArgs, {
          ...ctx,
          signal: timeoutController.signal,
        }),
        new Promise<ToolExecutionOutcome>((_resolve, reject) => {
          timeoutController.signal.addEventListener(
            'abort',
            () => {
              reject(
                timeoutController.signal.reason instanceof Error
                  ? timeoutController.signal.reason
                  : new Error(`Tool "${name}" aborted`),
              );
            },
            { once: true },
          );
        }),
      ]);
    } catch (err) {
      const cancelled = Boolean(ctx.signal?.aborted);
      outcome = {
        ok: false,
        errorCode: cancelled ? 'CANCELLED' : 'TOOL_EXECUTION_ERROR',
        data: {
          error: err instanceof Error ? err.message : `Tool "${name}" failed.`,
        },
        summary: err instanceof Error ? err.message : `Tool "${name}" failed`,
      };
    } finally {
      clearTimeout(timer);
      executionSignal.removeEventListener('abort', onParentAbort);
    }

    // 4. Post-Execution Verification Hook
    let verification: CapabilityVerificationResult;
    if (cap.verifyResult && outcome.ok) {
      try {
        verification = await cap.verifyResult(validation.sanitizedArgs, outcome, ctx);
      } catch (err) {
        verification = {
          verified: false,
          evidence:
            err instanceof Error ? err.message : 'Verification check threw an error.',
        };
      }
    } else {
      verification = {
        verified: outcome.ok,
        evidence: outcome.ok
          ? `Tool "${name}" completed cleanly (${outcome.summary}).`
          : `Tool "${name}" reported failure (${outcome.errorCode || 'ERROR'}).`,
      };
    }

    const latencyMs = Date.now() - startedAt;
    if (outcome.ok && verification.verified && (name.startsWith('win_') || name === 'analyze_screen_multimodal')) {
      const { recordVerifiedToolObservation } = await import('../context/adapters.ts');
      recordVerifiedToolObservation(ctx.sessionId, name, outcome.data);
    }
    if (outcome.ok && verification.verified && ctx.idempotencyKey && cap.mutating) {
      await upsertIdempotencyRecord({
        key: ctx.idempotencyKey,
        capabilityName: name,
        argsHash,
        runId: ctx.runId || 'ad_hoc',
        stepId: ctx.stepId || 'step_0',
        outcomeData: structuredClone(outcome.data),
        outcomeSummary: outcome.summary,
        verificationEvidence: verification.evidence,
        mutatedStore: outcome.mutatedStore,
        rollbackHandle: outcome.rollbackHandle,
        createdAt: new Date().toISOString(),
      });
    }

    if (name.startsWith('win_')) {
      if (outcome.ok) {
        defaultServiceHealthMonitor.recordSuccess('windows_companion');
      } else if (outcome.errorCode !== 'CANCELLED') {
        const diag = diagnoseFailure({
          errorCode: outcome.errorCode,
          message: outcome.summary,
          component: 'windows_companion',
          capabilityOrService: name,
          latencyMs,
        });
        defaultServiceHealthMonitor.recordFailure('windows_companion', diag);
      }
    }

    return {
      outcome,
      verification,
      latencyMs,
      requiresApproval: false,
    };
  }
}

export function createDefaultCapabilityRegistry(): CapabilityRegistry {
  const registry = new CapabilityRegistry();
  for (const def of buildStarterCapabilities()) {
    registry.register(def);
  }
  return registry;
}

export const defaultCapabilityRegistry = createDefaultCapabilityRegistry();

export function getWindowsCompanionSpecification() {
  const activeWinCaps = defaultCapabilityRegistry
    .listAll()
    .filter((c) => c.name.startsWith('win_'));
  if (activeWinCaps.length === 0) {
    return WINDOWS_COMPANION_SPEC;
  }
  return {
    ...WINDOWS_COMPANION_SPEC,
    protocolVersion: '1.1.0',
    status: 'connected' as const,
    transport: 'Authenticated loopback REST + WebSocket bridge',
    supportedPlannedOperations: activeWinCaps.map((cap) => ({
      action: cap.name,
      description: cap.description,
      riskLevel: cap.riskLevel,
      requiresExplicitApproval: Boolean(cap.requiresApproval),
    })),
  };
}
