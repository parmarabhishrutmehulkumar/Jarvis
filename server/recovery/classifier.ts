import crypto from 'node:crypto';
import type { CapabilityRegistry } from '../agent/registry.ts';
import type {
  FailureCategory,
  RootCauseComponent,
  RootCauseDiagnosis,
} from './types.ts';

export interface FailureDiagnosisInput {
  error?: unknown;
  errorCode?: string;
  message?: string;
  statusCode?: number;
  component: RootCauseComponent;
  capabilityOrService: string;
  latencyMs?: number;
  companionConnected?: boolean;
  osSandboxAvailable?: boolean;
  priorObservations?: Array<{
    toolName: string;
    ok: boolean;
    summary: string;
    errorCode?: string;
  }>;
}

const DETERMINISTIC_PERMISSION_CODES = new Set([
  'PERMISSION_DENIED',
  'APPROVAL_REQUIRED',
  'AUTH_FAILED',
  'SENSITIVE_FIELD_BLOCKED',
  'SENSITIVE_APP_BLOCKED',
  'SCREEN_CAPTURE_DISABLED',
  'CLOUD_DISCLOSURE_DENIED',
  'CAPTCHA_OR_AUTH_CHALLENGE',
  'OVERWRITE_PROTECTION',
  'PATH_OUTSIDE_SANDBOX',
  'EMERGENCY_STOP_ACTIVE',
]);

export function diagnoseFailure(input: FailureDiagnosisInput): RootCauseDiagnosis {
  const errObj =
    input.error && typeof input.error === 'object'
      ? (input.error as {
          name?: unknown;
          code?: unknown;
          status?: unknown;
          statusCode?: unknown;
          message?: unknown;
        })
      : undefined;

  const errorCode = (
    input.errorCode ||
    (typeof errObj?.code === 'string' ? errObj.code : '') ||
    'UNKNOWN_ERROR'
  )
    .trim()
    .toUpperCase();

  const statusCode =
    typeof input.statusCode === 'number'
      ? input.statusCode
      : typeof errObj?.status === 'number'
        ? errObj.status
        : typeof errObj?.statusCode === 'number'
          ? errObj.statusCode
          : undefined;

  const rawMessage = (
    input.message ||
    (input.error instanceof Error
      ? input.error.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : '') ||
    'Operation failed without detailed error message.'
  ).trim();

  const lowerMsg = rawMessage.toLowerCase();
  const evidence: string[] = [
    `component=${input.component}`,
    `target=${input.capabilityOrService}`,
    `errorCode=${errorCode}`,
  ];
  if (statusCode !== undefined) {
    evidence.push(`statusCode=${statusCode}`);
  }
  if (typeof input.latencyMs === 'number') {
    evidence.push(`latencyMs=${input.latencyMs}`);
  }
  if (typeof input.companionConnected === 'boolean') {
    evidence.push(`companionConnected=${input.companionConnected}`);
  }
  if (typeof input.osSandboxAvailable === 'boolean') {
    evidence.push(`osSandboxAvailable=${input.osSandboxAvailable}`);
  }
  if (input.priorObservations && input.priorObservations.length > 0) {
    const recentFailCount = input.priorObservations.filter((o) => !o.ok).length;
    evidence.push(
      `priorObservations=${input.priorObservations.length} (failed=${recentFailCount})`,
    );
  }

  let category: FailureCategory = 'unknown';
  let severity: RootCauseDiagnosis['severity'] = 'medium';
  let retryable = false;
  let recoverableByFallback = false;
  let recoverableByReplan = false;
  let summary = rawMessage;
  const suggestedActions: string[] = [];

  if (
    errorCode === 'CANCELLED' ||
    errObj?.name === 'AbortError' ||
    /\b(cancelled|aborted by user)\b/i.test(lowerMsg)
  ) {
    category = 'cancelled';
    severity = 'low';
    summary = `Cancelled by user or parent abort signal: ${rawMessage}`;
    suggestedActions.push('Resume safely from saved checkpoint if intended.');
  } else if (
    errorCode === 'SANDBOX_ISOLATION_UNAVAILABLE' ||
    /os[- ]level sandbox|sandbox isolation unavailable|unverified_no_os_sandbox/i.test(
      lowerMsg,
    )
  ) {
    category = 'sandbox_unavailable';
    severity = 'high';
    summary = `Untrusted executable execution blocked (fail-closed): ${rawMessage}`;
    suggestedActions.push(
      'Prefer a declarative_workflow composed of governed CapabilityRegistry tools.',
      'Or configure and independently attest an isolated external OS sandbox runner.',
    );
  } else if (
    errorCode === 'WINDOWS_COMPANION_DISCONNECTED' ||
    (errorCode === 'CAPABILITY_UNAVAILABLE' &&
      (input.capabilityOrService.startsWith('win_') ||
        input.capabilityOrService === 'windows_companion_action' ||
        input.capabilityOrService === 'windows_companion' ||
        input.companionConnected === false)) ||
    /companion.*(disconnected|not connected|offline|unreachable)/i.test(lowerMsg)
  ) {
    category = 'companion_disconnected';
    severity = 'high';
    recoverableByReplan = false;
    summary = `Local Windows Companion bridge unavailable: ${rawMessage}`;
    suggestedActions.push(
      'Verify Windows Companion is running on Windows 11 with WINDOWS_COMPANION_SECRET configured.',
      'Re-probe companion health via /api/companion/reconnect.',
    );
  } else if (['UNDO_STATE_CHANGED', 'UNDO_BACKUP_INVALID', 'NOTHING_TO_UNDO'].includes(errorCode)) {
    category = 'capability_unavailable';
  } else if (['FOREGROUND_DENIED', 'FOREGROUND_CHANGED', 'WINDOWS_INPUT_REJECTED', 'INPUT_MODIFIER_HELD'].includes(errorCode)) {
    category = 'capability_unavailable';
    if (errorCode === 'FOREGROUND_DENIED' || errorCode === 'FOREGROUND_CHANGED') {
      suggestedActions.push('Bring the intended window to the foreground before retrying keyboard input.');
    }
  } else if (['WINDOW_NOT_FOUND', 'WINDOW_AMBIGUOUS', 'WINDOW_TARGET_CHANGED', 'UI_ELEMENT_CHANGED', 'UI_ELEMENT_NOT_FOUND', 'UI_CONTROL_CHANGED'].includes(errorCode)) {
    category = 'validation_error';
    severity = 'low';
    recoverableByReplan = true;
    suggestedActions.push('Inspect the current windows and controls to resolve the intended target.');
  } else if (['UIA_PROVIDER_ERROR', 'UIA_PATTERN_UNSUPPORTED', 'UI_CLICK_UNSUPPORTED', 'UI_TYPE_UNSUPPORTED', 'UI_SCROLL_UNSUPPORTED', 'BROWSER_TAB_UNSUPPORTED'].includes(errorCode)) {
    category = 'capability_unavailable';
  } else if (errorCode === 'WINDOWS_INTEGRITY_MISMATCH' || errorCode === 'UIA_ACCESS_DENIED') {
    category = 'auth_or_permission';
    severity = 'high';
  } else if (
    DETERMINISTIC_PERMISSION_CODES.has(errorCode) ||
    statusCode === 401 ||
    statusCode === 403 ||
    /api_key_invalid|permission denied|privacy policy|blocked app|requires.*approval/i.test(
      lowerMsg,
    )
  ) {
    category = 'auth_or_permission';
    severity = 'high';
    retryable = false;
    recoverableByFallback = false;
    recoverableByReplan = false;
    summary = `Blocked by security/permission or authorization policy (${errorCode}): ${rawMessage}`;
    suggestedActions.push(
      'Obtain explicit user approval or verify configured policy/credentials without bypassing gates.',
    );
  } else if (
    errorCode === 'RATE_LIMITED' ||
    statusCode === 429 ||
    /rate.?limit|resource_exhausted|too many requests|429/i.test(lowerMsg)
  ) {
    category = 'rate_limit';
    severity = 'medium';
    retryable = true;
    recoverableByFallback = true;
    summary = `Provider/service rate limit hit (${input.capabilityOrService}): ${rawMessage}`;
    suggestedActions.push(
      'Apply jittered exponential backoff (respecting Retry-After).',
      'Fail over to healthy secondary provider.',
    );
  } else if (
    errorCode === 'TIMEOUT' ||
    errObj?.name === 'TimeoutError' ||
    statusCode === 504 ||
    statusCode === 408 ||
    /timed out|etimedout|timeout/i.test(lowerMsg)
  ) {
    category = 'timeout';
    severity = 'medium';
    retryable = true;
    recoverableByFallback = true;
    recoverableByReplan = true;
    summary = `Operation timed out (${input.capabilityOrService}): ${rawMessage}`;
    suggestedActions.push(
      'Retry with bounded backoff or fail over to faster healthy provider/tool.',
    );
  } else if (
    errorCode === 'API_KEY_MISSING' ||
    errorCode === 'PROVIDER_UNAVAILABLE' ||
    errorCode === 'CIRCUIT_OPEN' ||
    errorCode === 'NO_PROVIDER_AVAILABLE' ||
    statusCode === 503
  ) {
    category = 'provider_unavailable';
    severity = 'high';
    retryable = errorCode !== 'API_KEY_MISSING' && errorCode !== 'CIRCUIT_OPEN';
    recoverableByFallback = true;
    summary = `Service/provider unavailable (${input.capabilityOrService}): ${rawMessage}`;
    suggestedActions.push(
      'Route traffic to healthy fallback provider or wait for circuit breaker half-open probe.',
    );
  } else if (
    errorCode === 'UPSTREAM_TRANSIENT' ||
    errorCode === 'GROQ_STREAM_ERROR' ||
    (statusCode !== undefined && statusCode >= 500) ||
    /econnreset|econnrefused|enotfound|fetch failed|network|socket hang up|502|503/i.test(
      lowerMsg,
    )
  ) {
    category = 'transient_network';
    severity = 'medium';
    retryable = true;
    recoverableByFallback = true;
    recoverableByReplan = true;
    summary = `Transient network/upstream failure (${input.capabilityOrService}): ${rawMessage}`;
    suggestedActions.push(
      'Retry safely with idempotency guard and exponential backoff.',
      'Fail over or substitute alternative capability if repeated.',
    );
  } else if (
    errorCode === 'INVALID_ARGUMENTS' ||
    errorCode === 'UNKNOWN_TOOL' ||
    statusCode === 400
  ) {
    category = 'validation_error';
    severity = 'low';
    retryable = false;
    recoverableByReplan = errorCode === 'INVALID_ARGUMENTS';
    summary = `Schema/argument validation error (${input.capabilityOrService}): ${rawMessage}`;
    suggestedActions.push(
      'Replan with corrected arguments grounded in prior observations.',
    );
  } else if (
    errorCode === 'SKILL_NOT_ACTIVE' ||
    errorCode === 'WORKFLOW_STEP_FAILED' ||
    errorCode === 'VERIFICATION_FAILED' ||
    errorCode === 'APPROVAL_INTEGRITY_MISMATCH' ||
    input.capabilityOrService.startsWith('wf_') ||
    input.component === 'dynamic_skill'
  ) {
    category = 'skill_defect';
    severity = 'medium';
    retryable = false;
    recoverableByReplan = true;
    summary = `Dynamic skill or verification defect (${input.capabilityOrService}): ${rawMessage}`;
    suggestedActions.push(
      'Fall back to direct registered capabilities or stage a controlled skill repair for user approval.',
    );
  } else if (
    errorCode === 'CAPABILITY_UNAVAILABLE' ||
    /unavailable|not available/i.test(lowerMsg)
  ) {
    category = 'capability_unavailable';
    severity = 'medium';
    retryable = false;
    recoverableByReplan = true;
    summary = `Capability unavailable (${input.capabilityOrService}): ${rawMessage}`;
    suggestedActions.push(
      'Check for alternative registered capability or analyze capability gap.',
    );
  } else if (/dependency|module_not_found|missing package/i.test(lowerMsg)) {
    category = 'dependency_missing';
    severity = 'high';
    summary = `Missing runtime dependency (${input.capabilityOrService}): ${rawMessage}`;
    suggestedActions.push('Verify installed packages and capability requirements.');
  } else {
    category = 'unknown';
    severity = 'medium';
    retryable = true;
    recoverableByFallback = true;
    recoverableByReplan = true;
    suggestedActions.push('Attempt bounded recovery and record diagnostic evidence.');
  }

  return {
    id: crypto.randomUUID(),
    category,
    severity,
    retryable,
    recoverableByFallback,
    recoverableByReplan,
    component: input.component,
    capabilityOrService: input.capabilityOrService,
    errorCode,
    summary,
    evidence,
    suggestedActions,
    diagnosedAt: new Date().toISOString(),
  };
}

export interface AlternativeCapabilityCandidate {
  toolName: string;
  args: Record<string, unknown>;
  rationale: string;
}

/**
 * Selects a deterministic safe alternative registered tool when a primary tool fails
 * non-terminally. Never selects an alternative that bypasses policy, privacy,
 * approval gates, or companion disconnect boundaries.
 */
export function selectAlternativeCapability(params: {
  failedToolName: string;
  failedArgs: Record<string, unknown>;
  objective: string;
  diagnosis: RootCauseDiagnosis;
  registry: CapabilityRegistry;
  attemptedTools: Set<string>;
}): AlternativeCapabilityCandidate | null {
  const { failedToolName, failedArgs, diagnosis, registry, attemptedTools } = params;

  // Never try to work around permission/auth/privacy blocks, sandbox blocks, or cancellations
  if (
    diagnosis.category === 'auth_or_permission' ||
    diagnosis.category === 'sandbox_unavailable' ||
    diagnosis.category === 'cancelled'
  ) {
    return null;
  }

  const isCallable = (name: string): boolean => {
    if (name === failedToolName || attemptedTools.has(name)) return false;
    const cap = registry.get(name);
    if (!cap) return false;
    return registry.getAvailability(cap) === 'available';
  };

  // 1. Web research <-> Windows Playwright search fallback
  if (failedToolName === 'web_research' && isCallable('win_browser_search')) {
    const q =
      typeof failedArgs.query === 'string' && failedArgs.query.trim()
        ? failedArgs.query.trim()
        : params.objective.slice(0, 160);
    return {
      toolName: 'win_browser_search',
      args: { query: q },
      rationale: 'Fell back from web_research to live Windows Playwright browser search.',
    };
  }

  if (failedToolName === 'win_browser_search' && isCallable('web_research')) {
    const q =
      typeof failedArgs.query === 'string' && failedArgs.query.trim()
        ? failedArgs.query.trim()
        : params.objective.slice(0, 160);
    return {
      toolName: 'web_research',
      args: { query: q },
      rationale: 'Fell back from win_browser_search to server-side web_research.',
    };
  }

  // 2. Document export fallback (.md -> .txt or generate_document <-> create_note if explicitly archival)
  if (
    failedToolName === 'generate_document' &&
    isCallable('create_note')
  ) {
    const title =
      typeof failedArgs.title === 'string' && failedArgs.title.trim()
        ? failedArgs.title.trim()
        : 'Recovered Execution Note';
    const content =
      typeof failedArgs.content === 'string' && failedArgs.content.trim()
        ? failedArgs.content.trim()
        : params.objective;
    return {
      toolName: 'create_note',
      args: { title, content, tags: ['recovered'] },
      rationale: 'Persisted brief as workspace note after document generator failed.',
    };
  }

  // 3. UI inspection fallback: if multimodal screen understanding failed due to provider/network,
  // try structured UIA environment observation (read-only, respects companion connection)
  if (
    failedToolName === 'analyze_screen_multimodal' &&
    isCallable('win_observe_environment') &&
    diagnosis.category !== 'companion_disconnected'
  ) {
    return {
      toolName: 'win_observe_environment',
      args: { includeUiTree: true, includeOcr: true },
      rationale:
        'Fell back from cloud multimodal vision to local structured UIA + OCR observation.',
    };
  }

  // 4. Local Windows OCR fallback to structured UIA tree
  if (
    failedToolName === 'win_local_ocr' &&
    isCallable('win_observe_environment')
  ) {
    return {
      toolName: 'win_observe_environment',
      args: { includeUiTree: true, includeOcr: false },
      rationale: 'Fell back from local OCR to structured Windows UI Automation tree.',
    };
  }

  return null;
}
