import { FunctionDeclaration } from '@google/genai';
import type { ChatCompletionTool } from 'groq-sdk/resources/chat/completions';
import type { ToolDescriptor } from './context/interfaces.ts';
import { defaultCapabilityRegistry } from './agent/registry.ts';
import { windowsTargetingError } from './agent/windowsIntent.ts';
import type { ToolMutationTarget } from './agent/types.ts';

export interface ToolExecutionResult {
  ok: boolean;
  data: Record<string, unknown>;
  summary: string;
  mutatedStore?: ToolMutationTarget;
}

export const TOOL_DESCRIPTORS: ToolDescriptor[] =
  defaultCapabilityRegistry.listToolDescriptors();

export const GEMINI_FUNCTION_DECLARATIONS: FunctionDeclaration[] =
  defaultCapabilityRegistry.getGeminiFunctionDeclarations();

export const GROQ_TOOLS: ChatCompletionTool[] =
  defaultCapabilityRegistry.getGroqTools();

export function getDynamicGeminiDeclarations(): FunctionDeclaration[] {
  return defaultCapabilityRegistry.getGeminiFunctionDeclarations();
}

export function getDynamicGroqTools(): ChatCompletionTool[] {
  return defaultCapabilityRegistry.getGroqTools();
}

export function getDynamicToolDescriptors(): ToolDescriptor[] {
  return defaultCapabilityRegistry.listToolDescriptors();
}

export async function executeServerTool(
  name: string,
  rawArgs: Record<string, unknown>,
  options?: {
    sessionId?: string;
    initiator?: 'agent_orchestrator' | 'live_voice' | 'gateway_tool' | 'direct_user';
    signal?: AbortSignal;
    approvalGranted?: boolean;
    userRequest?: string;
  },
): Promise<ToolExecutionResult> {
  const targetingError = options?.userRequest === undefined ? undefined : windowsTargetingError(name, options.userRequest);
  if (targetingError) return { ok: false, data: { errorCode: 'WINDOWS_TARGETING_REQUIRED' }, summary: targetingError };
  const governed = await defaultCapabilityRegistry.executeWithGovernance(
    name,
    rawArgs,
    {
      sessionId: options?.sessionId ?? 'default-session',
      initiator: options?.initiator ?? 'gateway_tool',
      signal: options?.signal,
      approvalGranted: options?.approvalGranted,
      userRequest: options?.userRequest,
    },
  );
  return {
    ok: governed.outcome.ok,
    data: governed.outcome.data,
    summary: governed.outcome.summary,
    mutatedStore: governed.outcome.mutatedStore,
  };
}
