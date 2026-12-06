import crypto from 'node:crypto';
import { CapabilityRegistry } from '../agent/registry.ts';
import { validateToolArguments } from '../agent/permissions.ts';
import type { CapabilityDefinition, ToolExecutionOutcome } from '../agent/types.ts';
import type {
  DynamicSkillRecord,
  SandboxAvailabilityProbe,
  SkillTestCaseResult,
  SkillTestCaseSpec,
  SkillTestEvidence,
  SkillValidationReport,
} from './types.ts';

const ALLOWED_OS_ISOLATION_MECHANISMS = new Set([
  'windows_appcontainer_jobobject',
  'linux_seccomp_nsjail',
  'firecracker_microvm',
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const ATTESTATION_TTL_MS = 60_000;

interface RuntimeSandboxAttestation {
  endpoint: string;
  isolationMechanism: string;
  runnerVersion: string;
  noNetworkAccess: boolean;
  noHostFilesystemWrite: boolean;
  noEnvInheritance: boolean;
  attestedAtMs: number;
  expiresAtMs: number;
}

let cachedRuntimeAttestation: RuntimeSandboxAttestation | null = null;

export function resetSandboxAttestationCacheForTests(): void {
  cachedRuntimeAttestation = null;
}

export function validateLoopbackSandboxEndpoint(rawUrl: string): {
  valid: boolean;
  normalizedUrl?: string;
  reason?: string;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, reason: 'PROJECT_X_SANDBOX_ENDPOINT is empty.' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        valid: false,
        reason: `Unsupported sandbox endpoint protocol "${parsed.protocol}".`,
      };
    }
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return {
        valid: false,
        reason: `Sandbox endpoint "${parsed.hostname}" is non-loopback and blocked by SSRF policy.`,
      };
    }
    return {
      valid: true,
      normalizedUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`,
    };
  } catch {
    return { valid: false, reason: 'Invalid PROJECT_X_SANDBOX_ENDPOINT URL format.' };
  }
}

export function signSandboxAttestationPayload(params: {
  secret: string;
  nonce: string;
  isolationMechanism: string;
  noNetworkAccess: boolean;
  noHostFilesystemWrite: boolean;
  noEnvInheritance: boolean;
  runnerVersion: string;
}): string {
  const canonical = [
    params.nonce,
    params.isolationMechanism,
    String(params.noNetworkAccess),
    String(params.noHostFilesystemWrite),
    String(params.noEnvInheritance),
    params.runnerVersion,
  ].join('|');
  return crypto.createHmac('sha256', params.secret).update(canonical).digest('hex');
}

function isCachedAttestationCurrentlyValid(nowMs = Date.now()): boolean {
  if (!cachedRuntimeAttestation) return false;
  if (nowMs >= cachedRuntimeAttestation.expiresAtMs) {
    cachedRuntimeAttestation = null;
    return false;
  }
  const secret = process.env.PROJECT_X_SANDBOX_ATTESTATION_SECRET?.trim() || '';
  if (secret.length < 16) {
    cachedRuntimeAttestation = null;
    return false;
  }
  const endpointRaw = process.env.PROJECT_X_SANDBOX_ENDPOINT?.trim() || '';
  const epCheck = validateLoopbackSandboxEndpoint(endpointRaw);
  if (!epCheck.valid || epCheck.normalizedUrl !== cachedRuntimeAttestation.endpoint) {
    cachedRuntimeAttestation = null;
    return false;
  }
  if (!ALLOWED_OS_ISOLATION_MECHANISMS.has(cachedRuntimeAttestation.isolationMechanism)) {
    cachedRuntimeAttestation = null;
    return false;
  }
  return (
    cachedRuntimeAttestation.noNetworkAccess &&
    cachedRuntimeAttestation.noHostFilesystemWrite &&
    cachedRuntimeAttestation.noEnvInheritance
  );
}

/**
 * Synchronous fail-closed sandbox probe.
 *
 * CRITICAL SECURITY RULE:
 * Setting PROJECT_X_VERIFIED_OS_SANDBOX=true (even alongside PROJECT_X_SANDBOX_ENDPOINT)
 * NEVER authorizes executable_code skills on its own. Independent cryptographic
 * runtime attestation (verifyOsSandboxRuntime) proving genuine OS-level isolation
 * must succeed and remain within its bounded TTL.
 */
export function probeSandboxAvailability(): SandboxAvailabilityProbe {
  if (isCachedAttestationCurrentlyValid() && cachedRuntimeAttestation) {
    return {
      osSandboxAvailable: true,
      declarativeWorkflowIsolationAvailable: true,
      environment: `verified_${cachedRuntimeAttestation.isolationMechanism}`,
      reason: `Independent runtime OS-sandbox attestation verified (${cachedRuntimeAttestation.isolationMechanism} v${cachedRuntimeAttestation.runnerVersion}).`,
      verificationMethod: 'cryptographic_runtime_attestation',
      isolationMechanism: cachedRuntimeAttestation.isolationMechanism,
      attestedAt: new Date(cachedRuntimeAttestation.attestedAtMs).toISOString(),
    };
  }

  const envFlagSet = process.env.PROJECT_X_VERIFIED_OS_SANDBOX === 'true';
  return {
    osSandboxAvailable: false,
    declarativeWorkflowIsolationAvailable: true,
    environment:
      process.platform === 'win32'
        ? 'windows_host_unverified_os_sandbox'
        : 'hosted_node_no_os_sandbox',
    reason: envFlagSet
      ? 'PROJECT_X_VERIFIED_OS_SANDBOX=true was ignored because independent runtime OS-level sandbox attestation has not passed. Executable code skills remain blocked (fail-closed).'
      : 'No verified OS-level sandbox (Windows AppContainer / JobObject / Linux seccomp+nsjail / microVM) is attested. Declarative workflows run strictly via registered CapabilityRegistry governance without arbitrary code execution.',
    verificationMethod: 'none',
    isolationMechanism: null,
    attestedAt: null,
  };
}

/**
 * Actively challenges a loopback external OS sandbox runner to cryptographically attest
 * genuine OS-level isolation guarantees before authorizing executable_code execution.
 */
export async function verifyOsSandboxRuntime(opts?: {
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<SandboxAvailabilityProbe> {
  const nowMs = opts?.nowMs ?? Date.now();
  const fetchFn = opts?.fetchImpl ?? fetch;

  const endpointRaw = process.env.PROJECT_X_SANDBOX_ENDPOINT?.trim() || '';
  const secret = process.env.PROJECT_X_SANDBOX_ATTESTATION_SECRET?.trim() || '';

  const endpointCheck = validateLoopbackSandboxEndpoint(endpointRaw);
  if (!endpointCheck.valid || !endpointCheck.normalizedUrl) {
    cachedRuntimeAttestation = null;
    return {
      ...probeSandboxAvailability(),
      reason:
        endpointCheck.reason ||
        'No valid loopback OS sandbox endpoint is configured; fail-closed.',
    };
  }

  if (secret.length < 16) {
    cachedRuntimeAttestation = null;
    return {
      ...probeSandboxAvailability(),
      reason:
        'PROJECT_X_SANDBOX_ATTESTATION_SECRET (>= 16 chars) is required for independent runtime sandbox attestation.',
    };
  }

  const nonce = crypto.randomBytes(24).toString('hex');
  try {
    const resp = await fetchFn(`${endpointCheck.normalizedUrl}/v1/sandbox/attest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
      signal: AbortSignal.timeout(3000),
    });
    if (!resp.ok) {
      cachedRuntimeAttestation = null;
      return {
        ...probeSandboxAvailability(),
        reason: `External sandbox attestation endpoint returned HTTP ${resp.status}; failing closed.`,
      };
    }

    const body = (await resp.json()) as {
      ok?: unknown;
      nonce?: unknown;
      isolationMechanism?: unknown;
      runnerVersion?: unknown;
      noNetworkAccess?: unknown;
      noHostFilesystemWrite?: unknown;
      noEnvInheritance?: unknown;
      signature?: unknown;
    };

    const isolationMechanism =
      typeof body.isolationMechanism === 'string' ? body.isolationMechanism.trim() : '';
    const runnerVersion =
      typeof body.runnerVersion === 'string' && body.runnerVersion.trim()
        ? body.runnerVersion.trim()
        : '1.0.0';
    const noNetworkAccess = body.noNetworkAccess === true;
    const noHostFilesystemWrite = body.noHostFilesystemWrite === true;
    const noEnvInheritance = body.noEnvInheritance === true;
    const signature = typeof body.signature === 'string' ? body.signature.trim() : '';

    if (body.ok !== true || body.nonce !== nonce) {
      cachedRuntimeAttestation = null;
      return {
        ...probeSandboxAvailability(),
        reason: 'Sandbox attestation challenge nonce mismatch; failing closed.',
      };
    }

    if (!ALLOWED_OS_ISOLATION_MECHANISMS.has(isolationMechanism)) {
      cachedRuntimeAttestation = null;
      return {
        ...probeSandboxAvailability(),
        reason: `Sandbox reported unsupported or non-OS isolation mechanism "${isolationMechanism || 'none'}"; failing closed.`,
      };
    }

    if (!noNetworkAccess || !noHostFilesystemWrite || !noEnvInheritance) {
      cachedRuntimeAttestation = null;
      return {
        ...probeSandboxAvailability(),
        reason:
          'Sandbox failed strict confinement attestation (requires noNetworkAccess, noHostFilesystemWrite, and noEnvInheritance).',
      };
    }

    const expectedSig = signSandboxAttestationPayload({
      secret,
      nonce,
      isolationMechanism,
      noNetworkAccess,
      noHostFilesystemWrite,
      noEnvInheritance,
      runnerVersion,
    });

    const sigBuf = Buffer.from(signature, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      cachedRuntimeAttestation = null;
      return {
        ...probeSandboxAvailability(),
        reason: 'Sandbox HMAC attestation signature verification failed; failing closed.',
      };
    }

    cachedRuntimeAttestation = {
      endpoint: endpointCheck.normalizedUrl,
      isolationMechanism,
      runnerVersion,
      noNetworkAccess,
      noHostFilesystemWrite,
      noEnvInheritance,
      attestedAtMs: nowMs,
      expiresAtMs: nowMs + ATTESTATION_TTL_MS,
    };

    return probeSandboxAvailability();
  } catch (err) {
    cachedRuntimeAttestation = null;
    return {
      ...probeSandboxAvailability(),
      reason: `Independent OS sandbox probe failed (${err instanceof Error ? err.message : 'unreachable'}); failing closed.`,
    };
  }
}

export async function executeCodeSkillInVerifiedSandbox(params: {
  skill: DynamicSkillRecord;
  inputArgs: Record<string, unknown>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<ToolExecutionOutcome> {
  if (params.skill.implementation.type !== 'executable_code') {
    return {
      ok: false,
      errorCode: 'INVALID_SKILL_TYPE',
      data: { error: 'Not an executable_code skill.' },
      summary: 'Expected executable_code skill.',
    };
  }

  let probe = probeSandboxAvailability();
  if (!probe.osSandboxAvailable) {
    probe = await verifyOsSandboxRuntime({ fetchImpl: params.fetchImpl });
  }
  if (!probe.osSandboxAvailable || !cachedRuntimeAttestation) {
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

  const secret = process.env.PROJECT_X_SANDBOX_ATTESTATION_SECRET?.trim() || '';
  const fetchFn = params.fetchImpl ?? fetch;
  try {
    const resp = await fetchFn(`${cachedRuntimeAttestation.endpoint}/v1/sandbox/execute`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sandbox-Attestation-Secret': secret,
      },
      body: JSON.stringify({
        skillId: params.skill.skillId,
        version: params.skill.version,
        contentHash: params.skill.contentHash,
        language: params.skill.implementation.language,
        entrypoint: params.skill.implementation.entrypoint,
        sourceCode: params.skill.implementation.sourceCode,
        args: params.inputArgs,
      }),
      signal: params.signal ?? AbortSignal.timeout(10_000),
    });

    const json = (await resp.json().catch(() => ({}))) as {
      ok?: unknown;
      data?: Record<string, unknown>;
      summary?: unknown;
      error?: unknown;
      errorCode?: unknown;
    };

    if (!resp.ok || json.ok !== true) {
      return {
        ok: false,
        errorCode:
          typeof json.errorCode === 'string'
            ? json.errorCode
            : 'SANDBOX_EXECUTION_FAILED',
        data: { error: json.error || `Sandbox HTTP ${resp.status}` },
        summary:
          typeof json.summary === 'string'
            ? json.summary
            : typeof json.error === 'string'
              ? json.error
              : `External sandbox execution failed (${resp.status}).`,
      };
    }

    return {
      ok: true,
      data: {
        ...(json.data ?? {}),
        isolationMechanism: cachedRuntimeAttestation.isolationMechanism,
      },
      summary:
        typeof json.summary === 'string'
          ? json.summary
          : `Executed ${params.skill.skillId} inside verified ${cachedRuntimeAttestation.isolationMechanism}.`,
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'SANDBOX_EXECUTION_FAILED',
      data: {
        error: err instanceof Error ? err.message : 'External sandbox request failed.',
      },
      summary: err instanceof Error ? err.message : 'External sandbox request failed.',
    };
  }
}

function buildIsolatedStubRegistry(sourceRegistry: CapabilityRegistry): CapabilityRegistry {
  const stubRegistry = new CapabilityRegistry();
  for (const cap of sourceRegistry.listAll()) {
    const stubDef: CapabilityDefinition = {
      ...cap,
      availability: 'available',
      timeoutMs: Math.min(cap.timeoutMs || 5000, 5000),
      requiresApproval: undefined,
      handler: async (args) => {
        // Non-destructive deterministic dry-run stub that never touches production stores or network
        const mockData: Record<string, unknown> = {
          dryRun: true,
          capability: cap.name,
          receivedArgs: args,
          result:
            cap.name === 'calculate_expression'
              ? 42
              : `stub-result-for-${cap.name}`,
          path:
            typeof args.path === 'string'
              ? args.path
              : `stub://${cap.name}/output`,
          documentId: 'stub-doc-001',
          filename:
            typeof args.filename === 'string'
              ? args.filename
              : 'stub-report.md',
          downloadUrl: '/api/documents/stub-doc-001/download',
          item: {
            id: 'stub-item-001',
            title:
              typeof args.title === 'string'
                ? args.title
                : `Stub ${cap.name}`,
          },
        };
        return {
          ok: true,
          data: mockData,
          summary: `[Isolated Dry-Run] ${cap.name} simulated cleanly`,
        };
      },
      verifyResult: async (_args, outcome) => ({
        verified: outcome.ok,
        evidence: `[Isolated Dry-Run Verified] ${outcome.summary}`,
      }),
      rollback: cap.rollback
        ? async () => ({ ok: true, summary: `[Isolated Dry-Run] Rollback verified for ${cap.name}` })
        : undefined,
    };
    stubRegistry.register(stubDef);
  }
  return stubRegistry;
}

export function resolveWorkflowTemplate(
  rawArgs: Record<string, unknown>,
  workflowInput: Record<string, unknown>,
  completedStepOutputs: Map<string, { summary: string; data: Record<string, unknown> }>,
): Record<string, unknown> {
  const resolveVal = (val: unknown): unknown => {
    if (typeof val === 'string') {
      return val.replace(/\{\{([^}]+)\}\}/g, (match, expr: string) => {
        const parts = expr.trim().split('.');
        if (parts[0] === 'input') {
          const v = workflowInput[parts[1]];
          if (v === undefined) return '';
          return typeof v === 'string' ? v : JSON.stringify(v);
        }
        const ref = completedStepOutputs.get(parts[0]);
        if (!ref) return match;
        if (parts[1] === 'summary') return ref.summary;
        let cursor: unknown = ref.data;
        for (let i = 1; i < parts.length; i++) {
          if (cursor && typeof cursor === 'object') {
            cursor = (cursor as Record<string, unknown>)[parts[i]];
          } else {
            cursor = undefined;
            break;
          }
        }
        if (cursor === undefined) return ref.summary;
        return typeof cursor === 'string' ? cursor : JSON.stringify(cursor);
      });
    }
    if (Array.isArray(val)) return val.map(resolveVal);
    if (val && typeof val === 'object') {
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        obj[k] = resolveVal(v);
      }
      return obj;
    }
    return val;
  };
  return resolveVal(rawArgs) as Record<string, unknown>;
}

export async function executeDeclarativeWorkflowSteps(params: {
  skill: Pick<DynamicSkillRecord, 'skillId' | 'manifest' | 'implementation'>;
  inputArgs: Record<string, unknown>;
  registry: CapabilityRegistry;
  sessionId: string;
  runId?: string;
  approvalGranted?: boolean;
  signal?: AbortSignal;
}): Promise<ToolExecutionOutcome> {
  const { skill, inputArgs, registry } = params;
  if (skill.implementation.type !== 'declarative_workflow') {
    return {
      ok: false,
      errorCode: 'SANDBOX_ISOLATION_UNAVAILABLE',
      data: { error: 'Executable generated code requires attested OS sandbox isolation.' },
      summary: 'Executable skill cannot run inside privileged Node process.',
    };
  }

  const argCheck = validateToolArguments(skill.manifest.inputSchema, inputArgs);
  if (!argCheck.valid) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGUMENTS',
      data: { errors: argCheck.errors },
      summary: `Workflow "${skill.skillId}" argument validation failed: ${argCheck.errors.join(' ')}`,
    };
  }

  const completed = new Map<string, { summary: string; data: Record<string, unknown> }>();
  const stepResults: Array<{
    stepId: string;
    capability: string;
    ok: boolean;
    summary: string;
  }> = [];

  for (const step of skill.implementation.steps) {
    if (params.signal?.aborted) {
      return {
        ok: false,
        errorCode: 'CANCELLED',
        data: { stepResults },
        summary: `Workflow "${skill.skillId}" cancelled.`,
      };
    }

    const resolvedArgs = resolveWorkflowTemplate(
      step.argsTemplate,
      argCheck.sanitizedArgs,
      completed,
    );

    const governed = await registry.executeWithGovernance(
      step.capabilityName,
      resolvedArgs,
      {
        sessionId: params.sessionId,
        runId: params.runId,
        initiator: params.approvalGranted ? 'direct_user' : 'agent_orchestrator',
        signal: params.signal,
        approvalGranted: params.approvalGranted,
      },
    );

    if (governed.requiresApproval) {
      return {
        ok: false,
        errorCode: 'APPROVAL_REQUIRED',
        data: {
          requiresApproval: true,
          stepId: step.stepId,
          capabilityName: step.capabilityName,
          reason: governed.approvalReason,
        },
        summary: governed.approvalReason || governed.outcome.summary,
      };
    }

    stepResults.push({
      stepId: step.stepId,
      capability: step.capabilityName,
      ok: governed.outcome.ok,
      summary: governed.outcome.summary,
    });

    if (!governed.outcome.ok) {
      if (step.onError === 'continue') {
        completed.set(step.stepId, {
          summary: governed.outcome.summary,
          data: governed.outcome.data,
        });
        continue;
      }
      return {
        ok: false,
        errorCode: governed.outcome.errorCode || 'WORKFLOW_STEP_FAILED',
        data: { failedStep: step.stepId, stepResults, error: governed.outcome.summary },
        summary: `Workflow "${skill.skillId}" failed at step "${step.stepId}" (${step.capabilityName}): ${governed.outcome.summary}`,
      };
    }

    if (
      step.verifyContains &&
      !governed.outcome.summary.toLowerCase().includes(step.verifyContains.toLowerCase()) &&
      !JSON.stringify(governed.outcome.data)
        .toLowerCase()
        .includes(step.verifyContains.toLowerCase())
    ) {
      return {
        ok: false,
        errorCode: 'VERIFICATION_FAILED',
        data: { failedStep: step.stepId, stepResults },
        summary: `Workflow "${skill.skillId}" step "${step.stepId}" verification failed (missing "${step.verifyContains}").`,
      };
    }

    completed.set(step.stepId, {
      summary: governed.outcome.summary,
      data: governed.outcome.data,
    });
  }

  const lastStep = skill.implementation.steps[skill.implementation.steps.length - 1];
  const lastOut = lastStep ? completed.get(lastStep.stepId) : undefined;

  return {
    ok: true,
    data: {
      skillId: skill.skillId,
      version: skill.manifest.version,
      stepsExecuted: stepResults.length,
      stepResults,
      finalStepData: lastOut?.data ?? {},
      result: lastOut?.summary ?? `${stepResults.length} workflow steps verified.`,
    },
    summary: `Workflow "${skill.manifest.name}" completed (${stepResults.length}/${skill.implementation.steps.length} steps verified).`,
  };
}

export async function runIsolatedSkillTests(params: {
  skill: DynamicSkillRecord;
  validation: SkillValidationReport;
  registry: CapabilityRegistry;
}): Promise<SkillTestEvidence> {
  const { skill, validation, registry } = params;
  const executedAt = new Date().toISOString();
  let probe = probeSandboxAvailability();

  const tests: SkillTestCaseSpec[] =
    skill.tests.length > 0
      ? skill.tests
      : [
          {
            id: 'smoke-default',
            description: 'Validate workflow input schema and isolated dry-run step execution.',
            input: Object.fromEntries(
              (skill.manifest.inputSchema.required ?? []).map((k) => {
                const prop = skill.manifest.inputSchema.properties[k];
                if (prop?.type === 'number') return [k, 10];
                if (prop?.type === 'boolean') return [k, true];
                return [k, prop?.enum?.[0] ?? 'sample-test-value'];
              }),
            ),
            expectedOk: true,
          },
        ];

  if (!validation.valid) {
    return {
      executedAt,
      sandboxEnvironment: 'validation_gate_rejected',
      sandboxAvailable: false,
      sandboxStatus: 'failed_sandbox',
      passed: false,
      totalTests: tests.length,
      passedTests: 0,
      cases: tests.map((t) => ({
        id: t.id,
        description: t.description,
        passed: false,
        executedInSandbox: false,
        outputSummary: 'Skipped due to validation failure.',
        error: validation.summary,
      })),
      summary: `Isolated tests aborted because validation failed: ${validation.summary}`,
    };
  }

  // Executable code MUST NEVER run inside main Node server without verified OS sandbox isolation
  if (skill.implementation.type === 'executable_code') {
    if (!probe.osSandboxAvailable) {
      probe = await verifyOsSandboxRuntime();
    }
    if (!probe.osSandboxAvailable) {
      return {
        executedAt,
        sandboxEnvironment: probe.environment,
        sandboxAvailable: false,
        sandboxStatus: 'unavailable_awaiting_local_verification',
        passed: false,
        totalTests: tests.length,
        passedTests: 0,
        cases: tests.map((t) => ({
          id: t.id,
          description: t.description,
          passed: false,
          executedInSandbox: false,
          outputSummary:
            'Not executed: independent runtime OS-level sandbox attestation is unavailable; fail-closed.',
        })),
        summary: probe.reason,
      };
    }

    const codeResults: SkillTestCaseResult[] = [];
    for (const tc of tests) {
      const out = await executeCodeSkillInVerifiedSandbox({
        skill,
        inputArgs: tc.input,
      });
      const keysOk =
        !tc.expectedOutputKeys ||
        tc.expectedOutputKeys.every((k) => k in out.data);
      const passed = out.ok === tc.expectedOk && keysOk;
      codeResults.push({
        id: tc.id,
        description: tc.description,
        passed,
        executedInSandbox: out.errorCode !== 'SANDBOX_ISOLATION_UNAVAILABLE',
        outputSummary: out.summary,
        error: passed ? undefined : out.errorCode || 'TEST_ASSERTION_FAILED',
      });
    }

    const passedCount = codeResults.filter((c) => c.passed).length;
    const allPassed = passedCount === codeResults.length;
    return {
      executedAt,
      sandboxEnvironment: probe.environment,
      sandboxAvailable: true,
      sandboxStatus: allPassed ? 'verified_declarative_isolation' : 'failed_sandbox',
      passed: allPassed,
      totalTests: codeResults.length,
      passedTests: passedCount,
      cases: codeResults,
      summary: allPassed
        ? `Passed ${passedCount}/${codeResults.length} verified OS-sandbox tests (${probe.isolationMechanism}).`
        : `Failed ${codeResults.length - passedCount}/${codeResults.length} verified OS-sandbox tests.`,
    };
  }

  // Declarative workflows execute cleanly inside a cloned stub CapabilityRegistry
  const stubRegistry = buildIsolatedStubRegistry(registry);
  const caseResults: SkillTestCaseResult[] = [];

  for (const tc of tests) {
    const out = await executeDeclarativeWorkflowSteps({
      skill,
      inputArgs: tc.input,
      registry: stubRegistry,
      sessionId: 'isolated-skill-test-sandbox',
      approvalGranted: true,
    });
    const keysOk =
      !tc.expectedOutputKeys ||
      tc.expectedOutputKeys.every((k) => k in out.data);
    const passed = out.ok === tc.expectedOk && keysOk;
    caseResults.push({
      id: tc.id,
      description: tc.description,
      passed,
      executedInSandbox: true,
      outputSummary: out.summary,
      error: passed ? undefined : out.errorCode || 'TEST_ASSERTION_FAILED',
    });
  }

  const passedTests = caseResults.filter((c) => c.passed).length;
  const allPassed = passedTests === caseResults.length;

  return {
    executedAt,
    sandboxEnvironment: 'isolated_stub_capability_registry',
    sandboxAvailable: true,
    sandboxStatus: allPassed ? 'verified_declarative_isolation' : 'failed_sandbox',
    passed: allPassed,
    totalTests: caseResults.length,
    passedTests,
    cases: caseResults,
    summary: allPassed
      ? `Passed ${passedTests}/${caseResults.length} isolated dry-run workflow tests.`
      : `Failed ${caseResults.length - passedTests}/${caseResults.length} isolated dry-run workflow tests.`,
  };
}
