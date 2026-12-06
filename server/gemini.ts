import crypto from 'node:crypto';
import {
  GoogleGenAI,
  LiveServerMessage,
  Modality,
  ThinkingLevel,
} from '@google/genai';
import type { WebSocket } from 'ws';
import {
  getSettings,
  upsertAgentRun,
  type StoredMemory,
  type StoredTask,
} from './storage.ts';
import { RuntimeEnvironmentObserver } from './context/adapters.ts';
import { sanitizeForCloudProvider } from './context/privacy.ts';
import { assembleEngineeredContext } from './context/retrieval.ts';
import {
  getSessionSnapshot,
  recordCompletedTurn,
  recordInterruptedTurn,
} from './context/sessionStore.ts';
import { retrieveRelevantMemories } from './memory/engine.ts';
import { extractLongTermMemoriesFromTurn } from './memory/extractor.ts';
import { defaultCapabilityRegistry } from './agent/registry.ts';
import { getDynamicToolDescriptors } from './tools.ts';
import type { AgentExecutionRun } from './agent/types.ts';

function getApiKey(): string | undefined {
  const key = process.env.GEMINI_API_KEY?.trim();
  return key && key.length > 0 ? key : undefined;
}

// Standard Gemini client for unary / streaming generateContent
let standardClient: GoogleGenAI | null = null;
// Dedicated v1beta client for Gemini Live API (BidiGenerateContent)
let liveClient: GoogleGenAI | null = null;

function getStandardClient(): GoogleGenAI | null {
  const apiKey = getApiKey();
  if (!apiKey) return null;
  if (!standardClient) {
    standardClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return standardClient;
}

function getLiveClient(): GoogleGenAI | null {
  const apiKey = getApiKey();
  if (!apiKey) return null;
  if (!liveClient) {
    liveClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return liveClient;
}

export function isGeminiConfigured(): boolean {
  return Boolean(getApiKey());
}

const SYSTEM_BASE_PROMPT = [
  'You are PROJECT X, a concise, composed, high-precision personal AI assistant.',
  'Respond directly and clearly with calm technical elegance. Keep responses focused and practical.',
  'Never claim to have executed external OS, smart-home, or third-party automation actions unless an explicit connected tool returned confirmation.',
].join(' ');

export async function generateLowLatencyResponse(params: {
  sessionId?: string;
  prompt: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  memories?: StoredMemory[];
  tasks?: StoredTask[];
}): Promise<{ text: string; model: string; latencyMs: number }> {
  const ai = getStandardClient();
  if (!ai) {
    const err = new Error('GEMINI_API_KEY is not configured on the server.');
    (err as Error & { statusCode?: number; code?: string }).statusCode = 503;
    (err as Error & { statusCode?: number; code?: string }).code = 'API_KEY_MISSING';
    throw err;
  }

  const workingMemory = await getSessionSnapshot(params.sessionId);
  const observer = new RuntimeEnvironmentObserver(workingMemory.sessionId);
  const [observations, settings] = await Promise.all([
    observer.capture({ channel: 'text' }),
    getSettings(),
  ]);

  const preRetrievedMemories =
    settings.includeMemoryContext && (params.memories?.length ?? 0) > 0
      ? await retrieveRelevantMemories({
          query: params.prompt,
          memories: params.memories,
          limit: 8,
          includePrivate: false,
          semanticSearchEnabled: settings.semanticSearchEnabled,
          activeTopic: workingMemory.activeTopic,
          projectHint: workingMemory.currentObjective,
        })
      : undefined;

  const engineered = assembleEngineeredContext({
    workingMemory,
    prompt: params.prompt,
    clientHistory: params.history,
    memories: params.memories ?? [],
    preRetrievedMemories,
    tasks: params.tasks ?? [],
    observations,
    tools: getDynamicToolDescriptors(),
    includeMemoryContext: settings.includeMemoryContext,
    channel: 'text',
  });

  const historyLines = engineered.history
    .map((msg) => `${msg.role === 'user' ? 'User' : 'PROJECT X'}: ${msg.content}`)
    .join('\n');

  const fullPrompt = historyLines
    ? `${historyLines}\nUser: ${engineered.sanitizedPrompt}\nPROJECT X:`
    : engineered.sanitizedPrompt;

  const startedAt = Date.now();
  const response = await ai.models.generateContent({
    model: 'gemini-3.1-flash-lite',
    contents: fullPrompt,
    config: {
      systemInstruction: engineered.systemInstruction,
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.MINIMAL,
      },
    },
  });

  const text = (response.text ?? '').trim();
  if (!text) {
    throw new Error('Empty response returned from gemini-3.1-flash-lite.');
  }

  await recordCompletedTurn({
    sessionId: workingMemory.sessionId,
    userPrompt: params.prompt,
    assistantResponse: text,
    source: 'text',
  });

  await extractLongTermMemoriesFromTurn({
    userPrompt: params.prompt,
    assistantResponse: text,
    autoExtractEnabled: settings.autoExtractMemory,
    retentionDays: settings.memoryRetentionDays,
  });

  return {
    text,
    model: 'gemini-3.1-flash-lite',
    latencyMs: Date.now() - startedAt,
  };
}

export async function transcribeAudioFile(params: {
  base64Data: string;
  mimeType: string;
}): Promise<{ text: string; model: string; latencyMs: number }> {
  const ai = getStandardClient();
  if (!ai) {
    const err = new Error('GEMINI_API_KEY is not configured on the server.');
    (err as Error & { statusCode?: number; code?: string }).statusCode = 503;
    (err as Error & { statusCode?: number; code?: string }).code = 'API_KEY_MISSING';
    throw err;
  }

  const startedAt = Date.now();
  const response = await ai.models.generateContent({
    model: 'gemini-3.5-transcribe',
    contents: {
      parts: [
        {
          inlineData: {
            mimeType: params.mimeType,
            data: params.base64Data,
          },
        },
        {
          text: 'Transcribe this audio accurately. Return only the transcribed speech.',
        },
      ],
    },
  });

  return {
    text: (response.text ?? '').trim(),
    model: 'gemini-3.5-transcribe',
    latencyMs: Date.now() - startedAt,
  };
}

export async function executeLiveVoiceToolCalls(params: {
  functionCalls: Array<{
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  }>;
  sessionId: string;
  sendToolResponse: (payload: {
    functionResponses: Array<{
      id?: string;
      name: string;
      response: Record<string, unknown>;
    }>;
  }) => void;
  notifyClient: (msg: Record<string, unknown>) => void;
}): Promise<void> {
  const responses: Array<{
    id?: string;
    name: string;
    response: Record<string, unknown>;
  }> = [];

  for (const call of params.functionCalls) {
    const toolName = call.name;
    if (!toolName) continue;
    const rawArgs = call.args ?? {};
    params.notifyClient({ type: 'toolCall', name: toolName, args: rawArgs });

    const governed = await defaultCapabilityRegistry.executeWithGovernance(
      toolName,
      rawArgs,
      {
        sessionId: params.sessionId,
        initiator: 'live_voice',
      },
    );

    if (governed.requiresApproval) {
      const nowIso = new Date().toISOString();
      const cap = defaultCapabilityRegistry.get(toolName);
      const pendingRun: AgentExecutionRun = {
        id: crypto.randomUUID(),
        sessionId: params.sessionId,
        objective: `Voice request: ${toolName}`,
        state: 'AWAITING_APPROVAL',
        language: 'multilingual',
        primaryProvider: 'gemini',
        model: 'gemini-4-live',
        plan: [
          {
            stepId: 'step_0',
            index: 0,
            title: `Approve ${toolName}`,
            description: governed.approvalReason || 'Confirmation required',
            toolName,
            args: rawArgs,
            dependsOn: [],
            status: 'awaiting_approval',
            attempts: 1,
          },
        ],
        currentStepIndex: 0,
        observations: [],
        replansUsed: 0,
        maxReplans: 1,
        pendingApproval: {
          stepId: 'step_0',
          toolName,
          args: rawArgs,
          riskLevel: cap?.riskLevel ?? 'high',
          requiredPermissions: cap?.requiredPermissions ?? [],
          reason: governed.approvalReason || governed.outcome.summary,
          requestedAt: nowIso,
        },
        artifacts: [],
        verificationSummary: null,
        finalSummary: null,
        error: null,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        latencyMs: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
      };
      await upsertAgentRun(pendingRun);
      params.notifyClient({ type: 'approvalRequired', run: pendingRun });
      responses.push({
        id: call.id,
        name: toolName,
        response: {
          status: 'AWAITING_USER_APPROVAL',
          runId: pendingRun.id,
          message:
            'This action requires explicit user confirmation in the Tasks / Approvals interface before execution.',
        },
      });
      continue;
    }

    params.notifyClient({
      type: 'toolResult',
      name: toolName,
      ok: governed.outcome.ok,
      summary: governed.outcome.summary,
      mutatedStore: governed.outcome.mutatedStore,
      verified: governed.verification.verified,
    });

    const cleanJson = sanitizeForCloudProvider(
      JSON.stringify(governed.outcome.data),
    ).sanitizedText;
    let parsedData: Record<string, unknown>;
    try {
      parsedData = JSON.parse(cleanJson) as Record<string, unknown>;
    } catch {
      parsedData = { summary: sanitizeForCloudProvider(governed.outcome.summary).sanitizedText };
    }

    responses.push({
      id: call.id,
      name: toolName,
      response: {
        ok: governed.outcome.ok,
        verified: governed.verification.verified,
        errorCode: governed.outcome.errorCode ?? null,
        summary: sanitizeForCloudProvider(governed.outcome.summary).sanitizedText,
        ...parsedData,
      },
    });
  }

  if (responses.length > 0) {
    params.sendToolResponse({ functionResponses: responses });
  }
}

export async function handleLiveVoiceSocket(
  clientWs: WebSocket,
  options: {
    sessionId?: string;
    voiceName?: string;
    memories?: StoredMemory[];
    tasks?: StoredTask[];
  },
): Promise<void> {
  const liveAi = getLiveClient();
  if (!liveAi) {
    clientWs.send(
      JSON.stringify({
        type: 'error',
        code: 'API_KEY_MISSING',
        message: 'GEMINI_API_KEY is not configured on the server. Live voice requires an API key.',
      }),
    );
    clientWs.close(1008, 'API_KEY_MISSING');
    return;
  }

  const workingMemory = await getSessionSnapshot(options.sessionId);
  const observer = new RuntimeEnvironmentObserver(workingMemory.sessionId);
  const [observations, settings] = await Promise.all([
    observer.capture({
      channel: 'live-voice',
      voiceMode: 'live-voice',
    }),
    getSettings(),
  ]);
  const liveMemoryQuery =
    workingMemory.currentObjective ||
    workingMemory.activeTopic ||
    'user preferences projects context';
  const preRetrievedMemories =
    settings.includeMemoryContext && (options.memories?.length ?? 0) > 0
      ? await retrieveRelevantMemories({
          query: liveMemoryQuery,
          memories: options.memories,
          limit: 8,
          includePrivate: false,
          semanticSearchEnabled: settings.semanticSearchEnabled,
          activeTopic: workingMemory.activeTopic,
          projectHint: workingMemory.currentObjective,
        })
      : undefined;
  const engineered = assembleEngineeredContext({
    workingMemory,
    prompt: workingMemory.currentObjective || 'Live voice session initiated',
    memories: options.memories ?? [],
    preRetrievedMemories,
    tasks: options.tasks ?? [],
    observations,
    tools: getDynamicToolDescriptors(),
    includeMemoryContext: Boolean(
      settings.includeMemoryContext && options.memories && options.memories.length > 0,
    ),
    channel: 'live-voice',
  });
  const recentVoiceHistory =
    engineered.history.length > 0
      ? `\n\n[Recent Conversation Context]\n${engineered.history
          .slice(-6)
          .map((m) => `${m.role === 'user' ? 'User' : 'PROJECT X'}: ${m.content}`)
          .join('\n')}`
      : '';

  const voiceName = options.voiceName || 'Zephyr';
  const liveDeclarations = settings.enableTools
    ? defaultCapabilityRegistry.getGeminiFunctionDeclarations()
    : [];
  let closed = false;
  let liveInputAccum = '';
  let liveOutputAccum = '';
  let liveToolsUsed: string[] = [];

  try {
    const session = await liveAi.live.connect({
      model: 'gemini-4-live',
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName },
          },
        },
        tools:
          liveDeclarations.length > 0
            ? [{ functionDeclarations: liveDeclarations }]
            : undefined,
        systemInstruction: `${engineered.systemInstruction || SYSTEM_BASE_PROMPT}${recentVoiceHistory}`,
      },
      callbacks: {
        onmessage: (message: LiveServerMessage) => {
          if (closed || clientWs.readyState !== 1) return;
          const content = message.serverContent;

          if (message.toolCall?.functionCalls?.length) {
            for (const fc of message.toolCall.functionCalls) {
              if (fc.name) liveToolsUsed.push(fc.name);
            }
            void executeLiveVoiceToolCalls({
              functionCalls: message.toolCall.functionCalls,
              sessionId: workingMemory.sessionId,
              sendToolResponse: (payload) => session.sendToolResponse(payload),
              notifyClient: (msg) => {
                if (!closed && clientWs.readyState === 1) {
                  clientWs.send(JSON.stringify(msg));
                }
              },
            });
          }

          if (content?.inputTranscription?.text) {
            liveInputAccum += content.inputTranscription.text;
            clientWs.send(
              JSON.stringify({
                type: 'inputTranscript',
                text: content.inputTranscription.text,
              }),
            );
          }

          if (content?.outputTranscription?.text) {
            liveOutputAccum += content.outputTranscription.text;
            clientWs.send(
              JSON.stringify({
                type: 'outputTranscript',
                text: content.outputTranscription.text,
              }),
            );
          }

          for (const part of content?.modelTurn?.parts ?? []) {
            if (part.inlineData?.data) {
              clientWs.send(
                JSON.stringify({
                  type: 'audio',
                  data: part.inlineData.data,
                }),
              );
            }
          }

          if (content?.interrupted) {
            const promptSnapshot = liveInputAccum.trim() || '(voice input)';
            const partialSnapshot = liveOutputAccum.trim();
            liveInputAccum = '';
            liveOutputAccum = '';
            liveToolsUsed = [];
            void recordInterruptedTurn({
              sessionId: workingMemory.sessionId,
              userPrompt: promptSnapshot,
              partialResponse: partialSnapshot,
              source: 'live-voice',
            });
            clientWs.send(JSON.stringify({ type: 'interrupted' }));
          }

          if (content?.turnComplete) {
            const finalIn = liveInputAccum.trim();
            const finalOut = liveOutputAccum.trim();
            const usedToolsSnapshot = Array.from(new Set(liveToolsUsed));
            liveInputAccum = '';
            liveOutputAccum = '';
            liveToolsUsed = [];
            if (finalIn || finalOut) {
              void recordCompletedTurn({
                sessionId: workingMemory.sessionId,
                userPrompt: finalIn || '(voice input)',
                assistantResponse: finalOut || '(audio response)',
                source: 'live-voice',
                toolsUsed: usedToolsSnapshot,
                interrupted: false,
              }).then(() =>
                extractLongTermMemoriesFromTurn({
                  userPrompt: finalIn || '',
                  assistantResponse: finalOut || '',
                  autoExtractEnabled: settings.autoExtractMemory,
                  retentionDays: settings.memoryRetentionDays,
                }),
              );
            }
            clientWs.send(JSON.stringify({ type: 'turnComplete' }));
          }
        },
        onerror: (err: unknown) => {
          if (closed || clientWs.readyState !== 1) return;
          clientWs.send(
            JSON.stringify({
              type: 'error',
              message: err instanceof Error ? err.message : 'Live session error occurred.',
            }),
          );
        },
        onclose: () => {
          if (!closed && clientWs.readyState === 1) {
            clientWs.send(JSON.stringify({ type: 'sessionClosed' }));
            clientWs.close();
          }
        },
      },
    });

    if (clientWs.readyState === 1) {
      clientWs.send(JSON.stringify({ type: 'ready', model: 'gemini-4-live' }));
    }

    clientWs.on('message', (raw) => {
      try {
        const payload = JSON.parse(raw.toString()) as {
          audio?: string;
          text?: string;
        };
        if (payload.audio) {
          session.sendRealtimeInput({
            audio: { data: payload.audio, mimeType: 'audio/pcm;rate=16000' },
          });
        } else if (payload.text) {
          session.sendRealtimeInput({
            text: payload.text,
          });
        }
      } catch {
        // Ignore malformed frame
      }
    });

    clientWs.on('close', () => {
      closed = true;
      try {
        session.close();
      } catch {
        // Already closed
      }
    });
  } catch (err) {
    if (clientWs.readyState === 1) {
      clientWs.send(
        JSON.stringify({
          type: 'error',
          message: err instanceof Error ? err.message : 'Failed to connect to gemini-4-live.',
        }),
      );
      clientWs.close(1011, 'LIVE_CONNECT_FAILED');
    }
  }
}

export async function handleLiveTranscribeSocket(clientWs: WebSocket): Promise<void> {
  const liveAi = getLiveClient();
  if (!liveAi) {
    clientWs.send(
      JSON.stringify({
        type: 'error',
        code: 'API_KEY_MISSING',
        message: 'GEMINI_API_KEY is not configured on the server. Live transcription requires an API key.',
      }),
    );
    clientWs.close(1008, 'API_KEY_MISSING');
    return;
  }

  let closed = false;

  try {
    const session = await liveAi.live.connect({
      model: 'gemini-3.5-transcribe-live',
      config: {
        responseModalities: [Modality.TEXT],
        inputAudioTranscription: {
          languageCodes: [],
        },
      },
      callbacks: {
        onmessage: (message: LiveServerMessage) => {
          if (closed || clientWs.readyState !== 1) return;
          const content = message.serverContent;

          if (content?.interimInputTranscription?.text) {
            clientWs.send(
              JSON.stringify({
                type: 'interimTranscript',
                text: content.interimInputTranscription.text,
              }),
            );
          }

          if (content?.inputTranscription?.text) {
            clientWs.send(
              JSON.stringify({
                type: 'transcript',
                text: content.inputTranscription.text,
              }),
            );
          }
        },
        onerror: (err: unknown) => {
          if (closed || clientWs.readyState !== 1) return;
          clientWs.send(
            JSON.stringify({
              type: 'error',
              message: err instanceof Error ? err.message : 'Live transcription error occurred.',
            }),
          );
        },
        onclose: () => {
          if (!closed && clientWs.readyState === 1) {
            clientWs.send(JSON.stringify({ type: 'sessionClosed' }));
            clientWs.close();
          }
        },
      },
    });

    if (clientWs.readyState === 1) {
      clientWs.send(JSON.stringify({ type: 'ready', model: 'gemini-3.5-transcribe-live' }));
    }

    clientWs.on('message', (raw) => {
      try {
        const payload = JSON.parse(raw.toString()) as { audio?: string };
        if (payload.audio) {
          session.sendRealtimeInput({
            audio: { data: payload.audio, mimeType: 'audio/pcm;rate=16000' },
          });
        }
      } catch {
        // Ignore malformed frame
      }
    });

    clientWs.on('close', () => {
      closed = true;
      try {
        session.close();
      } catch {
        // Already closed
      }
    });
  } catch (err) {
    if (clientWs.readyState === 1) {
      clientWs.send(
        JSON.stringify({
          type: 'error',
          message: err instanceof Error ? err.message : 'Failed to connect to gemini-3.5-transcribe-live.',
        }),
      );
      clientWs.close(1011, 'LIVE_TRANSCRIBE_FAILED');
    }
  }
}
