import crypto from 'node:crypto';
import {
  Content,
  GoogleGenAI,
  Part,
  ThinkingLevel,
} from '@google/genai';
import Groq from 'groq-sdk';
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
} from 'groq-sdk/resources/chat/completions';
import {
  executeServerTool,
  getDynamicGeminiDeclarations,
  getDynamicGroqTools,
  getDynamicToolDescriptors,
} from './tools.ts';
import {
  runAgenticObjective,
  type AgentExecutionRun,
} from './agent/orchestrator.ts';
import type { ToolMutationTarget } from './agent/types.ts';
import type { StoredMemory, StoredTask } from './storage.ts';
import { latestFileCollection, RuntimeEnvironmentObserver } from './context/adapters.ts';
import { parseFileSelection, parseRoutineWindowsCommand } from './agent/windowsIntent.ts';
import { getCompanionConnectionFlag } from './companion/state.ts';
import { recentFileSelection } from './context/filesystemEvidence.ts';
import type {
  EngineeredContextPackage,
  LanguageProfile,
  TokenBudgetReport,
} from './context/interfaces.ts';
import { sanitizeForCloudProvider } from './context/privacy.ts';
import { assembleEngineeredContext } from './context/retrieval.ts';
import {
  getSessionSnapshot,
  recordCompletedTurn,
  recordInterruptedTurn,
} from './context/sessionStore.ts';
import { isExplicitlyPrivateText } from './context/privacy.ts';
import { retrieveRelevantMemories } from './memory/engine.ts';
import {
  executeExplicitMemoryCommand,
  extractLongTermMemoriesFromTurn,
  parseExplicitMemoryCommand,
} from './memory/extractor.ts';
import { recordPersistedDiagnosis } from './storage.ts';
import { diagnoseFailure } from './recovery/classifier.ts';
import {
  computeExponentialBackoffMs,
  defaultServiceHealthMonitor,
} from './recovery/health.ts';

export type ProviderId = 'gemini' | 'groq';

export interface GatewayModelOption {
  id: string;
  label: string;
  provider: ProviderId;
  notes: string;
}

export const PROVIDER_CATALOG: Record<ProviderId, GatewayModelOption[]> = {
  gemini: [
    {
      id: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen',
      provider: 'gemini',
      notes: 'Balanced reasoning, multilingual fluency, and tool calling',
    },
    {
      id: 'gemini-3.1-flash-lite',
      label: 'Gemini 3.1 Flash Lite',
      provider: 'gemini',
      notes: 'Ultra-low-latency text and lightweight tool dispatch',
    },
  ],
  groq: [
    {
      id: 'llama-3.3-70b-versatile',
      label: 'Llama 3.3 70B Versatile',
      provider: 'groq',
      notes: 'High-accuracy multilingual reasoning and tool calling on Groq',
    },
    {
      id: 'llama-3.1-8b-instant',
      label: 'Llama 3.1 8B Instant',
      provider: 'groq',
      notes: 'Sub-second low-latency inference on Groq',
    },
  ],
};

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface GatewayTelemetryRecord {
  id: string;
  timestamp: string;
  provider: ProviderId;
  model: string;
  fallbackUsed: boolean;
  fallbackFrom?: ProviderId;
  retries: number;
  latencyMs: number;
  ttftMs: number | null;
  usage: TokenUsage;
  toolsUsed: string[];
  status: 'success' | 'error' | 'cancelled' | 'rate_limited';
  errorMessage?: string;
}

export interface GatewayStreamCallbacks {
  onLifecycle: (event: {
    stage:
      | 'connecting'
      | 'thinking'
      | 'executing_tools'
      | 'streaming'
      | 'retrying'
      | 'fallback';
    provider: ProviderId;
    model: string;
    attempt: number;
    detail: string;
  }) => void;
  onToolCall: (event: { name: string; args: Record<string, unknown> }) => void;
  onToolResult: (event: {
    name: string;
    ok: boolean;
    summary: string;
    mutatedStore?: ToolMutationTarget;
    sources?: unknown;
  }) => void;
  onAgentRun?: (run: AgentExecutionRun) => void;
  onApprovalRequired?: (run: AgentExecutionRun) => void;
  onDelta: (text: string) => void;
}

export interface GatewayContextMetadata {
  sessionId: string;
  objective: string | null;
  activeTopic: string | null;
  languageProfile: LanguageProfile;
  topicSwitched: boolean;
  isFollowUp: boolean;
  budget: TokenBudgetReport;
  redactedCategories: string[];
}

export interface GatewayExecutionResult {
  text: string;
  provider: ProviderId;
  model: string;
  fallbackUsed: boolean;
  fallbackFrom?: ProviderId;
  retries: number;
  latencyMs: number;
  ttftMs: number | null;
  usage: TokenUsage;
  toolsUsed: string[];
  finishReason: string;
  context: GatewayContextMetadata;
  agentRun?: AgentExecutionRun;
}

class GatewayError extends Error {
  statusCode: number;
  code: string;
  retryable: boolean;
  retryAfterMs?: number;

  constructor(
    message: string,
    opts: {
      statusCode: number;
      code: string;
      retryable: boolean;
      retryAfterMs?: number;
    },
  ) {
    super(message);
    this.statusCode = opts.statusCode;
    this.code = opts.code;
    this.retryable = opts.retryable;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

function getGeminiKey(): string | undefined {
  const k = process.env.GEMINI_API_KEY?.trim();
  return k && k.length > 0 ? k : undefined;
}

function getGroqKey(): string | undefined {
  const k = process.env.GROQ_API_KEY?.trim();
  return k && k.length > 0 ? k : undefined;
}

export function isProviderConfigured(provider: ProviderId): boolean {
  return provider === 'gemini' ? Boolean(getGeminiKey()) : Boolean(getGroqKey());
}

let cachedGeminiKey: string | undefined;
let cachedGeminiClient: GoogleGenAI | null = null;
let cachedGroqKey: string | undefined;
let cachedGroqClient: Groq | null = null;

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = getGeminiKey();
  if (!apiKey) return null;
  if (!cachedGeminiClient || cachedGeminiKey !== apiKey) {
    cachedGeminiKey = apiKey;
    cachedGeminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedGeminiClient;
}

function getGroqClient(): Groq | null {
  const apiKey = getGroqKey();
  if (!apiKey) return null;
  if (!cachedGroqClient || cachedGroqKey !== apiKey) {
    cachedGroqKey = apiKey;
    cachedGroqClient = new Groq({ apiKey });
  }
  return cachedGroqClient;
}

const telemetryHistory: GatewayTelemetryRecord[] = [];
const telemetryTotals = {
  totalRequests: 0,
  successfulRequests: 0,
  errorRequests: 0,
  cancelledRequests: 0,
  rateLimitEvents: 0,
  fallbackEvents: 0,
  totalPromptTokens: 0,
  totalCompletionTokens: 0,
  totalTokens: 0,
  totalLatencyMs: 0,
  byProvider: {
    gemini: { requests: 0, errors: 0, tokens: 0, totalLatencyMs: 0 },
    groq: { requests: 0, errors: 0, tokens: 0, totalLatencyMs: 0 },
  },
};

function recordTelemetry(rec: GatewayTelemetryRecord): void {
  telemetryHistory.unshift(rec);
  if (telemetryHistory.length > 25) {
    telemetryHistory.length = 25;
  }
  telemetryTotals.totalRequests += 1;
  if (rec.status === 'success') telemetryTotals.successfulRequests += 1;
  else if (rec.status === 'cancelled') telemetryTotals.cancelledRequests += 1;
  else telemetryTotals.errorRequests += 1;
  if (rec.status === 'rate_limited') telemetryTotals.rateLimitEvents += 1;
  if (rec.fallbackUsed) telemetryTotals.fallbackEvents += 1;

  telemetryTotals.totalPromptTokens += rec.usage.promptTokens;
  telemetryTotals.totalCompletionTokens += rec.usage.completionTokens;
  telemetryTotals.totalTokens += rec.usage.totalTokens;
  telemetryTotals.totalLatencyMs += rec.latencyMs;

  const pStat = telemetryTotals.byProvider[rec.provider];
  pStat.requests += 1;
  if (rec.status === 'error' || rec.status === 'rate_limited') {
    pStat.errors += 1;
  }
  pStat.tokens += rec.usage.totalTokens;
  pStat.totalLatencyMs += rec.latencyMs;
}

export function getGatewayMetricsSummary() {
  return {
    totalRequests: telemetryTotals.totalRequests,
    successfulRequests: telemetryTotals.successfulRequests,
    errorRequests: telemetryTotals.errorRequests,
    cancelledRequests: telemetryTotals.cancelledRequests,
    rateLimitEvents: telemetryTotals.rateLimitEvents,
    fallbackEvents: telemetryTotals.fallbackEvents,
    totalPromptTokens: telemetryTotals.totalPromptTokens,
    totalCompletionTokens: telemetryTotals.totalCompletionTokens,
    totalTokens: telemetryTotals.totalTokens,
    avgLatencyMs:
      telemetryTotals.totalRequests > 0
        ? Math.round(telemetryTotals.totalLatencyMs / telemetryTotals.totalRequests)
        : 0,
    byProvider: {
      gemini: {
        requests: telemetryTotals.byProvider.gemini.requests,
        errors: telemetryTotals.byProvider.gemini.errors,
        tokens: telemetryTotals.byProvider.gemini.tokens,
        avgLatencyMs:
          telemetryTotals.byProvider.gemini.requests > 0
            ? Math.round(
                telemetryTotals.byProvider.gemini.totalLatencyMs /
                  telemetryTotals.byProvider.gemini.requests,
              )
            : 0,
      },
      groq: {
        requests: telemetryTotals.byProvider.groq.requests,
        errors: telemetryTotals.byProvider.groq.errors,
        tokens: telemetryTotals.byProvider.groq.tokens,
        avgLatencyMs:
          telemetryTotals.byProvider.groq.requests > 0
            ? Math.round(
                telemetryTotals.byProvider.groq.totalLatencyMs /
                  telemetryTotals.byProvider.groq.requests,
              )
            : 0,
      },
    },
    recent: telemetryHistory,
  };
}

function normalizeGatewayError(
  err: unknown,
  timedOutHint = false,
): GatewayError {
  if (err instanceof GatewayError) {
    if (timedOutHint && err.code === 'CANCELLED') {
      return new GatewayError('Upstream AI request timed out.', {
        statusCode: 504,
        code: 'TIMEOUT',
        retryable: true,
      });
    }
    return err;
  }

  const anyErr = err as {
    name?: string;
    status?: number;
    statusCode?: number;
    code?: string;
    message?: string;
    headers?: { get?: (k: string) => string | null } | Record<string, string>;
  };

  if (
    timedOutHint ||
    anyErr?.name === 'AbortError' ||
    anyErr?.name === 'TimeoutError'
  ) {
    const isTimeout = timedOutHint || anyErr?.name === 'TimeoutError';
    return new GatewayError(
      isTimeout ? 'Upstream AI request timed out.' : 'Request was cancelled.',
      {
        statusCode: isTimeout ? 504 : 499,
        code: isTimeout ? 'TIMEOUT' : 'CANCELLED',
        retryable: isTimeout,
      },
    );
  }

  const status =
    typeof anyErr?.status === 'number'
      ? anyErr.status
      : typeof anyErr?.statusCode === 'number'
        ? anyErr.statusCode
        : 500;
  const msg =
    typeof anyErr?.message === 'string' && anyErr.message.trim()
      ? anyErr.message.trim()
      : 'AI provider request failed.';

  let retryAfterMs: number | undefined;
  const headersObj = anyErr?.headers;
  if (headersObj) {
    const rawRetry =
      typeof (headersObj as { get?: (k: string) => string | null }).get === 'function'
        ? (headersObj as { get: (k: string) => string | null }).get('retry-after')
        : (headersObj as Record<string, string>)['retry-after'];
    if (rawRetry) {
      const parsedSec = Number(rawRetry);
      if (Number.isFinite(parsedSec) && parsedSec > 0) {
        retryAfterMs = Math.min(parsedSec * 1000, 15000);
      }
    }
  }

  if (status === 429 || /rate.?limit|RESOURCE_EXHAUSTED|429/i.test(msg)) {
    return new GatewayError(msg, {
      statusCode: 429,
      code: 'RATE_LIMITED',
      retryable: true,
      retryAfterMs,
    });
  }

  if (status === 401 || status === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(msg)) {
    return new GatewayError(msg, {
      statusCode: status,
      code: 'AUTH_FAILED',
      retryable: false,
    });
  }

  if (status >= 500 || status === 408 || /ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg)) {
    return new GatewayError(msg, {
      statusCode: status,
      code: 'UPSTREAM_TRANSIENT',
      retryable: true,
    });
  }

  return new GatewayError(msg, {
    statusCode: status,
    code: anyErr?.code || 'PROVIDER_ERROR',
    retryable: false,
  });
}

async function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw new GatewayError('Request cancelled.', {
      statusCode: 499,
      code: 'CANCELLED',
      retryable: false,
    });
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new GatewayError('Request cancelled.', {
          statusCode: 499,
          code: 'CANCELLED',
          retryable: false,
        }),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function createCombinedSignal(
  clientSignal: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; isTimedOut: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onClientAbort = () => {
    controller.abort(clientSignal.reason);
  };
  if (clientSignal.aborted) {
    controller.abort(clientSignal.reason);
  } else {
    clientSignal.addEventListener('abort', onClientAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    const err = new Error(`Request timed out after ${timeoutMs} ms`);
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      clientSignal.removeEventListener('abort', onClientAbort);
    },
  };
}

async function runGeminiStreamAttempt(params: {
  sessionId: string;
  model: string;
  prompt: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  systemInstruction: string;
  enableTools: boolean;
  signal: AbortSignal;
  isTimedOut: () => boolean;
  callbacks: GatewayStreamCallbacks;
}): Promise<{
  text: string;
  ttftMs: number | null;
  usage: TokenUsage;
  toolsUsed: string[];
  finishReason: string;
}> {
  const ai = getGeminiClient();
  if (!ai) {
    throw new GatewayError('GEMINI_API_KEY is not configured on the server.', {
      statusCode: 503,
      code: 'API_KEY_MISSING',
      retryable: false,
    });
  }

  const contents: Content[] = [
    ...params.history.map((m) => ({
      role: m.role === 'user' ? 'user' : 'model',
      parts: [{ text: m.content }],
    })),
    { role: 'user', parts: [{ text: params.prompt }] },
  ];

  const startedAt = Date.now();
  let ttftMs: number | null = null;
  let fullText = '';
  let finishReason = 'STOP';
  const toolsUsed: string[] = [];
  const usage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };

  for (let turn = 0; turn < 4; turn++) {
    if (params.signal.aborted) {
      throw new GatewayError(
        params.isTimedOut() ? 'Gemini request timed out.' : 'Request was cancelled.',
        {
          statusCode: params.isTimedOut() ? 504 : 499,
          code: params.isTimedOut() ? 'TIMEOUT' : 'CANCELLED',
          retryable: params.isTimedOut(),
        },
      );
    }

    const stream = await ai.models.generateContentStream({
      model: params.model,
      contents,
      config: {
        systemInstruction: params.systemInstruction,
        abortSignal: params.signal,
        thinkingConfig:
          params.model === 'gemini-3.1-flash-lite'
            ? { thinkingLevel: ThinkingLevel.MINIMAL }
            : { thinkingLevel: ThinkingLevel.LOW },
        tools: params.enableTools
          ? [{ functionDeclarations: getDynamicGeminiDeclarations() }]
          : undefined,
      },
    });

    const collectedModelParts: Part[] = [];
    const pendingCalls: Array<{ id?: string; name: string; args: Record<string, unknown> }> = [];

    for await (const chunk of stream) {
      if (params.signal.aborted) {
        throw new GatewayError(
          params.isTimedOut() ? 'Gemini request timed out.' : 'Request was cancelled.',
          {
            statusCode: params.isTimedOut() ? 504 : 499,
            code: params.isTimedOut() ? 'TIMEOUT' : 'CANCELLED',
            retryable: params.isTimedOut(),
          },
        );
      }

      if (chunk.usageMetadata) {
        usage.promptTokens = chunk.usageMetadata.promptTokenCount ?? usage.promptTokens;
        usage.completionTokens =
          chunk.usageMetadata.candidatesTokenCount ?? usage.completionTokens;
        usage.totalTokens =
          chunk.usageMetadata.totalTokenCount ??
          usage.promptTokens + usage.completionTokens;
      }

      const candidate = chunk.candidates?.[0];
      if (candidate?.finishReason) {
        finishReason = String(candidate.finishReason);
      }

      if (candidate?.content?.parts) {
        for (const p of candidate.content.parts) {
          collectedModelParts.push(p);
        }
      }

      if (chunk.functionCalls && chunk.functionCalls.length > 0) {
        for (const fc of chunk.functionCalls) {
          if (fc.name) {
            pendingCalls.push({
              id: fc.id,
              name: fc.name,
              args: (fc.args as Record<string, unknown>) ?? {},
            });
          }
        }
      }

      if (chunk.text) {
        if (ttftMs === null) {
          ttftMs = Date.now() - startedAt;
          params.callbacks.onLifecycle({
            stage: 'streaming',
            provider: 'gemini',
            model: params.model,
            attempt: 1,
            detail: `Streaming response (${params.model})`,
          });
        }
        fullText += chunk.text;
        params.callbacks.onDelta(chunk.text);
      }
    }

    if (pendingCalls.length === 0) {
      break;
    }

    params.callbacks.onLifecycle({
      stage: 'executing_tools',
      provider: 'gemini',
      model: params.model,
      attempt: 1,
      detail: `Executing ${pendingCalls.map((c) => c.name).join(', ')}`,
    });

    const responseParts: Part[] = [];
    for (const call of pendingCalls) {
      toolsUsed.push(call.name);
      params.callbacks.onToolCall({ name: call.name, args: call.args });
      const result = await executeServerTool(call.name, call.args, {
        sessionId: params.sessionId,
        initiator: 'gateway_tool',
        userRequest: params.prompt,
      });
      params.callbacks.onToolResult({
        name: call.name,
        ok: result.ok,
        summary: result.summary,
        mutatedStore: result.mutatedStore,
        ...(call.name === 'web_research' && result.ok ? { sources: result.data.sources } : {}),
      });
    // Sanitize tool result before sending back to cloud provider
    const cleanDataJson = sanitizeForCloudProvider(
      JSON.stringify(result.data),
    ).sanitizedText;
    let sanitizedData: Record<string, unknown>;
    try {
      sanitizedData = JSON.parse(cleanDataJson) as Record<string, unknown>;
    } catch {
      sanitizedData = { summary: sanitizeForCloudProvider(result.summary).sanitizedText };
    }
    responseParts.push({
      functionResponse: {
        id: call.id,
        name: call.name,
        response: {
          ok: result.ok,
          summary: sanitizeForCloudProvider(result.summary).sanitizedText,
          ...sanitizedData,
        },
      },
    });
    }

    contents.push({
      role: 'model',
      parts:
        collectedModelParts.length > 0
          ? collectedModelParts
          : pendingCalls.map((c) => ({
              functionCall: { id: c.id, name: c.name, args: c.args },
            })),
    });
    contents.push({
      role: 'user',
      parts: responseParts,
    });
  }

  return {
    text: fullText.trim(),
    ttftMs,
    usage,
    toolsUsed,
    finishReason,
  };
}

async function runGroqStreamAttempt(params: {
  sessionId: string;
  model: string;
  prompt: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  systemInstruction: string;
  enableTools: boolean;
  signal: AbortSignal;
  isTimedOut: () => boolean;
  callbacks: GatewayStreamCallbacks;
}): Promise<{
  text: string;
  ttftMs: number | null;
  usage: TokenUsage;
  toolsUsed: string[];
  finishReason: string;
}> {
  const groq = getGroqClient();
  if (!groq) {
    throw new GatewayError('GROQ_API_KEY is not configured on the server.', {
      statusCode: 503,
      code: 'API_KEY_MISSING',
      retryable: false,
    });
  }

  const messages: ChatCompletionMessageParam[] = [
    { role: 'system', content: params.systemInstruction },
    ...params.history.map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    })),
    { role: 'user', content: params.prompt },
  ];

  const startedAt = Date.now();
  let ttftMs: number | null = null;
  let fullText = '';
  let finishReason = 'stop';
  const toolsUsed: string[] = [];
  const usage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };

  for (let turn = 0; turn < 4; turn++) {
    if (params.signal.aborted) {
      throw new GatewayError(
        params.isTimedOut() ? 'Groq request timed out.' : 'Request was cancelled.',
        {
          statusCode: params.isTimedOut() ? 504 : 499,
          code: params.isTimedOut() ? 'TIMEOUT' : 'CANCELLED',
          retryable: params.isTimedOut(),
        },
      );
    }

    const dynamicGroqTools = params.enableTools ? getDynamicGroqTools() : undefined;
    const stream = await groq.chat.completions.create(
      {
        model: params.model,
        messages,
        tools: dynamicGroqTools,
        tool_choice: dynamicGroqTools ? 'auto' : undefined,
        stream: true,
      },
      { signal: params.signal },
    );

    const toolCallBuilders = new Map<
      number,
      { id: string; name: string; argumentsJson: string }
    >();
    let turnText = '';

    for await (const chunk of stream) {
      if (params.signal.aborted) {
        throw new GatewayError(
          params.isTimedOut() ? 'Groq request timed out.' : 'Request was cancelled.',
          {
            statusCode: params.isTimedOut() ? 504 : 499,
            code: params.isTimedOut() ? 'TIMEOUT' : 'CANCELLED',
            retryable: params.isTimedOut(),
          },
        );
      }

      if (chunk.x_groq?.error) {
        throw new GatewayError(chunk.x_groq.error, {
          statusCode: 502,
          code: 'GROQ_STREAM_ERROR',
          retryable: true,
        });
      }

      if (chunk.x_groq?.usage) {
        usage.promptTokens += chunk.x_groq.usage.prompt_tokens ?? 0;
        usage.completionTokens += chunk.x_groq.usage.completion_tokens ?? 0;
        usage.totalTokens += chunk.x_groq.usage.total_tokens ?? 0;
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;

      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
      }

      const delta = choice.delta;
      if (delta?.content) {
        if (ttftMs === null) {
          ttftMs = Date.now() - startedAt;
          params.callbacks.onLifecycle({
            stage: 'streaming',
            provider: 'groq',
            model: params.model,
            attempt: 1,
            detail: `Streaming response (${params.model})`,
          });
        }
        turnText += delta.content;
        fullText += delta.content;
        params.callbacks.onDelta(delta.content);
      }

      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const existing = toolCallBuilders.get(idx) ?? {
            id: tc.id || `call_${idx}`,
            name: '',
            argumentsJson: '',
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments) existing.argumentsJson += tc.function.arguments;
          toolCallBuilders.set(idx, existing);
        }
      }
    }

    const calls = Array.from(toolCallBuilders.values()).filter((c) => c.name);
    if (calls.length === 0) {
      break;
    }

    const assistantToolCalls: ChatCompletionMessageToolCall[] = calls.map((c) => ({
      id: c.id,
      type: 'function',
      function: {
        name: c.name,
        arguments: c.argumentsJson || '{}',
      },
    }));

    messages.push({
      role: 'assistant',
      content: turnText || null,
      tool_calls: assistantToolCalls,
    });

    params.callbacks.onLifecycle({
      stage: 'executing_tools',
      provider: 'groq',
      model: params.model,
      attempt: 1,
      detail: `Executing ${calls.map((c) => c.name).join(', ')}`,
    });

    for (const call of calls) {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = call.argumentsJson ? (JSON.parse(call.argumentsJson) as Record<string, unknown>) : {};
      } catch {
        parsedArgs = {};
      }
      toolsUsed.push(call.name);
      params.callbacks.onToolCall({ name: call.name, args: parsedArgs });
      const result = await executeServerTool(call.name, parsedArgs, {
        sessionId: params.sessionId,
        initiator: 'gateway_tool',
        userRequest: params.prompt,
      });
      params.callbacks.onToolResult({
        name: call.name,
        ok: result.ok,
        summary: result.summary,
        mutatedStore: result.mutatedStore,
        ...(call.name === 'web_research' && result.ok ? { sources: result.data.sources } : {}),
      });
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: sanitizeForCloudProvider(
          JSON.stringify({
            ok: result.ok,
            summary: result.summary,
            ...result.data,
          }),
        ).sanitizedText,
      });
    }
  }

  return {
    text: fullText.trim(),
    ttftMs,
    usage,
    toolsUsed,
    finishReason,
  };
}

export async function executeGatewayStream(params: {
  sessionId?: string;
  prompt: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  memories: StoredMemory[];
  tasks?: StoredTask[];
  includeMemoryContext?: boolean;
  autoExtractMemory?: boolean;
  semanticSearchEnabled?: boolean;
  memoryRetentionDays?: number;
  maxContextTokens?: number;
  primaryProvider: ProviderId;
  geminiModel: string;
  groqModel: string;
  enableFallback: boolean;
  enableTools: boolean;
  timeoutMs: number;
  maxRetries: number;
  clientSignal: AbortSignal;
  callbacks: GatewayStreamCallbacks & {
    onContextPrepared?: (ctx: GatewayContextMetadata) => void;
  };
}): Promise<GatewayExecutionResult> {
  const startedAt = Date.now();
  const workingMemory = await getSessionSnapshot(params.sessionId);
  const observer = new RuntimeEnvironmentObserver(workingMemory.sessionId);
  const observations = await observer.capture({ channel: 'text', query: params.prompt });

  const explicitCmd = parseExplicitMemoryCommand(params.prompt);
  let explicitCommandOutcome: {
    summaryText: string;
    sensitivity: 'standard' | 'private';
    action: string;
  } | null = null;

  if (explicitCmd) {
    const toolName =
      explicitCmd.kind === 'forget' ? 'forget_memory_entry' : 'save_memory_entry';
    params.callbacks.onToolCall({
      name: toolName,
      args:
        explicitCmd.kind === 'forget'
          ? { query: explicitCmd.query }
          : {
              title: explicitCmd.title,
              category: explicitCmd.category,
              memoryType: explicitCmd.memoryType,
              sensitivity: explicitCmd.sensitivity,
            },
    });
    explicitCommandOutcome = await executeExplicitMemoryCommand(explicitCmd);
    params.callbacks.onToolResult({
      name: toolName,
      ok: true,
      summary: explicitCommandOutcome.summaryText,
      mutatedStore: 'memory',
    });
  }

  const localRoutine = params.enableTools && getCompanionConnectionFlag() &&
    (parseFileSelection(params.prompt, latestFileCollection(workingMemory.sessionId),
      recentFileSelection(workingMemory.sessionId)?.activeReference) ||
      parseRoutineWindowsCommand(params.prompt));
  const preRetrievedMemories =
    params.includeMemoryContext !== false && !localRoutine
      ? await retrieveRelevantMemories({
          query: params.prompt,
          memories: params.memories,
          limit: 8,
          includePrivate: false,
          semanticSearchEnabled: params.semanticSearchEnabled ?? true,
          activeTopic: workingMemory.activeTopic,
          projectHint: workingMemory.currentObjective,
        })
      : undefined;

  const engineered: EngineeredContextPackage = assembleEngineeredContext({
    workingMemory,
    prompt: params.prompt,
    clientHistory: params.history,
    memories: params.memories,
    preRetrievedMemories,
    tasks: params.tasks ?? [],
    observations,
    tools: params.enableTools ? getDynamicToolDescriptors() : [],
    includeMemoryContext: params.includeMemoryContext ?? true,
    maxContextTokens: params.maxContextTokens,
    channel: 'text',
  });

  if (explicitCommandOutcome) {
    engineered.systemInstruction = `${engineered.systemInstruction}\n\n[Executed Local Memory Action]\n${explicitCommandOutcome.summaryText}\nAcknowledge this action naturally in the user's active language without calling save_memory_entry or forget_memory_entry again for this same directive.`;
  }

  const contextMeta: GatewayContextMetadata = {
    sessionId: workingMemory.sessionId,
    objective: engineered.detectedObjective,
    activeTopic: engineered.detectedTopic,
    languageProfile: engineered.languageProfile,
    topicSwitched: engineered.topicSwitched,
    isFollowUp: engineered.isFollowUp,
    budget: engineered.budget,
    redactedCategories: engineered.redactedCategories,
  };
  params.callbacks.onContextPrepared?.(contextMeta);

  // If the prompt is explicitly private/confidential (e.g. "remember [private] ..."),
  // complete locally without disclosing private text to any cloud LLM provider.
  if (
    explicitCommandOutcome &&
    (explicitCommandOutcome.sensitivity === 'private' ||
      isExplicitlyPrivateText(params.prompt))
  ) {
    const localReply = explicitCommandOutcome.summaryText;
    params.callbacks.onDelta(localReply);
    await recordCompletedTurn({
      sessionId: workingMemory.sessionId,
      userPrompt: params.prompt,
      assistantResponse: localReply,
      source: 'text',
      toolsUsed: [explicitCmd?.kind === 'forget' ? 'forget_memory_entry' : 'save_memory_entry'],
      interrupted: false,
    });
    return {
      text: localReply,
      provider: params.primaryProvider,
      model: 'local-privacy-guard',
      fallbackUsed: false,
      retries: 0,
      latencyMs: Date.now() - startedAt,
      ttftMs: Date.now() - startedAt,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      toolsUsed: [explicitCmd?.kind === 'forget' ? 'forget_memory_entry' : 'save_memory_entry'],
      finishReason: 'LOCAL_PRIVACY_GUARD',
      context: contextMeta,
    };
  }

  // Phase 5 Agentic Orchestration: evaluate whether objective requires controlled multi-step/tool execution
  if (
    params.enableTools &&
    !explicitCommandOutcome &&
    !isExplicitlyPrivateText(params.prompt)
  ) {
    const agentOutcome = await runAgenticObjective({
      sessionId: workingMemory.sessionId,
      objective: params.prompt,
      history: params.history,
      memories: params.memories,
      tasks: params.tasks ?? [],
      includeMemoryContext: params.includeMemoryContext ?? true,
      autoExtractMemory: params.autoExtractMemory ?? true,
      semanticSearchEnabled: params.semanticSearchEnabled ?? true,
      memoryRetentionDays: params.memoryRetentionDays ?? 0,
      primaryProvider: params.primaryProvider,
      geminiModel: params.geminiModel,
      groqModel: params.groqModel,
      enableFallback: params.enableFallback,
      clientSignal: params.clientSignal,
      callbacks: {
        onRunUpdate: params.callbacks.onAgentRun,
        onApprovalRequired: params.callbacks.onApprovalRequired,
        onLifecycle: params.callbacks.onLifecycle,
        onToolCall: params.callbacks.onToolCall,
        onToolResult: params.callbacks.onToolResult,
        onDelta: params.callbacks.onDelta,
      },
    });

    if (agentOutcome.handledAsAgent && agentOutcome.run) {
      const run = agentOutcome.run;
      if (run.state === 'CANCELLED' && params.clientSignal.aborted) {
        await recordInterruptedTurn({
          sessionId: workingMemory.sessionId,
          userPrompt: params.prompt,
          partialResponse: '',
          source: 'text',
        });
        recordTelemetry({
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          provider: run.primaryProvider,
          model: run.model,
          fallbackUsed: run.primaryProvider !== params.primaryProvider,
          fallbackFrom:
            run.primaryProvider !== params.primaryProvider
              ? params.primaryProvider
              : undefined,
          retries: 0,
          latencyMs: Date.now() - startedAt,
          ttftMs: null,
          usage: run.usage,
          toolsUsed: run.observations.map((o) => o.toolName),
          status: 'cancelled',
          errorMessage: 'Agent execution cancelled by user.',
        });
        throw new GatewayError('Request cancelled by client.', {
          statusCode: 499,
          code: 'CANCELLED',
          retryable: false,
        });
      }

      const totalLatency = Date.now() - startedAt;
      const toolsUsed = run.observations.map((o) => o.toolName);
      recordTelemetry({
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        provider: run.primaryProvider,
        model: run.model,
        fallbackUsed: run.primaryProvider !== params.primaryProvider,
        fallbackFrom:
          run.primaryProvider !== params.primaryProvider
            ? params.primaryProvider
            : undefined,
        retries: run.replansUsed,
        latencyMs: totalLatency,
        ttftMs: totalLatency,
        usage: run.usage,
        toolsUsed,
        status: run.state === 'FAILED' ? 'error' : 'success',
        errorMessage: run.error ?? undefined,
      });

      return {
        text: run.finalSummary || '',
        provider: run.primaryProvider,
        model: run.model,
        fallbackUsed: run.primaryProvider !== params.primaryProvider,
        fallbackFrom:
          run.primaryProvider !== params.primaryProvider
            ? params.primaryProvider
            : undefined,
        retries: run.replansUsed,
        latencyMs: totalLatency,
        ttftMs: totalLatency,
        usage: run.usage,
        toolsUsed,
        finishReason: `AGENT_${run.state}`,
        context: contextMeta,
        agentRun: run,
      };
    }
  }

  const clampedTimeout = Math.max(5000, Math.min(60000, params.timeoutMs));
  const clampedRetries = Math.max(0, Math.min(3, params.maxRetries));

  const candidateProviders: Array<{ provider: ProviderId; model: string }> = [
    {
      provider: params.primaryProvider,
      model:
        params.primaryProvider === 'gemini' ? params.geminiModel : params.groqModel,
    },
  ];

  if (params.enableFallback) {
    const secondary: ProviderId =
      params.primaryProvider === 'gemini' ? 'groq' : 'gemini';
    if (isProviderConfigured(secondary)) {
      candidateProviders.push({
        provider: secondary,
        model: secondary === 'gemini' ? params.geminiModel : params.groqModel,
      });
    }
  }

  let totalRetries = 0;
  let lastError: GatewayError | null = null;
  let streamedAnyToken = false;
  let partialStreamedText = '';
  const executionRecords: Array<{
    toolName: string;
    ok: boolean;
    summary: string;
    mutatedStore?: ToolMutationTarget;
  }> = [];

  const wrappedCallbacks: GatewayStreamCallbacks = {
    ...params.callbacks,
    onToolResult: (ev) => {
      executionRecords.push({
        toolName: ev.name,
        ok: ev.ok,
        summary: ev.summary,
        mutatedStore: ev.mutatedStore,
      });
      params.callbacks.onToolResult(ev);
    },
    onDelta: (chunk) => {
      if (chunk.length > 0) {
        streamedAnyToken = true;
        partialStreamedText += chunk;
      }
      params.callbacks.onDelta(chunk);
    },
  };

  for (let pIndex = 0; pIndex < candidateProviders.length; pIndex++) {
    const target = candidateProviders[pIndex];
    const isFallback = pIndex > 0;

    const circuitCheck = defaultServiceHealthMonitor.canExecute(target.provider);
    if (!circuitCheck.allowed) {
      lastError = new GatewayError(
        `Circuit breaker ${circuitCheck.state} for ${target.provider} (cooldown remaining: ${Math.ceil((circuitCheck.retryAfterMs ?? 0) / 1000)}s).`,
        {
          statusCode: 503,
          code: 'CIRCUIT_OPEN',
          retryable: false,
        },
      );
      if (pIndex + 1 < candidateProviders.length) {
        defaultServiceHealthMonitor.emitEvent(
          'provider_failover',
          `Bypassed ${target.provider} (circuit ${circuitCheck.state}) -> failing over to ${candidateProviders[pIndex + 1].provider}.`,
          {
            sessionId: workingMemory.sessionId,
            serviceId: target.provider,
          },
        );
      }
      continue;
    }

    if (isFallback) {
      wrappedCallbacks.onLifecycle({
        stage: 'fallback',
        provider: target.provider,
        model: target.model,
        attempt: 1,
        detail: `Falling back from ${params.primaryProvider} to ${target.provider} (${target.model})`,
      });
    }

    for (let attempt = 0; attempt <= clampedRetries; attempt++) {
      if (params.clientSignal.aborted) {
        const cancelErr = new GatewayError('Request cancelled by client.', {
          statusCode: 499,
          code: 'CANCELLED',
          retryable: false,
        });
        await recordInterruptedTurn({
          sessionId: workingMemory.sessionId,
          userPrompt: params.prompt,
          partialResponse: partialStreamedText,
          source: 'text',
        });
        recordTelemetry({
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          provider: target.provider,
          model: target.model,
          fallbackUsed: isFallback,
          fallbackFrom: isFallback ? params.primaryProvider : undefined,
          retries: totalRetries,
          latencyMs: Date.now() - startedAt,
          ttftMs: null,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          toolsUsed: [],
          status: 'cancelled',
          errorMessage: cancelErr.message,
        });
        throw cancelErr;
      }

      wrappedCallbacks.onLifecycle({
        stage: attempt === 0 ? 'thinking' : 'retrying',
        provider: target.provider,
        model: target.model,
        attempt: attempt + 1,
        detail:
          attempt === 0
            ? `Routing request to ${target.provider} (${target.model})`
            : `Retrying ${target.provider} (attempt ${attempt + 1}/${clampedRetries + 1})`,
      });

      const { signal, cleanup, isTimedOut } = createCombinedSignal(
        params.clientSignal,
        clampedTimeout,
      );

      try {
        const outcome =
          target.provider === 'gemini'
            ? await runGeminiStreamAttempt({
                sessionId: workingMemory.sessionId,
                model: target.model,
                prompt: engineered.sanitizedPrompt,
                history: engineered.history,
                systemInstruction: engineered.systemInstruction,
                enableTools: params.enableTools,
                signal,
                isTimedOut,
                callbacks: wrappedCallbacks,
              })
            : await runGroqStreamAttempt({
                sessionId: workingMemory.sessionId,
                model: target.model,
                prompt: engineered.sanitizedPrompt,
                history: engineered.history,
                systemInstruction: engineered.systemInstruction,
                enableTools: params.enableTools,
                signal,
                isTimedOut,
                callbacks: wrappedCallbacks,
              });

        cleanup();
        defaultServiceHealthMonitor.recordSuccess(target.provider);

        const activeTasksList = (params.tasks ?? []).filter((t) =>
          engineered.selectedTaskIds.includes(t.id),
        );
        await recordCompletedTurn({
          sessionId: workingMemory.sessionId,
          userPrompt: params.prompt,
          assistantResponse: outcome.text,
          source: 'text',
          toolsUsed: outcome.toolsUsed,
          executionRecords,
          activeTaskIds: engineered.selectedTaskIds,
          activeTaskTitles: activeTasksList.map((t) => t.title),
          interrupted: false,
        });

        if (!explicitCmd) {
          const extractedCount = await extractLongTermMemoriesFromTurn({
            userPrompt: params.prompt,
            assistantResponse: outcome.text,
            autoExtractEnabled: params.autoExtractMemory ?? true,
            retentionDays: params.memoryRetentionDays ?? 0,
          });
          if (extractedCount > 0) {
            wrappedCallbacks.onToolResult({
              name: 'auto_memory_extractor',
              ok: true,
              summary: `Auto-extracted ${extractedCount} long-term ${extractedCount === 1 ? 'memory' : 'memories'}`,
              mutatedStore: 'memory',
            });
          }
        }

        const totalLatency = Date.now() - startedAt;
        recordTelemetry({
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          provider: target.provider,
          model: target.model,
          fallbackUsed: isFallback,
          fallbackFrom: isFallback ? params.primaryProvider : undefined,
          retries: totalRetries,
          latencyMs: totalLatency,
          ttftMs: outcome.ttftMs,
          usage: outcome.usage,
          toolsUsed: outcome.toolsUsed,
          status: 'success',
        });

        return {
          text: outcome.text,
          provider: target.provider,
          model: target.model,
          fallbackUsed: isFallback,
          fallbackFrom: isFallback ? params.primaryProvider : undefined,
          retries: totalRetries,
          latencyMs: totalLatency,
          ttftMs: outcome.ttftMs,
          usage: outcome.usage,
          toolsUsed: outcome.toolsUsed,
          finishReason: outcome.finishReason,
          context: contextMeta,
        };
      } catch (rawErr) {
        cleanup();
        const gwErr = normalizeGatewayError(
          rawErr,
          isTimedOut() && !params.clientSignal.aborted,
        );
        lastError = gwErr;

        if (gwErr.code === 'CANCELLED' || params.clientSignal.aborted) {
          await recordInterruptedTurn({
            sessionId: workingMemory.sessionId,
            userPrompt: params.prompt,
            partialResponse: partialStreamedText,
            source: 'text',
          });
          recordTelemetry({
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            provider: target.provider,
            model: target.model,
            fallbackUsed: isFallback,
            fallbackFrom: isFallback ? params.primaryProvider : undefined,
            retries: totalRetries,
            latencyMs: Date.now() - startedAt,
            ttftMs: null,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            toolsUsed: [],
            status: 'cancelled',
            errorMessage: gwErr.message,
          });
          throw gwErr;
        }

        const diagnosis = diagnoseFailure({
          error: gwErr,
          errorCode: gwErr.code,
          message: gwErr.message,
          statusCode: gwErr.statusCode,
          component: 'gateway',
          capabilityOrService: target.provider,
          latencyMs: Date.now() - startedAt,
        });
        defaultServiceHealthMonitor.recordDiagnosis(diagnosis, {
          sessionId: workingMemory.sessionId,
        });
        void recordPersistedDiagnosis(diagnosis).catch(() => undefined);
        defaultServiceHealthMonitor.recordFailure(target.provider, diagnosis);

        const canRetrySameProvider =
          gwErr.retryable && !streamedAnyToken && attempt < clampedRetries;

        if (canRetrySameProvider) {
          totalRetries += 1;
          const backoffMs = computeExponentialBackoffMs(attempt, {
            baseMs: 600,
            maxMs: 8000,
            retryAfterMs: gwErr.retryAfterMs,
          });
          defaultServiceHealthMonitor.emitEvent(
            'retry_backoff',
            `${target.provider} ${diagnosis.category}; retrying in ${backoffMs}ms (attempt ${attempt + 1}/${clampedRetries})`,
            {
              sessionId: workingMemory.sessionId,
              serviceId: target.provider,
              metadata: { attempt: attempt + 1, backoffMs, category: diagnosis.category },
            },
          );
          wrappedCallbacks.onLifecycle({
            stage: 'retrying',
            provider: target.provider,
            model: target.model,
            attempt: attempt + 1,
            detail: `${gwErr.code === 'RATE_LIMITED' ? 'Rate limit hit' : 'Transient issue'}; retrying in ${backoffMs} ms`,
          });
          await sleepWithAbort(backoffMs, params.clientSignal);
          continue;
        }

        if (!streamedAnyToken && pIndex + 1 < candidateProviders.length) {
          defaultServiceHealthMonitor.emitEvent(
            'provider_failover',
            `${target.provider} failed (${diagnosis.category}); failing over to ${candidateProviders[pIndex + 1].provider}.`,
            {
              sessionId: workingMemory.sessionId,
              serviceId: target.provider,
              metadata: { category: diagnosis.category, nextProvider: candidateProviders[pIndex + 1].provider },
            },
          );
        }

        // Cannot retry same provider; break out to try fallback if tokens have not streamed
        break;
      }
    }

    if (streamedAnyToken) {
      break;
    }
  }

  const finalErr =
    lastError ??
    new GatewayError('No configured AI provider was available.', {
      statusCode: 503,
      code: 'NO_PROVIDER_AVAILABLE',
      retryable: false,
    });

  recordTelemetry({
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    provider: params.primaryProvider,
    model:
      params.primaryProvider === 'gemini' ? params.geminiModel : params.groqModel,
    fallbackUsed: false,
    retries: totalRetries,
    latencyMs: Date.now() - startedAt,
    ttftMs: null,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    toolsUsed: [],
    status: finalErr.code === 'RATE_LIMITED' ? 'rate_limited' : 'error',
    errorMessage: finalErr.message,
  });

  throw finalErr;
}

export async function runProviderDiagnostics(params: {
  geminiModel: string;
  groqModel: string;
}) {
  const results = [];

  // 1. Gemini Diagnostic
  {
    const checkedAt = new Date().toISOString();
    const ai = getGeminiClient();
    if (!ai) {
      results.push({
        provider: 'gemini' as const,
        configured: false,
        reachable: false,
        status: 'unconfigured' as const,
        modelTested: params.geminiModel,
        latencyMs: null,
        message: 'GEMINI_API_KEY is not set in the server environment.',
        checkedAt,
      });
    } else {
      const startedAt = Date.now();
      try {
        const modelInfo = await ai.models.get({
          model: params.geminiModel,
          config: { abortSignal: AbortSignal.timeout(8000) },
        });
        results.push({
          provider: 'gemini' as const,
          configured: true,
          reachable: true,
          status: 'healthy' as const,
          modelTested: modelInfo.name || params.geminiModel,
          latencyMs: Date.now() - startedAt,
          message: `Connected to Google Gemini (${params.geminiModel}).`,
          circuit: defaultServiceHealthMonitor.getServiceHealth('gemini'),
          checkedAt,
        });
      } catch (err) {
        const gwErr = normalizeGatewayError(err);
        results.push({
          provider: 'gemini' as const,
          configured: true,
          reachable: false,
          status:
            gwErr.code === 'RATE_LIMITED'
              ? ('rate_limited' as const)
              : ('error' as const),
          modelTested: params.geminiModel,
          latencyMs: Date.now() - startedAt,
          message: gwErr.message,
          circuit: defaultServiceHealthMonitor.getServiceHealth('gemini'),
          checkedAt,
        });
      }
    }
  }

  // 2. Groq Diagnostic
  {
    const checkedAt = new Date().toISOString();
    const groq = getGroqClient();
    if (!groq) {
      results.push({
        provider: 'groq' as const,
        configured: false,
        reachable: false,
        status: 'unconfigured' as const,
        modelTested: params.groqModel,
        latencyMs: null,
        message: 'GROQ_API_KEY is not set in the server environment.',
        circuit: defaultServiceHealthMonitor.getServiceHealth('groq'),
        checkedAt,
      });
    } else {
      const startedAt = Date.now();
      try {
        const list = await groq.models.list({
          signal: AbortSignal.timeout(8000),
        });
        const modelsCount = Array.isArray(list.data) ? list.data.length : 0;
        const modelFound = Array.isArray(list.data)
          ? list.data.some((m) => m.id === params.groqModel)
          : false;
        results.push({
          provider: 'groq' as const,
          configured: true,
          reachable: true,
          status: 'healthy' as const,
          modelTested: params.groqModel,
          latencyMs: Date.now() - startedAt,
          availableModelsCount: modelsCount,
          message: modelFound
            ? `Connected to Groq API (${modelsCount} models available; ${params.groqModel} verified).`
            : `Connected to Groq API (${modelsCount} models available).`,
          circuit: defaultServiceHealthMonitor.getServiceHealth('groq'),
          checkedAt,
        });
      } catch (err) {
        const gwErr = normalizeGatewayError(err);
        results.push({
          provider: 'groq' as const,
          configured: true,
          reachable: false,
          status:
            gwErr.code === 'RATE_LIMITED'
              ? ('rate_limited' as const)
              : ('error' as const),
          modelTested: params.groqModel,
          latencyMs: Date.now() - startedAt,
          message: gwErr.message,
          circuit: defaultServiceHealthMonitor.getServiceHealth('groq'),
          checkedAt,
        });
      }
    }
  }

  return results;
}
