import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import Groq from 'groq-sdk';
import { sanitizeForCloudProvider } from '../context/privacy.ts';
import { detectPromptInjectionSignals } from '../agent/permissions.ts';
import type { CapabilityRegistry } from '../agent/registry.ts';
import type { CapabilityPermission } from '../agent/types.ts';
import type {
  DynamicSkillImplementation,
  DynamicSkillManifest,
  SkillTestCaseSpec,
  WorkflowStepSpec,
} from './types.ts';

export type SkillProviderId = 'gemini' | 'groq';

const MAX_GENERATION_ATTEMPTS = 2;

export interface GeneratedSkillDraft {
  manifest: DynamicSkillManifest;
  implementation: DynamicSkillImplementation;
  tests: SkillTestCaseSpec[];
  generationSource: 'gemini' | 'groq' | 'deterministic_composer';
}

function slugifySkillId(text: string, prefix: 'wf_' | 'skill_'): string {
  const clean = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 38);
  return `${prefix}${clean || 'custom_capability'}`;
}

function extractFirstJsonObject(raw: string): string | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  return candidate.slice(start, end + 1);
}

/**
 * Deterministic workflow composer for structured specs or when cloud model keys are absent.
 */
export function buildDeterministicWorkflowDraft(params: {
  objective: string;
  name?: string;
  description?: string;
  steps?: WorkflowStepSpec[];
  registry: CapabilityRegistry;
}): GeneratedSkillDraft {
  const lower = params.objective.toLowerCase();
  let steps: WorkflowStepSpec[] = params.steps ?? [];

  if (steps.length === 0) {
    const inferredSteps: WorkflowStepSpec[] = [];
    let idx = 0;

    if (/\b(research|search online|look up|find info)\b/i.test(lower) && params.registry.get('web_research')) {
      inferredSteps.push({
        stepId: `step_${idx++}`,
        title: 'Research topic online',
        description: 'Gather grounded web findings for the workflow topic.',
        capabilityName: 'web_research',
        argsTemplate: { query: '{{input.topic}}' },
        dependsOn: [],
        onError: 'fail',
      });
    }

    if (/\b(calculate|compute|formula|budget|total)\b/i.test(lower) && params.registry.get('calculate_expression')) {
      inferredSteps.push({
        stepId: `step_${idx++}`,
        title: 'Evaluate calculation',
        description: 'Run safe deterministic math evaluation.',
        capabilityName: 'calculate_expression',
        argsTemplate: { expression: '{{input.expression}}' },
        dependsOn: [],
        onError: 'fail',
      });
    }

    if (/\b(document|report|brief|markdown|csv|json|export)\b/i.test(lower) && params.registry.get('generate_document')) {
      const prevId = inferredSteps.length > 0 ? inferredSteps[inferredSteps.length - 1].stepId : null;
      inferredSteps.push({
        stepId: `step_${idx++}`,
        title: 'Generate downloadable brief',
        description: 'Compile findings into a structured markdown report.',
        capabilityName: 'generate_document',
        argsTemplate: {
          title: '{{input.topic}} Report',
          filename: 'workflow-report.md',
          format: 'md',
          content: prevId ? `# {{input.topic}}\n\n{{${prevId}.summary}}` : '# {{input.topic}}\n\nWorkflow summary.',
        },
        dependsOn: prevId ? [prevId] : [],
        onError: 'fail',
      });
    }

    if (/\b(note|memo|summary note)\b/i.test(lower) && params.registry.get('create_note')) {
      const prevId = inferredSteps.length > 0 ? inferredSteps[inferredSteps.length - 1].stepId : null;
      inferredSteps.push({
        stepId: `step_${idx++}`,
        title: 'Save workspace note',
        description: 'Persist workflow summary as a workspace note.',
        capabilityName: 'create_note',
        argsTemplate: {
          title: 'Workflow: {{input.topic}}',
          content: prevId ? `{{${prevId}.summary}}` : 'Summary for {{input.topic}}',
        },
        dependsOn: prevId ? [prevId] : [],
        onError: 'continue',
      });
    }

    if (/\b(task|todo|follow-up|action item)\b/i.test(lower) && params.registry.get('create_task')) {
      const prevId = inferredSteps.length > 0 ? inferredSteps[inferredSteps.length - 1].stepId : null;
      inferredSteps.push({
        stepId: `step_${idx++}`,
        title: 'Create follow-up task',
        description: 'Track workflow output in the persistent Task Queue.',
        capabilityName: 'create_task',
        argsTemplate: {
          title: 'Follow up: {{input.topic}}',
          notes: prevId ? `{{${prevId}.summary}}` : 'Created by reusable workflow.',
          priority: 'normal',
        },
        dependsOn: prevId ? [prevId] : [],
        onError: 'continue',
      });
    }

    if (inferredSteps.length === 0 && params.registry.get('create_note')) {
      inferredSteps.push({
        stepId: 'step_0',
        title: 'Record workflow note',
        description: 'Create structured note for workflow objective.',
        capabilityName: 'create_note',
        argsTemplate: {
          title: 'Workflow: {{input.topic}}',
          content: 'Executed structured workflow for {{input.topic}}.',
        },
        dependsOn: [],
        onError: 'fail',
      });
    }
    steps = inferredSteps;
  }

  const perms = new Set<CapabilityPermission>();
  let mutating = false;
  let highRisk = false;
  for (const step of steps) {
    const cap = params.registry.get(step.capabilityName);
    if (cap) {
      for (const p of cap.requiredPermissions) perms.add(p);
      if (cap.mutating) mutating = true;
      if (cap.riskLevel === 'high') highRisk = true;
    }
  }

  const usesExpression = steps.some((s) =>
    JSON.stringify(s.argsTemplate).includes('{{input.expression}}'),
  );
  const inputProps: DynamicSkillManifest['inputSchema']['properties'] = {
    topic: {
      type: 'string',
      description: 'Primary topic, title, or target subject for the workflow.',
      minLength: 1,
      maxLength: 240,
    },
  };
  const required = ['topic'];
  if (usesExpression) {
    inputProps.expression = {
      type: 'string',
      description: 'Mathematical expression to evaluate.',
      minLength: 1,
      maxLength: 200,
    };
    required.push('expression');
  }

  const skillId = slugifySkillId(params.name || params.objective, 'wf_');
  const manifest: DynamicSkillManifest = {
    skillId,
    name: params.name?.trim() || `Workflow: ${params.objective.slice(0, 64)}`,
    description:
      params.description?.trim() ||
      `Reusable declarative workflow composed from: ${steps.map((s) => s.capabilityName).join(' -> ')}.`,
    version: '1.0.0',
    implementationType: 'declarative_workflow',
    category: 'workflow',
    triggerHints: params.objective
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4)
      .slice(0, 6),
    inputSchema: {
      type: 'object',
      properties: inputProps,
      required,
    },
    outputDescription: 'Structured summary and step execution evidence from composed capabilities.',
    outputSchema: {
      type: 'object',
      properties: {
        stepsExecuted: { type: 'number', description: 'Number of workflow steps run.' },
        result: { type: 'string', description: 'Summary of verified outcome.' },
      },
      required: ['stepsExecuted', 'result'],
    },
    requiredPermissions: Array.from(perms),
    dependencies: ['capability_registry'],
    documentation: `Composed workflow executing ${steps.length} governed step(s): ${steps.map((s) => `${s.stepId} (${s.capabilityName})`).join(', ')}.`,
    verificationCriteria: 'All non-optional workflow steps return ok=true and pass schema/permission checks.',
    rollbackStrategy: 'Each mutating step relies on its underlying CapabilityRegistry rollback or undo journal.',
    riskLevel: highRisk ? 'high' : mutating ? 'moderate' : 'low',
    mutating,
  };

  const implementation: DynamicSkillImplementation = {
    type: 'declarative_workflow',
    steps,
    errorHandling: 'Halt immediately on critical step failure unless step.onError is continue.',
    sourceCodePreview: JSON.stringify(steps, null, 2),
  };

  const sampleInput: Record<string, unknown> = { topic: 'Sample Verification Topic' };
  if (usesExpression) sampleInput.expression = '(12 * 3) + 6';

  const tests: SkillTestCaseSpec[] = [
    {
      id: 'workflow-smoke-1',
      description: 'Verify workflow resolves templates and executes all steps cleanly in isolated dry-run.',
      input: sampleInput,
      expectedOk: true,
      expectedOutputKeys: ['stepsExecuted', 'result'],
    },
  ];

  return {
    manifest,
    implementation,
    tests,
    generationSource: 'deterministic_composer',
  };
}

export async function generateSkillProposal(params: {
  objective: string;
  preferWorkflow: boolean;
  provider: SkillProviderId;
  geminiModel: string;
  groqModel: string;
  enableFallback: boolean;
  registry: CapabilityRegistry;
  signal?: AbortSignal;
}): Promise<GeneratedSkillDraft> {
  // Security check: never allow untrusted injection patterns into skill synthesis
  const signals = detectPromptInjectionSignals(params.objective);
  if (signals.length > 0) {
    throw new Error(
      `Skill generation blocked due to prompt-injection patterns: ${signals.join(', ')}`,
    );
  }

  const catalog = params.registry
    .listPublicMetadata()
    .map(
      (c) =>
        `- ${c.name} [${c.requiredPermissions.join(',')}]: ${c.description}`,
    )
    .join('\n');

  const systemPrompt = [
    'You are the PROJECT X Dynamic Skill Architect.',
    'Given an unsupported user objective and the Capability Registry, design EITHER:',
    '  A) "declarative_workflow" (STRONGLY PREFERRED whenever existing registered tools can be composed)',
    '  B) "executable_code" (ONLY when no combination of existing tools can achieve the objective, e.g., pure data parsing/formatting).',
    'Output ONLY a valid JSON object matching:',
    '{',
    '  "skillId": "wf_... or skill_... (lowercase snake_case)",',
    '  "name": "Human readable title",',
    '  "description": "What this skill solves",',
    '  "implementationType": "declarative_workflow" | "executable_code",',
    '  "requiredPermissions": ["read_workspace", ...],',
    '  "inputSchema": {"type":"object","properties":{"topic":{"type":"string","description":"..."}},"required":["topic"]},',
    '  "steps": [{"stepId":"step_0","title":"...","description":"...","capabilityName":"registered_tool","argsTemplate":{...},"dependsOn":[],"onError":"fail"}],',
    '  "language": "javascript",',
    '  "sourceCode": "// pure unprivileged function only if implementationType=executable_code",',
    '  "documentation": "...",',
    '  "verificationCriteria": "...",',
    '  "rollbackStrategy": "..."',
    '}',
    'Security rules: NEVER include eval, new Function, child_process, fs, net, http, subprocess, process.env, or core file paths.',
    '',
    '[Registered Capabilities]',
    catalog,
  ].join('\n');

  const cleanObjective = sanitizeForCloudProvider(params.objective).sanitizedText;
  const userPrompt = `Objective requiring new skill/workflow: ${cleanObjective}\nPrefer declarative_workflow: ${String(params.preferWorkflow)}`;

  const candidates: Array<{ provider: SkillProviderId; model: string }> = [
    {
      provider: params.provider,
      model: params.provider === 'gemini' ? params.geminiModel : params.groqModel,
    },
  ];
  if (params.enableFallback) {
    const sec: SkillProviderId = params.provider === 'gemini' ? 'groq' : 'gemini';
    candidates.push({
      provider: sec,
      model: sec === 'gemini' ? params.geminiModel : params.groqModel,
    });
  }

  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt++) {
    for (const cand of candidates) {
      if (params.signal?.aborted) throw new Error('Skill generation cancelled.');
      try {
        let rawText = '';
        let source: 'gemini' | 'groq' = cand.provider;
        if (cand.provider === 'gemini') {
          const apiKey = process.env.GEMINI_API_KEY?.trim();
          if (!apiKey) continue;
          const ai = new GoogleGenAI({
            apiKey,
            httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
          });
          const resp = await ai.models.generateContent({
            model: cand.model,
            contents: userPrompt,
            config: {
              systemInstruction: systemPrompt,
              abortSignal: params.signal ?? AbortSignal.timeout(15000),
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            },
          });
          rawText = (resp.text ?? '').trim();
        } else {
          const apiKey = process.env.GROQ_API_KEY?.trim();
          if (!apiKey) continue;
          const groq = new Groq({ apiKey });
          const resp = await groq.chat.completions.create(
            {
              model: cand.model,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
              ],
              temperature: 0.15,
            },
            { signal: params.signal ?? AbortSignal.timeout(15000) },
          );
          rawText = (resp.choices?.[0]?.message?.content ?? '').trim();
        }

        const slice = extractFirstJsonObject(rawText);
        if (!slice) continue;
        const parsed = JSON.parse(slice) as {
          skillId?: string;
          name?: string;
          description?: string;
          implementationType?: 'declarative_workflow' | 'executable_code';
          requiredPermissions?: CapabilityPermission[];
          inputSchema?: DynamicSkillManifest['inputSchema'];
          steps?: WorkflowStepSpec[];
          language?: 'javascript' | 'python';
          sourceCode?: string;
          documentation?: string;
          verificationCriteria?: string;
          rollbackStrategy?: string;
        };

        if (
          parsed.implementationType === 'declarative_workflow' &&
          Array.isArray(parsed.steps) &&
          parsed.steps.length > 0 &&
          parsed.steps.every((s) => params.registry.get(s.capabilityName))
        ) {
          const draft = buildDeterministicWorkflowDraft({
            objective: params.objective,
            name: parsed.name,
            description: parsed.description,
            steps: parsed.steps,
            registry: params.registry,
          });
          if (parsed.skillId && /^wf_[a-z0-9_]{3,50}$/.test(parsed.skillId)) {
            draft.manifest.skillId = parsed.skillId;
          }
          if (parsed.inputSchema?.type === 'object' && parsed.inputSchema.properties) {
            draft.manifest.inputSchema = parsed.inputSchema;
          }
          draft.generationSource = source;
          return draft;
        }

        if (
          parsed.implementationType === 'executable_code' &&
          typeof parsed.sourceCode === 'string' &&
          parsed.sourceCode.trim().length > 0
        ) {
          const skillId =
            parsed.skillId && /^skill_[a-z0-9_]{3,50}$/.test(parsed.skillId)
              ? parsed.skillId
              : slugifySkillId(parsed.name || params.objective, 'skill_');
          const manifest: DynamicSkillManifest = {
            skillId,
            name: parsed.name?.trim() || `Skill: ${params.objective.slice(0, 60)}`,
            description:
              parsed.description?.trim() || `Generated skill for: ${params.objective}`,
            version: '1.0.0',
            implementationType: 'executable_code',
            category: 'analysis',
            triggerHints: params.objective
              .toLowerCase()
              .split(/[^a-z0-9]+/)
              .filter((w) => w.length >= 4)
              .slice(0, 6),
            inputSchema: parsed.inputSchema?.type === 'object'
              ? parsed.inputSchema
              : {
                  type: 'object',
                  properties: {
                    input: { type: 'string', description: 'Primary input payload' },
                  },
                  required: ['input'],
                },
            outputDescription: 'Pure JSON transformation output.',
            outputSchema: {
              type: 'object',
              properties: {
                result: { type: 'string', description: 'Skill execution result' },
              },
              required: ['result'],
            },
            requiredPermissions: Array.isArray(parsed.requiredPermissions)
              ? parsed.requiredPermissions
              : ['read_workspace'],
            dependencies: ['builtin'],
            documentation:
              parsed.documentation?.trim() ||
              'Generated unprivileged executable skill requiring OS-level sandbox isolation.',
            verificationCriteria:
              parsed.verificationCriteria?.trim() || 'Output conforms to outputSchema.',
            rollbackStrategy:
              parsed.rollbackStrategy?.trim() || 'Pure computation; no persistent mutation.',
            riskLevel: 'moderate',
            mutating: false,
          };
          return {
            manifest,
            implementation: {
              type: 'executable_code',
              language: parsed.language === 'python' ? 'python' : 'javascript',
              sourceCode: parsed.sourceCode,
              entrypoint: 'run',
            },
            tests: [
              {
                id: 'exec-smoke-1',
                description: 'Verify generated executable skill inside OS sandbox.',
                input: { input: 'sample input' },
                expectedOk: true,
                expectedOutputKeys: ['result'],
              },
            ],
            generationSource: source,
          };
        }
      } catch {
        // Bounded retry / next candidate
      }
    }
  }

  // Fallback: if preferWorkflow is true, synthesize deterministic declarative workflow;
  // otherwise propose unprivileged executable skill awaiting local OS sandbox verification.
  if (params.preferWorkflow) {
    return buildDeterministicWorkflowDraft({
      objective: params.objective,
      registry: params.registry,
    });
  }

  const skillId = slugifySkillId(params.objective, 'skill_');
  return {
    manifest: {
      skillId,
      name: `Proposed Skill: ${params.objective.slice(0, 60)}`,
      description: `Proposed standalone skill for "${params.objective}". Requires local OS sandbox isolation to verify and run.`,
      version: '1.0.0',
      implementationType: 'executable_code',
      category: 'analysis',
      triggerHints: params.objective
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4)
        .slice(0, 6),
      inputSchema: {
        type: 'object',
        properties: {
          input: { type: 'string', description: 'Structured input string or payload' },
        },
        required: ['input'],
      },
      outputDescription: 'Processed output from isolated skill execution.',
      outputSchema: {
        type: 'object',
        properties: {
          result: { type: 'string', description: 'Processed result' },
        },
        required: ['result'],
      },
      requiredPermissions: ['read_workspace'],
      dependencies: ['builtin'],
      documentation: `Standalone skill proposal generated for: ${params.objective}`,
      verificationCriteria: 'Passes static security checks and isolated OS sandbox unit test.',
      rollbackStrategy: 'Read-only transform; no state mutated.',
      riskLevel: 'moderate',
      mutating: false,
    },
    implementation: {
      type: 'executable_code',
      language: 'javascript',
      sourceCode: `export function run(args) {\n  const text = String(args?.input ?? '');\n  return { ok: true, result: text.trim() };\n}\n`,
      entrypoint: 'run',
    },
    tests: [
      {
        id: 'exec-smoke-1',
        description: 'Verify isolated OS sandbox execution of generated entrypoint.',
        input: { input: 'sample input' },
        expectedOk: true,
        expectedOutputKeys: ['result'],
      },
    ],
    generationSource: 'deterministic_composer',
  };
}
