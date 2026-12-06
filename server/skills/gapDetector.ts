import crypto from 'node:crypto';
import type { CapabilityRegistry } from '../agent/registry.ts';
import { detectPromptInjectionSignals } from '../agent/permissions.ts';
import { defaultCompanionClient } from '../companion/client.ts';
import type { CapabilityGapCategory, CapabilityGapReport } from './types.ts';

export interface GapAnalysisInput {
  objective: string;
  sessionId?: string;
  runId?: string;
  failureErrorCode?: string;
  failureMessage?: string;
  untrustedSource?: boolean;
  registry: CapabilityRegistry;
}

interface CapabilityHintRule {
  capability: string;
  requiresWindowsCompanion?: boolean;
  patterns: RegExp[];
}

const CAPABILITY_HINTS: CapabilityHintRule[] = [
  {
    capability: 'win_create_folder',
    requiresWindowsCompanion: true,
    patterns: [/\b(create|make)\s+(?:a\s+|new\s+)?folder\b/i, /\bmkdir\b/i],
  },
  {
    capability: 'win_list_folder',
    requiresWindowsCompanion: true,
    patterns: [/\b(list|show)\s+(?:files|contents)\s+(?:in|of)\s+(?:desktop|documents|downloads)\b/i],
  },
  {
    capability: 'win_search_files',
    requiresWindowsCompanion: true,
    patterns: [/\b(search|find)\s+(?:my\s+)?files\b/i],
  },
  {
    capability: 'win_launch_app',
    requiresWindowsCompanion: true,
    patterns: [/\b(open|launch|start)\s+(?:notepad|chrome|edge|firefox|explorer|vscode|calculator)\b/i],
  },
  {
    capability: 'win_observe_environment',
    requiresWindowsCompanion: true,
    patterns: [/\b(active window|open windows|ui tree|what(?:'s| is) on my screen)\b/i],
  },
  {
    capability: 'win_ocr_screen',
    requiresWindowsCompanion: true,
    patterns: [/\b(ocr|read text from screen)\b/i],
  },
  {
    capability: 'win_browser_navigate',
    requiresWindowsCompanion: true,
    patterns: [/\b(browser navigate|open url|browse to)\b/i],
  },
  {
    capability: 'win_write_file',
    requiresWindowsCompanion: true,
    patterns: [/\b(write|save)\s+(?:a\s+)?(docx|xlsx|report)\s+(?:on|to)\s+(?:desktop|documents|downloads)\b/i],
  },
  {
    capability: 'generate_document',
    patterns: [/\b(generate|create|export)\s+(?:a\s+)?(document|markdown|csv|json|report|brief)\b/i],
  },
  {
    capability: 'web_research',
    patterns: [/\b(web search|search online|look up online|research online)\b/i],
  },
  {
    capability: 'calculate_expression',
    patterns: [/\b(calculate|compute|evaluate|math)\b/i],
  },
  {
    capability: 'create_task',
    patterns: [/\b(create|add)\s+(?:a\s+)?task\b/i],
  },
  {
    capability: 'create_note',
    patterns: [/\b(create|save|write)\s+(?:a\s+)?note\b/i],
  },
  {
    capability: 'process_uploaded_file',
    patterns: [/\b(uploaded file|analyze file|process file)\b/i],
  },
];

const UNSUPPORTED_ENV_PATTERNS = [
  /\b(ios shortcut|macos applescript|android root|flash bios|kernel driver|raw pci|gpio pin)\b/i,
];

const MISSING_DEP_PATTERNS = [
  /TESSERACT_NOT_INSTALLED/i,
  /PLAYWRIGHT_MISSING/i,
  /MODULE_NOT_FOUND/i,
  /DEPENDENCY_MISSING/i,
  /\bno module named\b/i,
];

const PERMISSION_ERROR_CODES = new Set([
  'PERMISSION_DENIED',
  'SCREEN_CAPTURE_DISABLED',
  'CLOUD_DISCLOSURE_DENIED',
  'SENSITIVE_APP_BLOCKED',
  'SENSITIVE_FIELD_BLOCKED',
  'EMERGENCY_STOP_ACTIVE',
  'APPROVAL_REQUIRED',
]);

const ARGUMENT_ERROR_CODES = new Set([
  'INVALID_ARGUMENTS',
  'PATH_OUTSIDE_SANDBOX',
  'OVERWRITE_PROTECTION',
]);

const TRANSIENT_ERROR_CODES = new Set([
  'RATE_LIMITED',
  'TIMEOUT',
  'UPSTREAM_TRANSIENT',
  'NETWORK_ERROR',
]);

export function findMatchingExistingCapabilities(
  objective: string,
  registry: CapabilityRegistry,
): { matchedNames: string[]; requiresWindowsCompanion: boolean } {
  const matchedNames = new Set<string>();
  let requiresWindowsCompanion = false;

  for (const rule of CAPABILITY_HINTS) {
    if (rule.patterns.some((re) => re.test(objective))) {
      if (rule.requiresWindowsCompanion) {
        requiresWindowsCompanion = true;
      }
      if (registry.get(rule.capability)) {
        matchedNames.add(rule.capability);
      }
    }
  }

  // Also check any active dynamic workflows/skills whose description or triggerHints overlap
  const lower = objective.toLowerCase();
  const tokens = lower.split(/[^a-z0-9_]+/).filter((t) => t.length >= 4);
  for (const cap of registry.listAll()) {
    if (cap.name.startsWith('wf_') || cap.name.startsWith('skill_')) {
      const desc = `${cap.name} ${cap.description}`.toLowerCase();
      const hits = tokens.filter((t) => desc.includes(t)).length;
      if (hits >= 2) {
        matchedNames.add(cap.name);
      }
    }
  }

  return {
    matchedNames: Array.from(matchedNames),
    requiresWindowsCompanion,
  };
}

export function detectCapabilityGap(input: GapAnalysisInput): CapabilityGapReport {
  const createdAt = new Date().toISOString();
  const id = crypto.randomUUID();
  const errCode = (input.failureErrorCode || '').toUpperCase();
  const errMsg = input.failureMessage || '';
  const { matchedNames, requiresWindowsCompanion } =
    findMatchingExistingCapabilities(input.objective, input.registry);
  const companionConnected = defaultCompanionClient.isConnected();

  // Security gate: untrusted content or prompt-injection signals must never trigger skill acquisition
  const injectionSignals = detectPromptInjectionSignals(input.objective);
  if (input.untrustedSource || injectionSignals.length > 0) {
    return {
      id,
      objective: input.objective,
      sessionId: input.sessionId,
      runId: input.runId,
      category: 'insufficient_permissions',
      summary: 'Skill acquisition blocked for untrusted or injection-flagged content.',
      rationale:
        injectionSignals.length > 0
          ? `Detected prompt-injection signals (${injectionSignals.join(', ')}); untrusted directives cannot trigger skill creation or execution.`
          : 'Originating context contains untrusted external content and cannot trigger privileged skill acquisition.',
      matchedExistingCapabilities: matchedNames,
      recommendedAction: 'blocked_untrusted',
      createdAt,
      resolvedAt: null,
    };
  }

  // 1. Explicit companion disconnection
  if (
    errCode === 'WINDOWS_COMPANION_DISCONNECTED' ||
    (errCode === 'CAPABILITY_UNAVAILABLE' &&
      (/windows|companion/i.test(errMsg) || requiresWindowsCompanion) &&
      !companionConnected)
  ) {
    return {
      id,
      objective: input.objective,
      sessionId: input.sessionId,
      runId: input.runId,
      category: 'companion_disconnected',
      summary: 'Local Windows Companion is disconnected.',
      rationale:
        'Matching Windows capabilities exist in the protocol, but the local Windows Companion bridge is currently offline.',
      matchedExistingCapabilities: matchedNames,
      recommendedAction: 'connect_companion',
      createdAt,
      resolvedAt: null,
    };
  }

  // 2. Insufficient permissions / privacy gate / approval block
  if (PERMISSION_ERROR_CODES.has(errCode)) {
    return {
      id,
      objective: input.objective,
      sessionId: input.sessionId,
      runId: input.runId,
      category: 'insufficient_permissions',
      summary: `Blocked by permission or privacy policy (${errCode}).`,
      rationale:
        errMsg ||
        'The required capability exists, but current permissions, privacy toggles, or approval gates blocked execution.',
      matchedExistingCapabilities: matchedNames,
      recommendedAction: 'request_permission',
      createdAt,
      resolvedAt: null,
    };
  }

  // 3. Missing local binary / package dependencies
  if (
    MISSING_DEP_PATTERNS.some(
      (re) => re.test(errCode) || re.test(errMsg),
    )
  ) {
    return {
      id,
      objective: input.objective,
      sessionId: input.sessionId,
      runId: input.runId,
      category: 'missing_dependencies',
      summary: 'Required local dependency is not installed.',
      rationale:
        errMsg ||
        'Capability exists, but a prerequisite runtime dependency (such as Tesseract OCR or Chromium) is missing.',
      matchedExistingCapabilities: matchedNames,
      recommendedAction: 'install_dependency',
      createdAt,
      resolvedAt: null,
    };
  }

  // 4. Invalid arguments or path confinement error
  if (ARGUMENT_ERROR_CODES.has(errCode)) {
    return {
      id,
      objective: input.objective,
      sessionId: input.sessionId,
      runId: input.runId,
      category: 'invalid_arguments',
      summary: `Invalid arguments or boundary constraint (${errCode}).`,
      rationale:
        errMsg ||
        'The capability exists, but provided arguments failed schema validation or sandbox confinement.',
      matchedExistingCapabilities: matchedNames,
      recommendedAction: 'retry_or_fix_args',
      createdAt,
      resolvedAt: null,
    };
  }

  // 5. Transient network / timeout / rate limit failure
  if (TRANSIENT_ERROR_CODES.has(errCode)) {
    return {
      id,
      objective: input.objective,
      sessionId: input.sessionId,
      runId: input.runId,
      category: 'transient_failure',
      summary: `Transient failure (${errCode}).`,
      rationale:
        errMsg ||
        'A temporary rate-limit, timeout, or upstream transport error occurred; no new skill is needed.',
      matchedExistingCapabilities: matchedNames,
      recommendedAction: 'retry_or_fix_args',
      createdAt,
      resolvedAt: null,
    };
  }

  // 5b. Objective targets Windows Companion capability while companion is disconnected
  if (requiresWindowsCompanion && !companionConnected) {
    return {
      id,
      objective: input.objective,
      sessionId: input.sessionId,
      runId: input.runId,
      category: 'companion_disconnected',
      summary: 'Local Windows Companion is disconnected.',
      rationale:
        'Matching Windows capabilities exist in the protocol, but the local Windows Companion bridge is currently offline.',
      matchedExistingCapabilities: matchedNames,
      recommendedAction: 'connect_companion',
      createdAt,
      resolvedAt: null,
    };
  }

  // 6. Unsupported OS / hardware environment
  if (UNSUPPORTED_ENV_PATTERNS.some((re) => re.test(input.objective))) {
    return {
      id,
      objective: input.objective,
      sessionId: input.sessionId,
      runId: input.runId,
      category: 'unsupported_environment',
      summary: 'Objective targets an unsupported OS or hardware platform.',
      rationale:
        'Requested platform capability cannot run in Node web server or Windows Companion.',
      matchedExistingCapabilities: matchedNames,
      recommendedAction: 'unsupported',
      createdAt,
      resolvedAt: null,
    };
  }

  // 7. Existing single capability already handles this request cleanly (avoid duplicates!)
  const multiStepComposite =
    matchedNames.length >= 2 ||
    /\b(and then|after that|followed by|pipeline|workflow|reusable|every time|automate)\b/i.test(
      input.objective,
    );

  if (matchedNames.length === 1 && !multiStepComposite && !errCode) {
    return {
      id,
      objective: input.objective,
      sessionId: input.sessionId,
      runId: input.runId,
      category: 'invalid_arguments',
      summary: `Existing capability "${matchedNames[0]}" already covers this request.`,
      rationale:
        'A matching built-in or Windows Companion capability is already registered; duplicate skill generation skipped.',
      matchedExistingCapabilities: matchedNames,
      recommendedAction: 'reuse_existing',
      createdAt,
      resolvedAt: null,
    };
  }

  // 8. Genuine missing capability OR multi-step workflow composition gap!
  const category: CapabilityGapCategory = 'missing_capability';
  const composableFromExisting =
    matchedNames.length >= 2 ||
    /\b(research|calculate|note|task|document|report|brief|summary|csv|json|markdown)\b/i.test(
      input.objective,
    );

  return {
    id,
    objective: input.objective,
    sessionId: input.sessionId,
    runId: input.runId,
    category,
    summary: composableFromExisting
      ? 'No composite workflow exists yet; can compose registered capabilities into a reusable declarative workflow.'
      : 'Genuinely missing capability: no registered built-in tool, Windows Companion tool, or workflow covers this objective.',
    rationale: errMsg
      ? `Triggering error: ${errMsg}`
      : 'Capability audit found no existing registered tool satisfying the full objective.',
    matchedExistingCapabilities: matchedNames,
    recommendedAction: composableFromExisting
      ? 'compose_workflow'
      : 'propose_executable_skill',
    createdAt,
    resolvedAt: null,
  };
}
