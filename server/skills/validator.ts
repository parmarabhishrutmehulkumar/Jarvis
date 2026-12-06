import crypto from 'node:crypto';
import type { CapabilityPermission } from '../agent/types.ts';
import { ALLOWED_RUNTIME_PERMISSIONS } from '../agent/permissions.ts';
import type { CapabilityRegistry } from '../agent/registry.ts';
import type {
  DynamicSkillImplementation,
  DynamicSkillManifest,
  DynamicSkillRecord,
  SkillValidationCheck,
  SkillValidationReport,
} from './types.ts';

const ALLOWED_STATIC_DEPENDENCIES = new Set<string>([
  'builtin',
  'capability_registry',
  'zod',
]);

const RESERVED_BUILTIN_PREFIXES = ['win_'];
const BUILTIN_CORE_NAMES = new Set<string>([
  'get_current_datetime',
  'list_memory_entries',
  'save_memory_entry',
  'update_memory_entry',
  'forget_memory_entry',
  'list_tasks',
  'create_task',
  'update_task_status',
  'delete_task',
  'create_note',
  'list_notes',
  'update_note',
  'delete_note',
  'calculate_expression',
  'generate_document',
  'list_uploaded_files',
  'process_uploaded_file',
  'web_research',
  'get_application_state',
  'windows_companion_action',
  'analyze_screen_multimodal',
]);

const STATIC_DANGEROUS_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'dynamic_eval', regex: /\beval\s*\(/i },
  { label: 'dynamic_function_ctor', regex: /\bnew\s+Function\s*\(/i },
  { label: 'python_exec', regex: /\bexec\s*\(/i },
  { label: 'child_process_import', regex: /\bchild_process\b/i },
  { label: 'subprocess_import', regex: /\bsubprocess\b/i },
  { label: 'os_system_call', regex: /\bos\.(?:system|popen|exec|spawn)\b/i },
  { label: 'ctypes_native', regex: /\bctypes\b/i },
  { label: 'dynamic_importlib', regex: /\b(?:importlib|__import__)\b/i },
  { label: 'node_fs_module', regex: /(?:node:fs|from\s+['"]fs['"]|require\(\s*['"]fs['"]\s*\)|fs\.(?:rm|unlink|writeFile|rmdir|chmod|chown))/i },
  { label: 'node_network_socket', regex: /(?:node:(?:net|http|https|dgram)|require\(\s*['"](?:net|http|https|dgram)['"]\s*\)|socket\.)/i },
  { label: 'node_vm_or_workers', regex: /(?:node:(?:vm|worker_threads)|require\(\s*['"](?:vm|worker_threads)['"]\s*\))/i },
  { label: 'env_or_process_control', regex: /\bprocess\.(?:env|exit|kill|chdir|binding|dlopen)\b/i },
  { label: 'core_kernel_tampering', regex: /(?:server\/agent\/permissions|server\/skills\/|windows-companion\/app\/security|project-x-store\.json|context-sessions\.json)/i },
  { label: 'secret_credential_access', regex: /\b(?:GEMINI_API_KEY|GROQ_API_KEY|WINDOWS_COMPANION_SECRET|COMPANION_SHARED_SECRET)\b/ },
  { label: 'path_traversal_escape', regex: /(?:\.\.[/\\]|\\\\[a-z0-9_.-]+\\)/i },
];

function canonicalizeValue(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(canonicalizeValue);
  }
  if (val && typeof val === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeValue((val as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return val;
}

/**
 * Computes a deterministic SHA-256 hash binding a skill's manifest and implementation.
 * Any modification to source code, workflow steps, schemas, or permissions alters the hash
 * and immediately invalidates any prior user approval.
 */
export function computeSkillVersionHash(
  manifest: DynamicSkillManifest,
  implementation: DynamicSkillImplementation,
): string {
  const payload = JSON.stringify(
    canonicalizeValue({
      manifest,
      implementation,
    }),
  );
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export function verifySkillApprovalIntegrity(skill: DynamicSkillRecord): {
  valid: boolean;
  currentHash: string;
  reason?: string;
} {
  const currentHash = computeSkillVersionHash(skill.manifest, skill.implementation);
  if (skill.status === 'REVOKED') {
    return {
      valid: false,
      currentHash,
      reason: `Skill "${skill.skillId}" has been revoked${skill.revokedReason ? `: ${skill.revokedReason}` : '.'}`,
    };
  }
  if (skill.status === 'DISABLED' || skill.status === 'REJECTED' || skill.status === 'FAILED') {
    return {
      valid: false,
      currentHash,
      reason: `Skill "${skill.skillId}" is in non-executable state "${skill.status}".`,
    };
  }
  if (skill.status !== 'APPROVED' && skill.status !== 'ACTIVE') {
    return {
      valid: false,
      currentHash,
      reason: `Skill "${skill.skillId}" is "${skill.status}" and requires explicit user approval.`,
    };
  }
  if (!skill.approvedVersionHash || skill.approvedVersionHash !== currentHash) {
    return {
      valid: false,
      currentHash,
      reason: `Approval integrity mismatch for "${skill.skillId}": approved hash does not match current manifest/implementation hash (${currentHash.slice(0, 12)}). Revalidation and re-approval required.`,
    };
  }
  return { valid: true, currentHash };
}

function detectWorkflowCycle(steps: Array<{ stepId: string; dependsOn: string[] }>): boolean {
  const stepIds = new Set(steps.map((s) => s.stepId));
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const adj = new Map<string, string[]>();
  for (const s of steps) {
    adj.set(
      s.stepId,
      s.dependsOn.filter((d) => stepIds.has(d)),
    );
  }

  const dfs = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dep of adj.get(id) ?? []) {
      if (dfs(dep)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };

  for (const s of steps) {
    if (dfs(s.stepId)) return true;
  }
  return false;
}

export function validateDynamicSkill(params: {
  manifest: DynamicSkillManifest;
  implementation: DynamicSkillImplementation;
  registry: CapabilityRegistry;
}): SkillValidationReport {
  const { manifest, implementation, registry } = params;
  const checks: SkillValidationCheck[] = [];
  const staticSecurityFindings: string[] = [];
  const missingDependencies: string[] = [];
  const permissionCeilingViolations: string[] = [];
  const schemaErrors: string[] = [];

  // 1. Naming & non-duplication check
  const idValid = /^(?:wf|skill)_[a-z0-9_]{3,56}$/.test(manifest.skillId);
  if (!idValid) {
    schemaErrors.push(
      `Skill identifier "${manifest.skillId}" must match ^(wf|skill)_[a-z0-9_]{3,56}$.`,
    );
  }
  if (
    RESERVED_BUILTIN_PREFIXES.some((p) => manifest.skillId.startsWith(p)) ||
    BUILTIN_CORE_NAMES.has(manifest.skillId)
  ) {
    schemaErrors.push(
      `Skill identifier "${manifest.skillId}" conflicts with reserved core or Windows Companion capability.`,
    );
  }
  checks.push({
    name: 'naming_and_non_collision',
    passed: idValid && !BUILTIN_CORE_NAMES.has(manifest.skillId),
    severity: idValid ? 'info' : 'error',
    detail: idValid
      ? `Identifier "${manifest.skillId}" is valid and does not collide with reserved capabilities.`
      : schemaErrors.join(' '),
  });

  // 2. Semantic version & metadata
  const semverOk = /^\d+\.\d+\.\d+$/.test(manifest.version);
  if (!semverOk) {
    schemaErrors.push(`Version "${manifest.version}" must follow X.Y.Z semantic versioning.`);
  }
  if (!manifest.name.trim() || !manifest.description.trim() || !manifest.documentation.trim()) {
    schemaErrors.push('Manifest requires non-empty name, description, and documentation.');
  }

  // 3. Input / Output schema validation
  if (
    !manifest.inputSchema ||
    manifest.inputSchema.type !== 'object' ||
    typeof manifest.inputSchema.properties !== 'object'
  ) {
    schemaErrors.push('Manifest inputSchema must be an object schema with properties.');
  } else {
    const propKeys = new Set(Object.keys(manifest.inputSchema.properties));
    for (const reqKey of manifest.inputSchema.required ?? []) {
      if (!propKeys.has(reqKey)) {
        schemaErrors.push(`inputSchema.required references undefined property "${reqKey}".`);
      }
    }
    for (const [k, prop] of Object.entries(manifest.inputSchema.properties)) {
      if (!['string', 'number', 'boolean', 'array', 'object'].includes(prop.type)) {
        schemaErrors.push(`Unsupported inputSchema property type "${prop.type}" for "${k}".`);
      }
    }
  }

  if (
    !manifest.outputSchema ||
    manifest.outputSchema.type !== 'object' ||
    typeof manifest.outputSchema.properties !== 'object'
  ) {
    schemaErrors.push('Manifest outputSchema must declare an object schema.');
  }

  checks.push({
    name: 'schema_validation',
    passed: schemaErrors.length === 0,
    severity: schemaErrors.length === 0 ? 'info' : 'error',
    detail:
      schemaErrors.length === 0
        ? 'Input/output schemas, semver, and documentation fields are valid.'
        : schemaErrors.join(' | '),
  });

  // 4. Dependency validation
  for (const dep of manifest.dependencies) {
    if (!ALLOWED_STATIC_DEPENDENCIES.has(dep)) {
      missingDependencies.push(dep);
    }
  }
  checks.push({
    name: 'dependency_allowlist',
    passed: missingDependencies.length === 0,
    severity: missingDependencies.length === 0 ? 'info' : 'error',
    detail:
      missingDependencies.length === 0
        ? 'Dependencies use approved built-in runtime capabilities only.'
        : `Disallowed or unverified external dependencies: ${missingDependencies.join(', ')}`,
  });

  // 5. Permission ceiling & workflow step verification
  const declaredPerms = new Set<CapabilityPermission>(manifest.requiredPermissions);
  for (const perm of manifest.requiredPermissions) {
    if (!ALLOWED_RUNTIME_PERMISSIONS.has(perm)) {
      permissionCeilingViolations.push(
        `Permission "${perm}" exceeds the runtime permission ceiling.`,
      );
    }
  }

  if (manifest.implementationType !== implementation.type) {
    schemaErrors.push(
      `Manifest implementationType "${manifest.implementationType}" mismatches implementation.type "${implementation.type}".`,
    );
  }

  if (implementation.type === 'declarative_workflow') {
    if (!Array.isArray(implementation.steps) || implementation.steps.length === 0) {
      schemaErrors.push('Declarative workflow must contain at least one step.');
    } else if (implementation.steps.length > 8) {
      schemaErrors.push('Declarative workflow exceeds maximum 8 steps.');
    } else {
      if (detectWorkflowCycle(implementation.steps)) {
        schemaErrors.push('Declarative workflow contains cyclic step dependencies.');
      }
      const seenStepIds = new Set<string>();
      for (const step of implementation.steps) {
        if (seenStepIds.has(step.stepId)) {
          schemaErrors.push(`Duplicate workflow stepId "${step.stepId}".`);
        }
        seenStepIds.add(step.stepId);

        const cap = registry.get(step.capabilityName);
        if (!cap) {
          missingDependencies.push(`capability:${step.capabilityName}`);
        } else if (step.capabilityName === 'windows_companion_action') {
          permissionCeilingViolations.push(
            'Workflow cannot invoke deprecated windows_companion_action placeholder.',
          );
        } else {
          for (const stepPerm of cap.requiredPermissions) {
            if (!ALLOWED_RUNTIME_PERMISSIONS.has(stepPerm)) {
              permissionCeilingViolations.push(
                `Step "${step.stepId}" requires disallowed permission "${stepPerm}".`,
              );
            }
            if (!declaredPerms.has(stepPerm)) {
              permissionCeilingViolations.push(
                `Workflow step "${step.stepId}" (${step.capabilityName}) uses undeclared permission "${stepPerm}".`,
              );
            }
          }
        }
      }
    }
  }

  checks.push({
    name: 'permission_ceiling_and_dependencies',
    passed:
      permissionCeilingViolations.length === 0 &&
      missingDependencies.length === 0,
    severity:
      permissionCeilingViolations.length === 0 &&
      missingDependencies.length === 0
        ? 'info'
        : 'error',
    detail:
      permissionCeilingViolations.length === 0 &&
      missingDependencies.length === 0
        ? 'All declared permissions and workflow capabilities pass ceiling checks.'
        : [...permissionCeilingViolations, ...missingDependencies].join(' | '),
  });

  // 6. Static security analysis across implementation payload
  const scanTargets: string[] = [];
  if (implementation.type === 'executable_code') {
    scanTargets.push(implementation.sourceCode);
  } else {
    scanTargets.push(
      implementation.sourceCodePreview,
      JSON.stringify(implementation.steps),
    );
  }
  const combinedText = scanTargets.join('\n');
  for (const rule of STATIC_DANGEROUS_PATTERNS) {
    if (rule.regex.test(combinedText)) {
      staticSecurityFindings.push(rule.label);
    }
  }

  checks.push({
    name: 'static_security_analysis',
    passed: staticSecurityFindings.length === 0,
    severity: staticSecurityFindings.length === 0 ? 'info' : 'error',
    detail:
      staticSecurityFindings.length === 0
        ? 'Static analyzer found no arbitrary code execution, kernel tampering, or secret-access patterns.'
        : `Blocked unsafe patterns detected: ${staticSecurityFindings.join(', ')}`,
  });

  const valid =
    schemaErrors.length === 0 &&
    missingDependencies.length === 0 &&
    permissionCeilingViolations.length === 0 &&
    staticSecurityFindings.length === 0;

  return {
    valid,
    checkedAt: new Date().toISOString(),
    checks,
    staticSecurityFindings,
    missingDependencies,
    permissionCeilingViolations,
    schemaErrors,
    summary: valid
      ? `Validation passed (${checks.length}/${checks.length} checks).`
      : `Validation failed: ${[
          ...schemaErrors,
          ...missingDependencies.map((d) => `missing/disallowed dep: ${d}`),
          ...permissionCeilingViolations,
          ...staticSecurityFindings.map((s) => `security finding: ${s}`),
        ].join(' | ')}`,
  };
}
