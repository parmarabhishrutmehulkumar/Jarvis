import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { commandCenterRouter } from './server/commands/routes.ts';
import { claimDueReminders, CommandInputError, recordCompletedTextUsage, runInstantCommand, textBudgetReached } from './server/commands/center.ts';
import {
  createNote,
  createTask,
  createUploadedFile,
  deleteMemory,
  deleteNote,
  deleteTask,
  deleteUploadedFile,
  getAgentRun,
  getDynamicSkill,
  getGeneratedDocument,
  getSettings,
  listAgentRuns,
  listExecutionCheckpoints,
  listGeneratedDocuments,
  listMemories,
  listNotes,
  listRecoveryDiagnoses,
  listTasks,
  listUploadedFiles,
  updateMemory,
  updateNote,
  updateSettings,
  updateTaskStatus,
} from './server/storage.ts';
import {
  approveAgentRun,
  cancelActiveAgentRuns,
  cancelAgentRun,
  clearActiveFileEvidence,
  rejectAgentRun,
  resumeAgentRunFromCheckpoint,
  resumeObjectiveWithApprovedSkill,
  rollbackAgentRun,
} from './server/agent/orchestrator.ts';
import { approvalExpiresAt, approvalKey, ApprovalConflict } from './server/agent/approval.ts';
import { getDesktopApprovals, resolveDesktopApproval } from './server/agent/desktopApprovals.ts';
import {
  approveDynamicSkill,
  composeOrGenerateAndStageSkill,
  getDynamicSkillsOverview,
  recordAndAnalyzeCapabilityGap,
  rejectDynamicSkill,
  removeDynamicSkillRecord,
  revokeDynamicSkill,
  rollbackDynamicSkillVersion,
  setDynamicSkillEnabled,
  subscribeSkillEvents,
  syncApprovedSkillsToRegistry,
  updateDynamicSkillDefinition,
  validateAndTestExistingSkillRecord,
} from './server/skills/manager.ts';
import {
  probeSandboxAvailability,
  verifyOsSandboxRuntime,
} from './server/skills/sandbox.ts';
import { defaultServiceHealthMonitor } from './server/recovery/health.ts';
import { repairDynamicWorkflowSkill } from './server/recovery/skillRepair.ts';
import type { WorkflowStepSpec } from './server/skills/types.ts';
import {
  defaultCapabilityRegistry,
  getWindowsCompanionSpecification,
} from './server/agent/registry.ts';
import {
  AGENT_LIMITS,
  detectPromptInjectionSignals,
} from './server/agent/permissions.ts';
import {
  getMemoryMetrics,
  isMemoryActive,
  retrieveRelevantMemories,
  runMemoryMaintenance,
  upsertMemoryIntelligently,
} from './server/memory/engine.ts';
import { durableMemoryStorage } from './server/memory/storageAdapter.ts';
import type {
  MemoryCategory,
  MemoryType,
  ProjectXMemoryExportBundle,
} from './server/memory/types.ts';
import {
  generateLowLatencyResponse,
  handleLiveTranscribeSocket,
  handleLiveVoiceSocket,
  isGeminiConfigured,
  transcribeAudioFile,
} from './server/gemini.ts';
import {
  executeGatewayStream,
  getGatewayMetricsSummary,
  isProviderConfigured,
  PROVIDER_CATALOG,
  runProviderDiagnostics,
  type ProviderId,
} from './server/gateway.ts';
import {
  clearSessionObservations,
  recordSessionObservation,
} from './server/context/adapters.ts';
import {
  getSessionSnapshot,
  normalizeSessionId,
  recordInterruptedTurn,
  resetSession,
} from './server/context/sessionStore.ts';
import { defaultCompanionClient } from './server/companion/client.ts';
import { registerDesktopInterface } from './server/agent/desktopInterface.ts';
import {
  defaultLifecycleCoordinator,
  ProcessLockGuard,
  type LifecycleConfig,
} from './server/lifecycle/manager.ts';

const PORT = 3000;
const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/mp3',
  'audio/mpeg',
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/m4a',
  'audio/aac',
  'audio/flac',
]);

function writeSseEvent(
  res: express.Response,
  event: string,
  data: Record<string, unknown>,
): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function startServer() {
  const app = express();
  const desktopToken = process.env.PROJECT_X_DESKTOP_TOKEN;
  const host = process.env.PROJECT_X_BIND_HOST ?? '127.0.0.1';
  const localHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
  const allowedHosts = new Set([...localHosts, ...(process.env.PROJECT_X_ALLOWED_HOSTS ?? '').split(',')
    .map((name) => name.trim().toLowerCase()).filter((name) => /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i.test(name))]);
  const matchesRequest = (request: http.IncomingMessage, hosts: Set<string>) => {
    const requestHost = request.headers.host ?? '';
    return hosts.has(requestHost.toLowerCase()) &&
      (!request.headers.origin || request.headers.origin === `http://${requestHost}`);
  };
  const isTrustedLocalRequest = (request: http.IncomingMessage) => matchesRequest(request, localHosts);
  app.use((req, res, next) => {
    if (matchesRequest(req, allowedHosts)) next();
    else res.sendStatus(403);
  });
  app.use(express.json({ limit: '16mb' }));
  await syncApprovedSkillsToRegistry(defaultCapabilityRegistry);
  registerDesktopInterface();

  const initialSettings = await getSettings();
  defaultLifecycleCoordinator.updateConfig({
    wakeWordEnabled: initialSettings.wakeWordEnabled,
    wakePhrase: initialSettings.wakePhrase,
    wakeWordSensitivity: initialSettings.wakeWordSensitivity,
    inactivityTimeoutSeconds: initialSettings.inactivityTimeoutSeconds,
    continuousFollowUp: initialSettings.continuousFollowUp,
    activationChimeEnabled: initialSettings.activationChimeEnabled,
    autoStartOnWindowsLogin: initialSettings.autoStartOnWindowsLogin,
    minimizedTrayStartup: initialSettings.minimizedTrayStartup,
    lifecycleNotifications: initialSettings.lifecycleNotifications,
    micMuted: initialSettings.micMuted,
    micDevicePreferred: initialSettings.micDevicePreferred,
    postSpeechCooldownMs: initialSettings.postSpeechCooldownMs,
  });

  const processLock = new ProcessLockGuard();
  const lockStatus = await processLock.acquire();
  defaultLifecycleCoordinator.setSingleInstanceLockActive(lockStatus.acquired);
  if (!lockStatus.acquired) {
    throw new Error(`Another OPHION server instance is active (pid=${lockStatus.existingPid}).`);
  }

  let issuedBrowserLease: string | null = null;
  let microphoneHandoff = false;
  let activeVoiceSocket: { socket: import('ws').WebSocket; lease: string } | null = null;
  const voiceSockets = new Set<import('ws').WebSocket>();
  const assistantStreams = new Set<AbortController>();
  let disabledSaved: Promise<unknown> = Promise.resolve();
  const setDisabled = (disabled: boolean, source: string, remember = true) => {
    defaultCapabilityRegistry.setExecutionEnabled(!disabled);
    if (disabled) {
      issuedBrowserLease = null;
      for (const socket of voiceSockets) socket.terminate();
      for (const stream of assistantStreams) stream.abort();
    }
    if (remember) {
      disabledSaved = updateSettings({ assistantDisabled: disabled });
      void disabledSaved.catch((error) => console.error('Could not save OPHION disabled state:', error));
    }
    return defaultLifecycleCoordinator.setPaused(disabled, source);
  };
  if (initialSettings.assistantDisabled) setDisabled(true, 'startup', false);
  const isDisabled = () => defaultLifecycleCoordinator.getSnapshot().paused;
  const requireEnabled: express.RequestHandler = (_req, res, next) => {
    if (isDisabled()) res.status(403).json({ errorCode: 'ASSISTANT_DISABLED', error: 'OPHION is disabled.' });
    else next();
  };
  app.use('/api/assistant', requireEnabled);
  const isLocalCommandRequest = (req: express.Request) => isTrustedLocalRequest(req) &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
  app.use('/api/command-center', commandCenterRouter({ trusted: isLocalCommandRequest, enabled: () => !isDisabled() }));
  app.post(['/api/agent/runs/:id/approve', '/api/agent/runs/:id/rollback',
    '/api/agent/runs/:id/resume', '/api/agent/runs/:id/resume-with-skill'], requireEnabled);

  const unsubscribeCompanionLifecycle = defaultCompanionClient.subscribe((ev) => {
    if (process.connected && ['companion_connected', 'companion_disconnected'].includes(ev.type)) {
      process.send?.({ type: 'desktop-companion-status', connected: ev.type === 'companion_connected' }, () => {});
    }
    if (ev.type === 'companion_connected') {
      void (async () => {
        const lc = await defaultCompanionClient.getLifecycleStatus();
        if (lc?.disabled === true && !isDisabled()) setDisabled(true, 'companion');
        if (isDisabled() && lc?.disabled === false) {
          await defaultCompanionClient.sendLifecycleCommand('pause', {});
        }
        const currentCfg = defaultLifecycleCoordinator.getSnapshot().config;
        await defaultCompanionClient.updateLifecycleConfig({
          wakeWordEnabled: currentCfg.wakeWordEnabled,
          wakePhrase: currentCfg.wakePhrase,
          sensitivity: currentCfg.wakeWordSensitivity,
          muted: currentCfg.micMuted,
          postSpeechCooldownMs: currentCfg.postSpeechCooldownMs,
        });
        defaultLifecycleCoordinator.syncCompanionState({
          connected: true,
          wakeWordEngineReady: Boolean(lc?.wakeWordEngineReady),
          wakeWordBackend:
            typeof lc?.wakeWordBackend === 'string'
              ? lc.wakeWordBackend
              : 'openwakeword',
        });
      })();
    } else if (ev.type === 'companion_disconnected') {
      defaultLifecycleCoordinator.syncCompanionState({
        connected: false,
        wakeWordEngineReady: false,
        wakeWordBackend: 'standby_companion_required',
      });
    } else if (ev.type === 'wake_word_detected') {
      defaultLifecycleCoordinator.handleWakeWordDetection({
        phrase: typeof ev.phrase === 'string' ? ev.phrase : 'hey jarvis',
        confidence: typeof ev.confidence === 'number' ? ev.confidence : 0.75,
        source: typeof ev.source === 'string' ? ev.source : 'windows_companion',
      });
    } else if (ev.type === 'power_suspend') {
      defaultLifecycleCoordinator.handlePowerEvent(
        'suspend',
        typeof ev.detail === 'string' ? ev.detail : undefined,
      );
    } else if (ev.type === 'power_resume') {
      defaultLifecycleCoordinator.handlePowerEvent(
        'resume',
        typeof ev.detail === 'string' ? ev.detail : undefined,
      );
      defaultServiceHealthMonitor.recordSuccess('windows_companion');
    } else if (ev.type === 'mic_device_lost') {
      if (!microphoneHandoff && defaultLifecycleCoordinator.getSnapshot().micOwner !== 'browser_live_audio') {
        defaultLifecycleCoordinator.handleMicDeviceEvent(
          'lost',
          typeof ev.detail === 'string' ? ev.detail : undefined,
        );
      }
    } else if (ev.type === 'mic_device_restored') {
      if (!microphoneHandoff && defaultLifecycleCoordinator.getSnapshot().micOwner !== 'browser_live_audio') {
        defaultLifecycleCoordinator.handleMicDeviceEvent(
          'restored',
          typeof ev.detail === 'string' ? ev.detail : undefined,
        );
      }
    } else if (ev.type === 'tray_action') {
      const action = typeof ev.action === 'string' ? ev.action : '';
      if (action === 'activate') {
        defaultLifecycleCoordinator.activateManual('tray');
      } else if (action === 'standby') {
        defaultLifecycleCoordinator.enterStandby('manual', 'Returned to standby via tray.');
      } else if (action === 'mute') {
        defaultLifecycleCoordinator.setMuted(true, 'tray');
      } else if (action === 'unmute') {
        defaultLifecycleCoordinator.setMuted(false, 'tray');
      } else if (action === 'pause') {
        if (!isDisabled()) setDisabled(true, 'tray');
      } else if (action === 'resume') {
        if (isDisabled()) setDisabled(false, 'tray');
      }
    } else if (ev.type === 'emergency_stop') {
      if (!isDisabled()) setDisabled(true, 'companion');
    } else if (ev.type === 'lifecycle_updated' && ev.lifecycle && typeof ev.lifecycle === 'object') {
      const lc = ev.lifecycle as Record<string, unknown>;
      defaultLifecycleCoordinator.syncCompanionState({
        connected: defaultCompanionClient.isConnected(),
        wakeWordEngineReady:
          typeof lc.wakeWordEngineReady === 'boolean' ? lc.wakeWordEngineReady : undefined,
        wakeWordBackend:
          typeof lc.wakeWordBackend === 'string' ? lc.wakeWordBackend : undefined,
      });
    }
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'project-x' });
  });
  app.get('/api/desktop/ready', (req, res) => {
    res.sendStatus(desktopToken && req.get('X-Project-X-Desktop') === desktopToken ? 204 : 404);
  });

  app.get('/api/system/capabilities', (_req, res) => {
    const geminiConfigured = isGeminiConfigured();
    const groqConfigured = isProviderConfigured('groq');
    const companion = defaultCompanionClient.getStatus();

    res.json({
      geminiConfigured,
      groqConfigured,
      models: {
        lowLatencyChat: 'gemini-3.1-flash-lite',
        liveVoice: 'gemini-4-live',
        liveTranscribe: 'gemini-3.5-transcribe-live',
        fileTranscribe: 'gemini-3.5-transcribe',
      },
      providerCatalog: PROVIDER_CATALOG,
      skills: [
        {
          id: 'cloud-llm-gemini',
          name: 'Google Gemini Gateway',
          category: 'provider',
          description:
            'Streaming multi-turn reasoning and structured tool calling across Gemini models.',
          status: geminiConfigured ? 'configured' : 'unconfigured',
          modelOrEngine: 'gemini-4-hydrogen · gemini-3.1-flash-lite',
        },
        {
          id: 'cloud-llm-groq',
          name: 'Groq Inference Gateway',
          category: 'provider',
          description:
            'High-speed streaming inference, tool calling, and fallback routing via Groq API.',
          status: groqConfigured ? 'configured' : 'unconfigured',
          modelOrEngine: 'llama-3.3-70b-versatile · llama-3.1-8b-instant',
        },
        {
          id: 'live-voice-stream',
          name: 'Real-Time Voice Conversation',
          category: 'speech',
          description:
            'Full-duplex 16kHz input / 24kHz output PCM audio dialogue over WebSocket.',
          status: geminiConfigured ? 'configured' : 'unconfigured',
          modelOrEngine: 'gemini-4-live',
        },
        {
          id: 'live-speech-transcribe',
          name: 'Live Audio Transcription',
          category: 'speech',
          description: 'Streaming multilingual speech-to-text capture via WebSocket.',
          status: geminiConfigured ? 'configured' : 'unconfigured',
          modelOrEngine: 'gemini-3.5-transcribe-live',
        },
        {
          id: 'file-audio-transcribe',
          name: 'Audio File Transcription',
          category: 'speech',
          description: 'Batch transcription for uploaded or pre-recorded audio clips.',
          status: geminiConfigured ? 'configured' : 'unconfigured',
          modelOrEngine: 'gemini-3.5-transcribe',
        },
        {
          id: 'local-speech-synthesis',
          name: 'Local Speech Synthesis',
          category: 'speech',
          description:
            'Browser-native Web Speech synthesis for text responses when enabled.',
          status: 'browser_dependent',
          modelOrEngine: 'window.speechSynthesis',
        },
        {
          id: 'structured-memory-store',
          name: 'Persistent Memory & Task Intelligence',
          category: 'memory',
          description:
            'Semantic, episodic, and procedural long-term memory with automatic extraction, deduplication, conflict resolution, and durable local persistence.',
          status: 'configured',
          modelOrEngine: 'Semantic + Recency + Importance Engine · Local JSON Store',
        },
        {
          id: 'agentic-orchestration-engine',
          name: 'Agentic Orchestration & Dynamic Capability Registry',
          category: 'automation',
          description:
            'Objective-driven planning, deterministic permission gating, bounded retries/replanning, verification hooks, and live tool execution.',
          status: 'configured',
          modelOrEngine: `${defaultCapabilityRegistry.listCallableCapabilities().length} Active Capabilities · Deterministic Policy Kernel`,
        },
        {
          id: 'computer-automation',
          name: 'Windows Companion & Local OS Bridge',
          category: 'automation',
          description: companion.connected
            ? `Connected to ${companion.machineName ?? 'Windows host'} (${companion.capabilityCount} real Windows tools: UI Automation, Playwright browser, confined documents/PDF/Excel/Word, dev workspace controls, and policy-gated screen understanding).`
            : 'Local Windows UI Automation, Playwright browser control, document/dev-workspace management, and policy-gated screen understanding. Start windows-companion on your Windows 11 PC to connect.',
          status: companion.connected ? 'configured' : 'planned',
          modelOrEngine: companion.connected
            ? `Protocol ${companion.protocolVersion ?? '1.1.0'} · ${companion.capabilityCount} Live Windows Tools`
            : 'Windows Companion Disconnected (Local Setup Required)',
        },
      ],
      storageCapabilities: {
        backendName: durableMemoryStorage.backendName,
        durableAcrossRestarts: durableMemoryStorage.durableAcrossRestarts,
        windowsCompanionConnected: companion.connected,
        requiresWindowsCompanionForOsSync:
          durableMemoryStorage.requiresWindowsCompanionForOsSync,
      },
    });
  });

  // Streaming multi-provider gateway endpoint (SSE)
  app.post('/api/assistant/stream', async (req, res) => {
    const body = req.body as {
      sessionId?: unknown;
      prompt?: unknown;
      history?: unknown;
      provider?: unknown;
      model?: unknown;
      includeMemoryContext?: unknown;
      enableFallback?: unknown;
      enableTools?: unknown;
      maxContextTokens?: unknown;
    };

    if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
      res.status(400).json({ error: 'Prompt must be a non-empty string.' });
      return;
    }

    const storedSettings = await getSettings();
    const sessionId =
      typeof body.sessionId === 'string'
        ? normalizeSessionId(body.sessionId)
        : 'default-session';
    const maxContextTokens =
      typeof body.maxContextTokens === 'number' &&
      Number.isFinite(body.maxContextTokens)
        ? body.maxContextTokens
        : undefined;
    const prompt = body.prompt.trim().slice(0, 12000);
    const history = Array.isArray(body.history)
      ? body.history
          .filter(
            (item): item is { role: 'user' | 'assistant'; content: string } =>
              Boolean(item) &&
              typeof item === 'object' &&
              ((item as { role?: unknown }).role === 'user' ||
                (item as { role?: unknown }).role === 'assistant') &&
              typeof (item as { content?: unknown }).content === 'string',
          )
          .slice(-20)
      : [];

    const primaryProvider: ProviderId =
      body.provider === 'gemini' || body.provider === 'groq'
        ? body.provider
        : storedSettings.aiProvider;

    const requestedModel =
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim().slice(0, 120)
        : undefined;

    const geminiModel =
      primaryProvider === 'gemini' && requestedModel
        ? requestedModel
        : storedSettings.geminiModel;
    const groqModel =
      primaryProvider === 'groq' && requestedModel
        ? requestedModel
        : storedSettings.groqModel;

    const includeMemory =
      typeof body.includeMemoryContext === 'boolean'
        ? body.includeMemoryContext
        : storedSettings.includeMemoryContext;
    const enableFallback =
      typeof body.enableFallback === 'boolean'
        ? body.enableFallback
        : storedSettings.enableFallback;
    const enableTools =
      typeof body.enableTools === 'boolean'
        ? body.enableTools
        : storedSettings.enableTools;

    const [memories, tasks] = await Promise.all([
      includeMemory ? listMemories() : Promise.resolve([]),
      listTasks(),
    ]);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const abortController = new AbortController();
    if (isDisabled()) {
      res.end();
      return;
    }
    assistantStreams.add(abortController);
    res.on('close', () => {
      assistantStreams.delete(abortController);
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    try {
      if (enableTools && isLocalCommandRequest(req) && req.get('Origin') === `http://${req.get('Host')}`) {
        const local = await runInstantCommand(prompt, {
          sessionId, signal: abortController.signal, enabled: () => !isDisabled(),
          callbacks: {
            onRunUpdate: (run) => writeSseEvent(res, 'agent_run', { run }),
            onApprovalRequired: (run) => writeSseEvent(res, 'approval_required', { run }),
            onToolCall: (event) => writeSseEvent(res, 'tool_call', event),
            onToolResult: (event) => writeSseEvent(res, 'tool_result', event),
          },
        });
        if (local) {
          writeSseEvent(res, 'delta', { text: local.message });
          writeSseEvent(res, 'done', { model: 'local-windows-control', finishReason: local.run?.state ?? 'COMPLETED' });
          res.end();
          return;
        }
      }
      if (await textBudgetReached()) {
        writeSseEvent(res, 'error', { message: 'The estimated daily text limit has been reached. Local commands remain available.',
          code: 'TEXT_BUDGET_REACHED', statusCode: 429, retryable: false });
        res.end();
        return;
      }
      const result = await executeGatewayStream({
        sessionId,
        prompt,
        history,
        memories,
        tasks,
        includeMemoryContext: includeMemory,
        autoExtractMemory: storedSettings.autoExtractMemory,
        semanticSearchEnabled: storedSettings.semanticSearchEnabled,
        memoryRetentionDays: storedSettings.memoryRetentionDays,
        maxContextTokens,
        primaryProvider,
        geminiModel,
        groqModel,
        enableFallback,
        enableTools,
        timeoutMs: storedSettings.requestTimeoutMs,
        maxRetries: storedSettings.maxRetries,
        clientSignal: abortController.signal,
        callbacks: {
          onContextPrepared: (ctx) =>
            writeSseEvent(res, 'context', ctx as unknown as Record<string, unknown>),
          onLifecycle: (ev) => writeSseEvent(res, 'lifecycle', ev),
          onToolCall: (ev) => writeSseEvent(res, 'tool_call', ev),
          onToolResult: (ev) => writeSseEvent(res, 'tool_result', ev),
          onAgentRun: (run) =>
            writeSseEvent(res, 'agent_run', { run }),
          onApprovalRequired: (run) =>
            writeSseEvent(res, 'approval_required', { run }),
          onDelta: (text) => writeSseEvent(res, 'delta', { text }),
        },
      });
      await recordCompletedTextUsage(result.model, result.usage.promptTokens, result.usage.completionTokens)
        .catch(() => console.warn('Could not save Command Center text usage.'));

      writeSseEvent(res, 'done', {
        provider: result.provider,
        model: result.model,
        fallbackUsed: result.fallbackUsed,
        fallbackFrom: result.fallbackFrom,
        retries: result.retries,
        latencyMs: result.latencyMs,
        ttftMs: result.ttftMs,
        usage: result.usage,
        toolsUsed: result.toolsUsed,
        finishReason: result.finishReason,
        context: result.context,
        agentRun: result.agentRun,
      });
      res.end();
    } catch (err) {
      const statusCode =
        typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
            : err instanceof CommandInputError ? 400 : 500;
      const code =
        typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'GATEWAY_ERROR';
      const retryable = Boolean((err as { retryable?: unknown }).retryable);

      if (!res.writableEnded && !res.destroyed) {
        writeSseEvent(res, 'error', {
          message:
            err instanceof Error ? err.message : 'AI gateway request failed.',
          code,
          statusCode,
          retryable,
        });
        res.end();
      }
    }
  });

  // Unary low-latency text endpoint (retained for compatibility)
  app.post('/api/assistant/respond', async (req, res) => {
    try {
      const body = req.body as {
        sessionId?: unknown;
        prompt?: unknown;
        history?: unknown;
        includeMemoryContext?: unknown;
      };
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
        res.status(400).json({ error: 'Prompt must be a non-empty string.' });
        return;
      }
      const sessionId =
        typeof body.sessionId === 'string'
          ? normalizeSessionId(body.sessionId)
          : 'default-session';
      const prompt = body.prompt.trim().slice(0, 8000);
      const history = Array.isArray(body.history)
        ? body.history
            .filter(
              (item): item is { role: 'user' | 'assistant'; content: string } =>
                Boolean(item) &&
                typeof item === 'object' &&
                ((item as { role?: unknown }).role === 'user' ||
                  (item as { role?: unknown }).role === 'assistant') &&
                typeof (item as { content?: unknown }).content === 'string',
            )
            .slice(-12)
        : [];

      const includeMemory = body.includeMemoryContext !== false;
      const [memories, tasks] = await Promise.all([
        includeMemory ? listMemories() : Promise.resolve([]),
        listTasks(),
      ]);

      const result = await generateLowLatencyResponse({
        sessionId,
        prompt,
        history,
        memories,
        tasks,
      });
      res.json(result);
    } catch (err) {
      const status =
        typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 500;
      const code =
        typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'GENERATION_FAILED';
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to generate response.',
        code,
      });
    }
  });

  // Gateway diagnostics and metrics
  app.post('/api/gateway/diagnostics', async (_req, res) => {
    const settings = await getSettings();
    const diagnostics = await runProviderDiagnostics({
      geminiModel: settings.geminiModel,
      groqModel: settings.groqModel,
    });
    res.json({ diagnostics });
  });

  app.get('/api/gateway/metrics', (_req, res) => {
    res.json({ metrics: getGatewayMetricsSummary() });
  });

  // Audio file transcription endpoint
  app.post('/api/audio/transcribe', async (req, res) => {
    try {
      const body = req.body as { base64Data?: unknown; mimeType?: unknown };
      if (typeof body.base64Data !== 'string' || !body.base64Data.trim()) {
        res.status(400).json({ error: 'Audio data is required.' });
        return;
      }
      if (typeof body.mimeType !== 'string') {
        res.status(400).json({ error: 'Audio MIME type is required.' });
        return;
      }
      const normalizedMime = body.mimeType.split(';')[0].trim().toLowerCase();
      if (!ALLOWED_AUDIO_MIME_TYPES.has(normalizedMime)) {
        res.status(400).json({
          error: `Unsupported audio format: ${normalizedMime}`,
        });
        return;
      }

      const result = await transcribeAudioFile({
        base64Data: body.base64Data.trim(),
        mimeType: normalizedMime,
      });
      res.json(result);
    } catch (err) {
      const status =
        typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Failed to transcribe audio.',
      });
    }
  });

  // Context Engineering session & observation routes
  app.get('/api/context/session', async (req, res) => {
    const rawId =
      typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    const session = await getSessionSnapshot(rawId);
    res.json({ session });
  });

  app.post('/api/context/reset', async (req, res) => {
    const body = (req.body ?? {}) as { sessionId?: unknown };
    const sessionId =
      typeof body.sessionId === 'string'
        ? normalizeSessionId(body.sessionId)
        : 'default-session';
    clearSessionObservations(sessionId);
    const session = await resetSession(sessionId);
    res.json({ session });
  });

  app.post('/api/context/interruption', async (req, res) => {
    const body = (req.body ?? {}) as {
      sessionId?: unknown;
      userPrompt?: unknown;
      partialResponse?: unknown;
      source?: unknown;
    };
    const sessionId =
      typeof body.sessionId === 'string'
        ? normalizeSessionId(body.sessionId)
        : 'default-session';
    const userPrompt =
      typeof body.userPrompt === 'string' ? body.userPrompt.slice(0, 2000) : '';
    const partialResponse =
      typeof body.partialResponse === 'string'
        ? body.partialResponse.slice(0, 4000)
        : '';
    const source = body.source === 'live-voice' ? 'live-voice' : 'text';
    const session = await recordInterruptedTurn({
      sessionId,
      userPrompt,
      partialResponse,
      source,
    });
    res.json({ session });
  });

  app.post('/api/context/observe', async (req, res) => {
    const body = (req.body ?? {}) as {
      sessionId?: unknown;
      source?: unknown;
      label?: unknown;
      summary?: unknown;
      sensitivity?: unknown;
    };
    if (
      typeof body.label !== 'string' ||
      !body.label.trim() ||
      typeof body.summary !== 'string' ||
      !body.summary.trim()
    ) {
      res.status(400).json({ error: 'Observation label and summary are required.' });
      return;
    }
    const sessionId =
      typeof body.sessionId === 'string'
        ? normalizeSessionId(body.sessionId)
        : 'default-session';
    const source =
      body.source === 'audio' ||
      body.source === 'workspace' ||
      body.source === 'client'
        ? body.source
        : 'runtime';
    const sensitivity = body.sensitivity === 'private' ? 'private' : 'standard';
    const observation = recordSessionObservation(sessionId, {
      source,
      label: body.label,
      summary: body.summary,
      sensitivity,
    });
    res.status(201).json({ observation });
  });

  // Memory CRUD, search, maintenance, export/import, and metrics routes
  app.get('/api/memory', async (req, res) => {
    const includeSuperseded = req.query.includeSuperseded === 'true';
    const includeExpired = req.query.includeExpired === 'true';
    const categoryFilter =
      typeof req.query.category === 'string' ? req.query.category : undefined;
    const typeFilter =
      typeof req.query.memoryType === 'string' ? req.query.memoryType : undefined;
    const confidenceFilter =
      typeof req.query.confidence === 'string' ? req.query.confidence : undefined;
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';

    if (query) {
      const settings = await getSettings();
      const retrieved = await retrieveRelevantMemories({
        query,
        limit: 50,
        includePrivate: true,
        semanticSearchEnabled: settings.semanticSearchEnabled,
      });
      const items = retrieved.results
        .map((r) => r.memory)
        .filter((m) => {
          if (categoryFilter && m.category !== categoryFilter) return false;
          if (typeFilter && m.memoryType !== typeFilter) return false;
          if (confidenceFilter && m.confidence !== confidenceFilter) return false;
          return true;
        });
      res.json({
        items,
        retrievalLatencyMs: retrieved.retrievalLatencyMs,
        usedSemanticEmbeddings: retrieved.usedSemanticEmbeddings,
        tokenEstimate: retrieved.tokenEstimate,
        metrics: getMemoryMetrics(),
      });
      return;
    }

    const all = await listMemories();
    const nowMs = Date.now();
    const items = all.filter((m) => {
      if (!includeSuperseded && m.supersededBy) return false;
      if (!includeExpired && m.expiresAt && Date.parse(m.expiresAt) <= nowMs) return false;
      if (!includeSuperseded && !includeExpired && !isMemoryActive(m, nowMs)) return false;
      if (categoryFilter && m.category !== categoryFilter) return false;
      if (typeFilter && m.memoryType !== typeFilter) return false;
      if (confidenceFilter && m.confidence !== confidenceFilter) return false;
      return true;
    });
    res.json({ items, metrics: getMemoryMetrics() });
  });

  app.post('/api/memory/search', async (req, res) => {
    const body = (req.body ?? {}) as {
      query?: unknown;
      limit?: unknown;
      memoryType?: unknown;
      category?: unknown;
    };
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const limit =
      typeof body.limit === 'number' && Number.isFinite(body.limit)
        ? Math.max(1, Math.min(30, Math.round(body.limit)))
        : 12;
    const settings = await getSettings();
    const retrieved = await retrieveRelevantMemories({
      query,
      limit,
      includePrivate: true,
      semanticSearchEnabled: settings.semanticSearchEnabled,
    });
    const filtered = retrieved.results.filter((entry) => {
      if (typeof body.category === 'string' && entry.memory.category !== body.category) {
        return false;
      }
      if (typeof body.memoryType === 'string' && entry.memory.memoryType !== body.memoryType) {
        return false;
      }
      return true;
    });
    res.json({
      items: filtered,
      retrievalLatencyMs: retrieved.retrievalLatencyMs,
      usedSemanticEmbeddings: retrieved.usedSemanticEmbeddings,
      tokenEstimate: retrieved.tokenEstimate,
      metrics: getMemoryMetrics(),
    });
  });

  app.post('/api/memory', async (req, res) => {
    const body = req.body as {
      title?: unknown;
      content?: unknown;
      category?: unknown;
      memoryType?: unknown;
      sensitivity?: unknown;
      confidence?: unknown;
      importance?: unknown;
      projectName?: unknown;
      tags?: unknown;
      conflictKey?: unknown;
      expiresAt?: unknown;
      expiresInDays?: unknown;
    };
    if (
      typeof body.title !== 'string' ||
      !body.title.trim() ||
      typeof body.content !== 'string' ||
      !body.content.trim()
    ) {
      res.status(400).json({ error: 'Title and content are required.' });
      return;
    }

    const validCats = new Set<MemoryCategory>([
      'preference',
      'fact',
      'context',
      'project',
      'decision',
      'procedure',
    ]);
    const validTypes = new Set<MemoryType>([
      'semantic',
      'episodic',
      'procedural',
    ]);

    const category: MemoryCategory =
      typeof body.category === 'string' && validCats.has(body.category as MemoryCategory)
        ? (body.category as MemoryCategory)
        : 'context';
    const memoryType: MemoryType | undefined =
      typeof body.memoryType === 'string' && validTypes.has(body.memoryType as MemoryType)
        ? (body.memoryType as MemoryType)
        : undefined;
    const sensitivity = body.sensitivity === 'private' ? 'private' : 'standard';
    const confidence = body.confidence === 'inferred' ? 'inferred' : 'confirmed';
    const importance =
      typeof body.importance === 'number' && Number.isFinite(body.importance)
        ? Math.max(1, Math.min(5, Math.round(body.importance)))
        : 3;
    const projectName =
      typeof body.projectName === 'string' && body.projectName.trim()
        ? body.projectName.trim().slice(0, 80)
        : undefined;
    const conflictKey =
      typeof body.conflictKey === 'string' && body.conflictKey.trim()
        ? body.conflictKey.trim().slice(0, 80)
        : undefined;
    const tags = Array.isArray(body.tags)
      ? body.tags.filter((t): t is string => typeof t === 'string').slice(0, 12)
      : [];

    let expiresAt: string | null = null;
    if (typeof body.expiresAt === 'string' && body.expiresAt.trim()) {
      expiresAt = body.expiresAt.trim();
    } else if (
      typeof body.expiresInDays === 'number' &&
      Number.isFinite(body.expiresInDays) &&
      body.expiresInDays > 0
    ) {
      expiresAt = new Date(
        Date.now() + body.expiresInDays * 24 * 60 * 60 * 1000,
      ).toISOString();
    }

    const outcome = await upsertMemoryIntelligently({
      title: body.title.trim().slice(0, 120),
      content: body.content.trim().slice(0, 2000),
      category,
      memoryType,
      sensitivity,
      confidence,
      certaintyScore: confidence === 'confirmed' ? 1.0 : 0.72,
      importance,
      source: 'user',
      projectName,
      tags,
      conflictKey,
      expiresAt,
    });
    res.status(201).json({
      item: outcome.record,
      action: outcome.action,
      supersededId: outcome.supersededId,
    });
  });

  app.patch('/api/memory/:id', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const validCats = new Set<MemoryCategory>([
      'preference',
      'fact',
      'context',
      'project',
      'decision',
      'procedure',
    ]);
    const validTypes = new Set<MemoryType>([
      'semantic',
      'episodic',
      'procedural',
    ]);
    const patch: Parameters<typeof updateMemory>[1] = {};

    if (typeof body.title === 'string' && body.title.trim()) {
      patch.title = body.title.trim().slice(0, 120);
    }
    if (typeof body.content === 'string' && body.content.trim()) {
      patch.content = body.content.trim().slice(0, 2000);
    }
    if (typeof body.category === 'string' && validCats.has(body.category as MemoryCategory)) {
      patch.category = body.category as MemoryCategory;
    }
    if (typeof body.memoryType === 'string' && validTypes.has(body.memoryType as MemoryType)) {
      patch.memoryType = body.memoryType as MemoryType;
    }
    if (body.sensitivity === 'standard' || body.sensitivity === 'private') {
      patch.sensitivity = body.sensitivity;
    }
    if (body.confidence === 'confirmed' || body.confidence === 'inferred') {
      patch.confidence = body.confidence;
      patch.certaintyScore = body.confidence === 'confirmed' ? 1.0 : 0.72;
    }
    if (typeof body.importance === 'number' && Number.isFinite(body.importance)) {
      patch.importance = Math.max(1, Math.min(5, Math.round(body.importance)));
    }
    if (typeof body.projectName === 'string') {
      patch.projectName = body.projectName.trim().slice(0, 80) || undefined;
    }
    if (Array.isArray(body.tags)) {
      patch.tags = body.tags.filter((t): t is string => typeof t === 'string').slice(0, 12);
    }
    if (body.expiresAt === null || typeof body.expiresAt === 'string') {
      patch.expiresAt = body.expiresAt;
    }

    const updated = await updateMemory(req.params.id, patch);
    if (!updated) {
      res.status(404).json({ error: 'Memory entry not found.' });
      return;
    }
    res.json({ item: updated });
  });

  app.get('/api/memory/export', async (req, res) => {
    const excludePrivate = req.query.excludePrivate === 'true';
    const bundle = await durableMemoryStorage.exportBundle({
      includePrivate: !excludePrivate,
    });
    res.json(bundle);
  });

  app.post('/api/memory/import', async (req, res) => {
    try {
      const bundle = req.body as ProjectXMemoryExportBundle;
      const summary = await durableMemoryStorage.importBundle(bundle);
      res.json({ ok: true, ...summary });
    } catch (err) {
      res.status(400).json({
        error:
          err instanceof Error ? err.message : 'Invalid memory export bundle.',
      });
    }
  });

  app.post('/api/memory/maintenance', async (_req, res) => {
    const result = await runMemoryMaintenance();
    res.json({ ok: true, ...result, metrics: getMemoryMetrics() });
  });

  app.get('/api/memory/metrics', (_req, res) => {
    res.json({
      metrics: getMemoryMetrics(),
      storageCapabilities: {
        backendName: durableMemoryStorage.backendName,
        durableAcrossRestarts: durableMemoryStorage.durableAcrossRestarts,
        windowsCompanionConnected: defaultCompanionClient.isConnected(),
        requiresWindowsCompanionForOsSync:
          durableMemoryStorage.requiresWindowsCompanionForOsSync,
      },
    });
  });

  app.delete('/api/memory/:id', async (req, res) => {
    const deleted = await deleteMemory(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: 'Memory entry not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // Tasks CRUD routes
  app.get('/api/tasks', async (_req, res) => {
    const items = await listTasks();
    res.json({ items });
  });

  app.post('/api/tasks', async (req, res) => {
    const body = req.body as {
      title?: unknown;
      notes?: unknown;
      priority?: unknown;
    };
    if (typeof body.title !== 'string' || !body.title.trim()) {
      res.status(400).json({ error: 'Task title is required.' });
      return;
    }
    const priority =
      body.priority === 'low' || body.priority === 'high' || body.priority === 'normal'
        ? body.priority
        : 'normal';

    const created = await createTask({
      title: body.title.trim().slice(0, 160),
      notes: typeof body.notes === 'string' ? body.notes.trim().slice(0, 1000) : '',
      priority,
    });
    res.status(201).json({ item: created });
  });

  app.patch('/api/tasks/:id', async (req, res) => {
    const body = req.body as { status?: unknown };
    if (
      body.status !== 'pending' &&
      body.status !== 'in_progress' &&
      body.status !== 'completed'
    ) {
      res.status(400).json({ error: 'Invalid task status.' });
      return;
    }
    const updated = await updateTaskStatus(req.params.id, body.status);
    if (!updated) {
      res.status(404).json({ error: 'Task not found.' });
      return;
    }
    res.json({ item: updated });
  });

  app.delete('/api/tasks/:id', async (req, res) => {
    const deleted = await deleteTask(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: 'Task not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // --- Phase 5: Dynamic Capability Registry ---
  app.get('/api/capabilities/registry', (_req, res) => {
    res.json({
      capabilities: defaultCapabilityRegistry.listPublicMetadata(),
      windowsCompanion: getWindowsCompanionSpecification(),
    });
  });

  // --- Phase 6: Secure Windows Companion Bridge Routes ---
  app.get('/api/companion/status', (_req, res) => {
    res.json({ status: defaultCompanionClient.getStatus() });
  });

  app.post('/api/companion/reconnect', async (_req, res) => {
    const status = await defaultCompanionClient.reconnect();
    res.json({ status });
  });

  app.post('/api/companion/emergency-stop', async (req, res) => {
    if (!isDisabled()) setDisabled(true, 'companion');
    const body = (req.body ?? {}) as { reason?: unknown };
    const reason =
      typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 200)
        : undefined;
    try {
      const status = await defaultCompanionClient.triggerEmergencyStop(reason);
      res.json({ ok: true, status });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to trigger emergency stop.',
      });
    }
  });

  app.post('/api/companion/emergency-stop/reset', async (_req, res) => {
    try {
      const status = await defaultCompanionClient.resetEmergencyStop();
      res.json({ ok: true, status });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to reset emergency stop.',
      });
    }
  });

  app.patch('/api/companion/permissions/:toolName', async (req, res) => {
    const body = (req.body ?? {}) as {
      enabled?: unknown;
      requireConfirmation?: unknown;
    };
    const patch: { enabled?: boolean; requireConfirmation?: boolean } = {};
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (typeof body.requireConfirmation === 'boolean') {
      patch.requireConfirmation = body.requireConfirmation;
    }
    try {
      const result = await defaultCompanionClient.updatePermission(
        req.params.toolName,
        patch,
      );
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json({
        ok: true,
        permission: result.permission,
        status: defaultCompanionClient.getStatus(),
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to update companion permission.',
      });
    }
  });

  app.get('/api/companion/audit', async (req, res) => {
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 60;
    const entries = await defaultCompanionClient.getAuditLogs(limit);
    res.json({ entries });
  });

  app.get('/api/companion/approvals', async (_req, res) => {
    const approvals = await defaultCompanionClient.getPendingApprovals();
    res.json({ approvals });
  });

  app.post('/api/companion/approvals/:approvalId/resolve', async (req, res) => {
    const body = (req.body ?? {}) as { approved?: unknown };
    if (typeof body.approved !== 'boolean') {
      res.status(400).json({ error: 'Boolean "approved" field is required.' });
      return;
    }
    try {
      const outcome = await defaultCompanionClient.resolvePendingApproval(
        req.params.approvalId,
        body.approved,
      );
      res.json(outcome);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to resolve companion approval.',
      });
    }
  });

  // --- Phase 7: Environment Awareness, Privacy Policy, Undo History, and Multimodal Screen Understanding ---
  app.get('/api/companion/environment', async (req, res) => {
    const refresh = req.query.refresh === 'true';
    const includeUiTree = req.query.includeUiTree !== 'false';
    const includeOcr = req.query.includeOcr === 'true';
    if (!defaultCompanionClient.isConnected()) {
      res.json({ connected: false, environment: null });
      return;
    }
    const environment =
      refresh || !defaultCompanionClient.getLastEnvironment()
        ? await defaultCompanionClient.observeEnvironment({
            includeUiTree,
            includeOcr,
          })
        : defaultCompanionClient.getLastEnvironment();
    res.json({ connected: true, environment });
  });

  app.post('/api/companion/environment/refresh', async (req, res) => {
    const body = (req.body ?? {}) as { includeUiTree?: unknown; includeOcr?: unknown };
    if (!defaultCompanionClient.isConnected()) {
      res.status(503).json({ error: 'Windows Companion is not connected.' });
      return;
    }
    const environment = await defaultCompanionClient.observeEnvironment({
      includeUiTree: body.includeUiTree !== false,
      includeOcr: body.includeOcr === true,
    });
    res.json({ ok: Boolean(environment), environment });
  });

  app.get('/api/companion/policy', async (_req, res) => {
    if (!defaultCompanionClient.isConnected()) {
      res.json({ connected: false, policy: null });
      return;
    }
    const policy = await defaultCompanionClient.getPolicy();
    res.json({ connected: true, policy });
  });

  app.get('/api/companion/folder-access', async (_req, res) => {
    try {
      res.json(await defaultCompanionClient.getFolderAccess());
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Cannot load Windows folder access.' });
    }
  });

  app.get('/api/companion/filesystem', async (req, res) => {
    if (!isTrustedLocalRequest(req)) return res.sendStatus(403);
    try {
      res.json(await defaultCompanionClient.getFilesystemStatus());
    } catch {
      res.status(503).json({ error: 'The Windows filesystem catalog is unavailable.' });
    }
  });

  app.post('/api/companion/filesystem/exclusions', async (req, res) => {
    if (!isTrustedLocalRequest(req) || req.get('Origin') !== `http://${req.get('Host')}`) return res.sendStatus(403);
    const { path, excluded } = req.body ?? {};
    if (typeof path !== 'string' || !path.trim() || path.length > 32760 || typeof excluded !== 'boolean') {
      return res.status(400).json({ error: 'Select a valid filesystem exclusion.' });
    }
    try {
      const result = await defaultCompanionClient.changeFilesystemExclusion(path, excluded);
      clearActiveFileEvidence();
      for (const socket of voiceSockets) socket.close(1000, 'OPHION_STANDBY');
      res.json(result);
    } catch {
      res.status(502).json({ error: 'Could not update the filesystem exclusion.' });
    }
  });

  app.post('/api/companion/filesystem/search', requireEnabled, async (req, res) => {
    if (!isTrustedLocalRequest(req) || req.get('Origin') !== `http://${req.get('Host')}`) return res.sendStatus(403);
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return res.sendStatus(400);
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableEnded) controller.abort(); });
    const outcome = await defaultCapabilityRegistry.executeWithGovernance('win_search_files', req.body, {
      sessionId: `filesystem-ui-${crypto.randomUUID()}`, initiator: 'direct_user', signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    return res.status(outcome.outcome.ok ? 200 : 400).json({
      ...outcome.outcome.data, error: outcome.outcome.ok ? undefined : outcome.outcome.summary,
    });
  });

  app.post('/api/companion/filesystem/:scope', async (req, res) => {
    if (!isTrustedLocalRequest(req) || req.get('Origin') !== `http://${req.get('Host')}`) return res.sendStatus(403);
    const { action } = req.body ?? {};
    if (!/^[a-z0-9_]{1,64}$/.test(req.params.scope) || !['pause', 'resume', 'cancel', 'refresh', 'clear'].includes(action)) {
      return res.status(400).json({ error: 'Select a valid indexing action.' });
    }
    try {
      res.json(await defaultCompanionClient.controlFilesystem(req.params.scope, action));
    } catch {
      res.status(502).json({ error: 'Could not update the filesystem catalog.' });
    }
  });

  app.put('/api/companion/permission-presets/:preset', async (req, res) => {
    if (!['desktop', 'file_read', 'file_create'].includes(req.params.preset) || typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ error: 'Select a valid Windows permission preset.' });
      return;
    }
    try {
      res.json(await defaultCompanionClient.updateRoutinePermissions(req.params.preset, req.body.enabled));
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Cannot update routine Windows permissions.' });
    }
  });

  app.post('/api/companion/folder-access', async (req, res) => {
    const { path, access } = req.body ?? {};
    if (typeof path !== 'string' || !path.trim() || path.length > 32760 || !['read', 'read_write'].includes(access)) {
      res.status(400).json({ error: 'Enter a folder or drive path and select an access level.' });
      return;
    }
    try {
      res.json(await defaultCompanionClient.grantFolderAccess(path, access));
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Cannot grant Windows folder access.' });
    }
  });

  app.delete('/api/companion/folder-access/:id', async (req, res) => {
    if (!/^grant_[a-f0-9]{24}$/.test(req.params.id)) {
      res.status(400).json({ error: 'Invalid folder grant.' });
      return;
    }
    try {
      const result = await defaultCompanionClient.revokeFolderAccess(req.params.id);
      clearActiveFileEvidence();
      for (const socket of voiceSockets) socket.close(1000, 'OPHION_STANDBY');
      res.json(result);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Cannot revoke Windows folder access.' });
    }
  });

  app.patch('/api/companion/policy', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    if (typeof body.allowScreenCapture === 'boolean') {
      patch.allowScreenCapture = body.allowScreenCapture;
    }
    if (typeof body.allowCloudVisualDisclosure === 'boolean') {
      patch.allowCloudVisualDisclosure = body.allowCloudVisualDisclosure;
    }
    if (typeof body.allowBrowserAutomation === 'boolean') {
      patch.allowBrowserAutomation = body.allowBrowserAutomation;
    }
    if (typeof body.allowGuiAutomation === 'boolean') {
      patch.allowGuiAutomation = body.allowGuiAutomation;
    }
    if (typeof body.allowDevWorkspaceWrite === 'boolean') {
      patch.allowDevWorkspaceWrite = body.allowDevWorkspaceWrite;
    }
    if (Array.isArray(body.blockedApps)) {
      patch.blockedApps = body.blockedApps
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 64);
    }
    if (Array.isArray(body.allowedApps)) {
      patch.allowedApps = body.allowedApps
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 64);
    }

    try {
      const policy = await defaultCompanionClient.updatePolicy(patch);
      res.json({ ok: true, policy });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to update companion policy.',
      });
    }
  });

  app.get('/api/companion/undo', async (req, res) => {
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 30;
    const entries = await defaultCompanionClient.getUndoHistory(limit);
    res.json({ entries });
  });

  app.post('/api/companion/vision', requireEnabled, async (req, res) => {
    const body = (req.body ?? {}) as {
      question?: unknown;
      scope?: unknown;
      approvalGranted?: unknown;
      hwnd?: unknown;
    };
    const question =
      typeof body.question === 'string' && body.question.trim()
        ? body.question.trim().slice(0, 500)
        : 'Summarize what is currently displayed on my screen.';
    const scope = body.scope === 'primary_monitor' ? 'primary_monitor' : 'active_window';
    const hwnd = typeof body.hwnd === 'number' && Number.isSafeInteger(body.hwnd) && body.hwnd > 0
      ? body.hwnd : undefined;
    if (body.hwnd !== undefined && (hwnd === undefined || scope !== 'active_window')) {
      res.status(400).json({ errorCode: 'INVALID_ARGUMENTS', error: 'Use a valid foreground window handle for a window capture.' });
      return;
    }
    const controller = new AbortController();
    assistantStreams.add(controller);
    res.once('close', () => controller.abort());

    try {
      const outcome = await defaultCompanionClient.analyzeScreenWithGemini({
        question,
        scope,
        hwnd,
        signal: controller.signal,
        approvalGranted: body.approvalGranted === true,
      });
      if (!outcome.ok) {
        const status =
          outcome.errorCode === 'SCREEN_CAPTURE_DISABLED' ||
          outcome.errorCode === 'CLOUD_DISCLOSURE_DENIED'
            ? 403
            : outcome.errorCode === 'CAPABILITY_UNAVAILABLE'
              ? 503
              : outcome.errorCode === 'PROVIDER_TIMEOUT' ? 504 : 400;
        res.status(status).json(outcome);
        return;
      }
      res.json(outcome);
    } catch (err) {
      res.status(500).json({
        ok: false,
        errorCode: 'VISION_ANALYSIS_FAILED',
        summary: err instanceof Error ? err.message : 'Screen analysis failed.',
      });
    } finally {
      assistantStreams.delete(controller);
    }
  });

  app.get('/api/companion/events', (req, res) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    writeSseEvent(res, 'status', {
      status: defaultCompanionClient.getStatus(),
    });

    const unsubscribe = defaultCompanionClient.subscribe((event) => {
      writeSseEvent(res, 'companion_event', {
        ...event,
        status: defaultCompanionClient.getStatus(),
      });
    });

    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': keepalive\n\n');
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  });

  // --- Phase 5: Agent Execution Runs & Approvals ---
  app.get('/api/agent/runs', async (req, res) => {
    const sessionId =
      typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
        ? normalizeSessionId(req.query.sessionId)
        : undefined;
    const runs = await listAgentRuns(sessionId);
    res.json({ items: runs });
  });

  app.get('/api/agent/runs/:id', async (req, res) => {
    const run = await getAgentRun(req.params.id);
    if (!run) {
      res.status(404).json({ error: 'Agent execution run not found.' });
      return;
    }
    res.json({ item: run });
  });

  app.post('/api/agent/runs/:id/approve', async (req, res) => {
    try {
      if (!req.body?.expectedApproval) throw new ApprovalConflict('Review the pending action before approving.');
      const run = await approveAgentRun(req.params.id, undefined, approvalKey(req.body.expectedApproval));
      if (!run) return res.status(404).json({ error: 'Agent execution run not found.' });
      res.json({ item: run });
    } catch (error) {
      res.status(error instanceof ApprovalConflict ? 409 : 500).json({ error: error instanceof Error ? error.message : 'Approval failed.' });
    }
  });

  app.post('/api/agent/runs/:id/reject', async (req, res) => {
    const body = (req.body ?? {}) as { reason?: unknown; expectedApproval?: unknown };
    const reason =
      typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 240)
        : undefined;
    try {
      if (!body.expectedApproval) throw new ApprovalConflict('Review the pending action before rejecting.');
      const run = await rejectAgentRun(req.params.id, reason, undefined, approvalKey(body.expectedApproval));
      if (!run) return res.status(404).json({ error: 'Agent execution run not found.' });
      res.json({ item: run });
    } catch (error) {
      res.status(error instanceof ApprovalConflict ? 409 : 500).json({ error: error instanceof Error ? error.message : 'Rejection failed.' });
    }
  });

  app.get('/api/desktop/approvals', async (req, res) => {
    if (!desktopToken || req.get('X-Project-X-Desktop') !== desktopToken) return res.sendStatus(403);
    try { res.json({ items: await getDesktopApprovals() }); }
    catch { res.status(503).json({ error: 'Approval queue unavailable.' }); }
  });

  app.post('/api/desktop/approvals/:kind/:id', async (req, res) => {
    if (!desktopToken || req.get('X-Project-X-Desktop') !== desktopToken) return res.sendStatus(403);
    const { key, approved, reason } = req.body ?? {};
    if (typeof key !== 'string' || typeof approved !== 'boolean') return res.sendStatus(400);
    try {
      const result = await resolveDesktopApproval(req.params.kind, req.params.id, key, approved,
        typeof reason === 'string' ? reason.slice(0, 240) : undefined);
      res.json({ result });
    } catch (error) {
      res.status(error instanceof ApprovalConflict ? 409 : 503).json({ error: error instanceof Error ? error.message : 'Approval unavailable.' });
    }
  });

  app.post('/api/agent/runs/:id/cancel', async (req, res) => {
    const run = await cancelAgentRun(req.params.id);
    if (!run) {
      res.status(404).json({ error: 'Agent execution run not found.' });
      return;
    }
    res.json({ item: run });
  });

  app.post('/api/agent/runs/:id/rollback', async (req, res) => {
    const outcome = await rollbackAgentRun(req.params.id);
    if (!outcome.run) {
      res.status(404).json({ error: 'Agent execution run not found.' });
      return;
    }
    res.json({
      item: outcome.run,
      rolledBackSteps: outcome.rolledBackSteps,
      notes: outcome.notes,
    });
  });

  app.post('/api/agent/runs/:id/resume', async (req, res) => {
    const outcome = await resumeAgentRunFromCheckpoint(req.params.id);
    if (!outcome.run) {
      res.status(404).json({ error: outcome.error || 'Agent execution run not found.' });
      return;
    }
    if (!outcome.resumed && outcome.error) {
      res.status(409).json({ error: outcome.error, item: outcome.run });
      return;
    }
    res.json({ resumed: outcome.resumed, item: outcome.run });
  });

  app.post('/api/agent/runs/:id/resume-with-skill', async (req, res) => {
    const body = (req.body ?? {}) as { skillId?: unknown; inputArgs?: unknown };
    if (typeof body.skillId !== 'string' || !body.skillId.trim()) {
      res.status(400).json({ error: 'skillId is required.' });
      return;
    }
    const inputArgs =
      body.inputArgs && typeof body.inputArgs === 'object' && !Array.isArray(body.inputArgs)
        ? (body.inputArgs as Record<string, unknown>)
        : undefined;
    const outcome = await resumeObjectiveWithApprovedSkill({
      runId: req.params.id,
      skillIdOrRecordId: body.skillId.trim(),
      inputArgs,
    });
    if (!outcome.run) {
      res.status(404).json({ error: outcome.error || 'Agent execution run not found.' });
      return;
    }
    if (!outcome.resumed && outcome.error) {
      res.status(403).json({ error: outcome.error, item: outcome.run });
      return;
    }
    res.json({ resumed: outcome.resumed, item: outcome.run });
  });

  // --- Phase 9: Self-Healing Recovery, Health, Circuits & Checkpoints ---
  app.get('/api/recovery/health', async (_req, res) => {
    const [persistedDiagnoses, checkpoints] = await Promise.all([
      listRecoveryDiagnoses(),
      listExecutionCheckpoints(),
    ]);
    res.json({
      ...defaultServiceHealthMonitor.getHealthSnapshot(),
      persistedDiagnoses: persistedDiagnoses.slice(0, 30),
      checkpoints: checkpoints.slice(0, 30),
      sandbox: probeSandboxAvailability(),
    });
  });

  app.get('/api/recovery/events', async (req, res) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const [persistedDiagnoses, checkpoints] = await Promise.all([
      listRecoveryDiagnoses(),
      listExecutionCheckpoints(),
    ]);
    writeSseEvent(res, 'snapshot', {
      ...defaultServiceHealthMonitor.getHealthSnapshot(),
      persistedDiagnoses: persistedDiagnoses.slice(0, 30),
      checkpoints: checkpoints.slice(0, 30),
      sandbox: probeSandboxAvailability(),
    });

    const unsubscribe = defaultServiceHealthMonitor.subscribe((event) => {
      writeSseEvent(res, 'recovery_event', {
        event,
        services: defaultServiceHealthMonitor.getHealthSnapshot().services,
      });
    });

    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': keepalive\n\n');
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  });

  app.post('/api/recovery/circuits/:serviceId/reset', (req, res) => {
    const service = defaultServiceHealthMonitor.resetCircuit(req.params.serviceId);
    res.json({ service });
  });

  // --- Phase 10: Always-Available Lifecycle, Mic Ownership & Wake-Word Coordination ---
  app.get('/api/lifecycle/status', (_req, res) => {
    res.json({ lifecycle: defaultLifecycleCoordinator.getSnapshot() });
  });

  app.get('/api/lifecycle/events', (req, res) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    writeSseEvent(res, 'snapshot', {
      lifecycle: defaultLifecycleCoordinator.getSnapshot(),
      nativeOverlay: Boolean(desktopToken),
    });

    const unsubscribe = defaultLifecycleCoordinator.subscribe((event) => {
      writeSseEvent(res, 'lifecycle_event', {
        event,
        lifecycle: defaultLifecycleCoordinator.getSnapshot(),
        nativeOverlay: Boolean(desktopToken),
      });
    });

    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': keepalive\n\n');
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  });

  const traceMic = (event: string, owner: string) => {
    if (process.env.OPHION_AUDIO_DIAGNOSTICS === '1') {
      console.debug('[ophion-audio] ' + JSON.stringify({ timestamp: new Date().toISOString(),
        surface: 'lifecycle', event, owner }));
    }
  };
  app.post('/api/lifecycle/command', async (req, res) => {
    const body = (req.body ?? {}) as {
      action?: unknown;
      reason?: unknown;
      source?: unknown;
      speaking?: unknown;
      leaseId?: unknown;
      handBackToWakeWord?: unknown;
      confidence?: unknown;
      phrase?: unknown;
      force?: unknown;
    };
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    const source = typeof body.source === 'string' ? body.source.slice(0, 60) : 'ui';

    switch (action) {
      case 'shutdown_companion': {
        if (!desktopToken || req.get('X-Project-X-Desktop') !== desktopToken) {
          res.sendStatus(403);
          return;
        }
        defaultCapabilityRegistry.cancelCurrentExecution();
        cancelActiveAgentRuns();
        for (const stream of assistantStreams) stream.abort();
        activeVoiceSocket?.socket.close(1000, 'OPHION_SHUTDOWN');
        const lifecycle = await defaultCompanionClient.sendLifecycleCommand('exit', {});
        res.sendStatus(lifecycle ? 204 : 503);
        return;
      }
      case 'stop_execution': {
        if (!desktopToken || req.get('X-Project-X-Desktop') !== desktopToken) {
          res.sendStatus(403);
          return;
        }
        defaultCapabilityRegistry.cancelCurrentExecution();
        const cancelledRuns = cancelActiveAgentRuns();
        for (const stream of assistantStreams) stream.abort();
        activeVoiceSocket?.socket.close(1000, 'OPHION_EXECUTION_STOPPED');
        res.json({ ok: true, cancelledRuns });
        return;
      }
      case 'activate': {
        if (isDisabled()) {
          res.status(403).json({ error: 'Enable OPHION before starting voice.' });
          return;
        }
        const snap = defaultLifecycleCoordinator.activateManual(source);
        res.json({ ok: true, lifecycle: snap });
        return;
      }
      case 'standby': {
        if (typeof body.leaseId === 'string' &&
            body.leaseId !== defaultLifecycleCoordinator.getSnapshot().micLeaseId) {
          res.status(409).json({ error: 'The microphone lease has changed.' });
          return;
        }
        const reasonRaw =
          body.reason === 'inactivity_timeout' ||
          body.reason === 'sleep_command' ||
          body.reason === 'mic_lost'
            ? body.reason
            : 'manual';
        const snap = defaultLifecycleCoordinator.enterStandby(
          reasonRaw,
          typeof body.source === 'string' ? body.source.slice(0, 120) : undefined,
        );
        activeVoiceSocket?.socket.close(1000, 'OPHION_STANDBY');
        traceMic('mic_standby', snap.micOwner);
        await defaultCompanionClient.sendLifecycleCommand('standby', {
          reason: reasonRaw,
          handBackMic: snap.micOwner === 'companion_wake_word',
        });
        res.json({ ok: true, lifecycle: snap });
        return;
      }
      case 'mute': {
        const snap = defaultLifecycleCoordinator.setMuted(true, source);
        await updateSettings({ micMuted: true });
        await defaultCompanionClient.sendLifecycleCommand('mute', {});
        res.json({ ok: true, lifecycle: snap });
        return;
      }
      case 'unmute': {
        const snap = defaultLifecycleCoordinator.setMuted(false, source);
        await updateSettings({ micMuted: false });
        await defaultCompanionClient.sendLifecycleCommand('unmute', {});
        res.json({ ok: true, lifecycle: snap });
        return;
      }
      case 'pause': {
        const snap = setDisabled(true, source);
        const connected = defaultCompanionClient.isConnected();
        const lifecycle = await defaultCompanionClient.sendLifecycleCommand('pause', {});
        if (connected && (lifecycle?.disabled !== true || lifecycle?.wakeAudioReleased === false)) {
          res.status(503).json({ error: 'Voice was stopped. Windows companion shutdown is unconfirmed.' });
          return;
        }
        if (!(await disabledSaved.then(() => true, () => false))) {
          res.status(503).json({ error: 'OPHION is disabled. Saving this state for restart failed.' });
          return;
        }
        res.json({ ok: true, lifecycle: snap });
        return;
      }
      case 'resume': {
        if (defaultCompanionClient.getStatus().emergencyStop.active) {
          res.status(409).json({ error: 'Reset emergency stop before enabling OPHION.' });
          return;
        }
        const connected = defaultCompanionClient.isConnected();
        const lifecycle = await defaultCompanionClient.sendLifecycleCommand('resume', {});
        if (connected && lifecycle?.disabled !== false) {
          res.status(503).json({ error: 'The Windows companion could not enable OPHION.' });
          return;
        }
        const snap = setDisabled(false, source);
        if (!(await disabledSaved.then(() => true, () => false))) {
          res.status(503).json({ error: 'OPHION is enabled. Saving this state for restart failed.' });
          return;
        }
        res.json({ ok: true, lifecycle: snap });
        return;
      }
      case 'claim_browser_mic': {
        if (desktopToken && req.get('X-Project-X-Desktop') !== desktopToken) {
          res.status(403).json({ error: 'The native orb owns the voice channel.' });
          return;
        }
        const initial = defaultLifecycleCoordinator.getSnapshot();
        if (initial.paused) {
          res.status(403).json({ error: 'OPHION is disabled.' });
          return;
        }
        if (microphoneHandoff || (issuedBrowserLease && issuedBrowserLease === initial.micLeaseId)) {
          traceMic('mic_claim_blocked', initial.micOwner);
          res.status(409).json({ error: 'A voice session already owns the microphone.' });
          return;
        }
        microphoneHandoff = true;
        traceMic('mic_claim_requested', initial.micOwner);
        try {
          const connected = defaultCompanionClient.isConnected();
          const released = await defaultCompanionClient.sendLifecycleCommand('release_mic', {
            reason: 'Browser live audio requesting exclusive microphone lease',
          });
          if (connected && (!released || released.disabled === true)) {
            const standby = defaultLifecycleCoordinator.enterStandby('manual', 'Microphone handoff failed.');
            traceMic('mic_handoff_failed', standby.micOwner);
            res.status(503).json({ error: 'The Windows companion did not release the microphone.' });
            return;
          }
          const claim = defaultLifecycleCoordinator.claimMicOwnership('browser_live_audio', {
            force: body.force === true,
            reason: 'Browser live audio session claimed microphone.',
          });
          if (claim.granted) issuedBrowserLease = claim.leaseId;
          traceMic('mic_claim_result', claim.owner);
          res.status(claim.granted ? 200 : 409).json({
            ok: claim.granted,
            claim,
            audioDiagnostics: process.env.OPHION_AUDIO_DIAGNOSTICS === '1',
            lifecycle: defaultLifecycleCoordinator.getSnapshot(),
          });
        } finally {
          microphoneHandoff = false;
        }
        return;
      }
      case 'release_browser_mic': {
        const handBack = body.handBackToWakeWord !== false;
        const snap = defaultLifecycleCoordinator.releaseMicOwnership('browser_live_audio', {
          leaseId: typeof body.leaseId === 'string' ? body.leaseId : undefined,
          handBackToWakeWord: handBack,
        });
        traceMic('mic_released', snap.micOwner);
        if (handBack && snap.micOwner === 'companion_wake_word') {
          await defaultCompanionClient.sendLifecycleCommand('acquire_mic', {});
        }
        res.json({ ok: true, lifecycle: snap });
        return;
      }
      case 'speech_state': {
        const owner = defaultLifecycleCoordinator.getSnapshot();
        if (owner.paused || owner.micOwner !== 'browser_live_audio' ||
            typeof body.leaseId !== 'string' || body.leaseId !== issuedBrowserLease || body.leaseId !== owner.micLeaseId) {
          res.status(409).json({ error: 'The voice session lease is no longer active.' });
          return;
        }
        const speaking = Boolean(body.speaking);
        const snap = defaultLifecycleCoordinator.setSpeechState(speaking);
        await defaultCompanionClient.sendLifecycleCommand('speech_state', {
          speaking,
          cooldownMs: snap.config.postSpeechCooldownMs,
        });
        res.json({ ok: true, lifecycle: snap });
        return;
      }
      case 'simulate_wake_word': {
        const outcome = defaultLifecycleCoordinator.handleWakeWordDetection({
          phrase: typeof body.phrase === 'string' ? body.phrase : undefined,
          confidence:
            typeof body.confidence === 'number' ? body.confidence : 0.92,
          source: 'manual_test',
        });
        res.json({
          ok: outcome.accepted,
          reason: outcome.reason,
          lifecycle: outcome.snapshot,
        });
        return;
      }
      case 'restart_companion': {
        const lc = await defaultCompanionClient.sendLifecycleCommand('restart', {});
        if (!lc) {
          res.status(503).json({ error: 'The companion could not acknowledge the restart request.' });
          return;
        }
        res.json({
          ok: true,
          companionResponse: lc,
          lifecycle: defaultLifecycleCoordinator.getSnapshot(),
        });
        return;
      }
      default:
        res.status(400).json({ error: `Unsupported lifecycle action: "${action}"` });
        return;
    }
  });

  app.post('/api/lifecycle/power-event', (req, res) => {
    const body = (req.body ?? {}) as { kind?: unknown; detail?: unknown };
    const kind = body.kind === 'suspend' ? 'suspend' : body.kind === 'resume' ? 'resume' : null;
    if (!kind) {
      res.status(400).json({ error: 'kind must be "suspend" or "resume".' });
      return;
    }
    const snap = defaultLifecycleCoordinator.handlePowerEvent(
      kind,
      typeof body.detail === 'string' ? body.detail.slice(0, 200) : undefined,
    );
    if (kind === 'resume') {
      void defaultCompanionClient.reconnect();
    }
    res.json({ ok: true, lifecycle: snap });
  });

  app.post('/api/lifecycle/device-event', async (req, res) => {
    const body = (req.body ?? {}) as {
      kind?: unknown;
      status?: unknown;
      detail?: unknown;
    };
    const detail =
      typeof body.detail === 'string' ? body.detail.slice(0, 200) : undefined;
    if (body.kind === 'mic' && (body.status === 'lost' || body.status === 'restored')) {
      const snap = defaultLifecycleCoordinator.handleMicDeviceEvent(body.status, detail);
      if (body.status === 'restored' && snap.micOwner === 'companion_wake_word') {
        await defaultCompanionClient.sendLifecycleCommand('acquire_mic', {});
      }
      res.json({ ok: true, lifecycle: snap });
      return;
    }
    if (
      body.kind === 'network' &&
      (body.status === 'offline' || body.status === 'online')
    ) {
      const snap = defaultLifecycleCoordinator.handleNetworkEvent(
        body.status === 'online',
        detail,
      );
      res.json({ ok: true, lifecycle: snap });
      return;
    }
    res.status(400).json({ error: 'Invalid device-event payload.' });
  });

  // --- Phase 8: Dynamic Skill Acquisition, Workflows, Sandbox & Governance ---
  app.get('/api/skills/dynamic', async (_req, res) => {
    const overview = await getDynamicSkillsOverview();
    res.json(overview);
  });

  app.get('/api/skills/events', async (req, res) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const overview = await getDynamicSkillsOverview();
    writeSseEvent(res, 'snapshot', overview as unknown as Record<string, unknown>);

    const unsubscribe = subscribeSkillEvents((event) => {
      writeSseEvent(res, 'skill_event', event as unknown as Record<string, unknown>);
    });

    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': keepalive\n\n');
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  });

  app.post('/api/skills/analyze-gap', async (req, res) => {
    const body = (req.body ?? {}) as {
      objective?: unknown;
      failureErrorCode?: unknown;
      failureMessage?: unknown;
      untrustedSource?: unknown;
    };
    if (typeof body.objective !== 'string' || !body.objective.trim()) {
      res.status(400).json({ error: 'objective is required.' });
      return;
    }
    const gap = await recordAndAnalyzeCapabilityGap({
      objective: body.objective.trim().slice(0, 2000),
      failureErrorCode:
        typeof body.failureErrorCode === 'string' ? body.failureErrorCode : undefined,
      failureMessage:
        typeof body.failureMessage === 'string' ? body.failureMessage : undefined,
      untrustedSource: Boolean(body.untrustedSource),
      registry: defaultCapabilityRegistry,
    });
    res.status(201).json({ gap, sandbox: probeSandboxAvailability() });
  });

  app.post('/api/skills/compose', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        objective?: unknown;
        name?: unknown;
        description?: unknown;
        steps?: unknown;
        preferWorkflow?: unknown;
        runId?: unknown;
      };
      if (typeof body.objective !== 'string' || !body.objective.trim()) {
        res.status(400).json({ error: 'objective is required.' });
        return;
      }
      const settings = await getSettings();
      const gap = await recordAndAnalyzeCapabilityGap({
        objective: body.objective.trim().slice(0, 2000),
        runId: typeof body.runId === 'string' ? body.runId : undefined,
        registry: defaultCapabilityRegistry,
      });

      if (gap.recommendedAction === 'blocked_untrusted') {
        res.status(403).json({
          error: gap.rationale,
          gap,
        });
        return;
      }
      if (gap.category === 'companion_disconnected') {
        res.status(409).json({
          error: gap.summary,
          gap,
        });
        return;
      }
      if (gap.recommendedAction === 'reuse_existing' && !Array.isArray(body.steps)) {
        res.status(409).json({
          error: gap.summary,
          gap,
        });
        return;
      }

      const skill = await composeOrGenerateAndStageSkill({
        objective: body.objective.trim().slice(0, 2000),
        name: typeof body.name === 'string' ? body.name.trim().slice(0, 100) : undefined,
        description:
          typeof body.description === 'string'
            ? body.description.trim().slice(0, 400)
            : undefined,
        steps: Array.isArray(body.steps) ? (body.steps as WorkflowStepSpec[]) : undefined,
        preferWorkflow:
          typeof body.preferWorkflow === 'boolean'
            ? body.preferWorkflow
            : gap.recommendedAction !== 'propose_executable_skill',
        provider: settings.aiProvider,
        geminiModel: settings.geminiModel,
        groqModel: settings.groqModel,
        enableFallback: settings.enableFallback,
        gapId: gap.id,
        runId: typeof body.runId === 'string' ? body.runId : undefined,
        registry: defaultCapabilityRegistry,
      });

      res.status(201).json({ skill, gap, sandbox: probeSandboxAvailability() });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to compose or generate skill.',
      });
    }
  });

  app.post('/api/skills/:id/validate', async (req, res) => {
    try {
      const skill = await validateAndTestExistingSkillRecord(
        req.params.id,
        defaultCapabilityRegistry,
        'Manual re-validation & sandbox test run',
      );
      res.json({ skill });
    } catch (err) {
      res.status(404).json({
        error: err instanceof Error ? err.message : 'Skill not found.',
      });
    }
  });

  app.patch('/api/skills/:id', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        manifestPatch?: Record<string, unknown>;
        implementation?: unknown;
        changeNote?: unknown;
      };
      const updated = await updateDynamicSkillDefinition(
        req.params.id,
        {
          manifestPatch: body.manifestPatch,
          implementation: body.implementation as Parameters<
            typeof updateDynamicSkillDefinition
          >[1]['implementation'],
          changeNote:
            typeof body.changeNote === 'string' ? body.changeNote.slice(0, 200) : undefined,
        },
        defaultCapabilityRegistry,
      );
      res.json({ skill: updated });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to update skill.',
      });
    }
  });

  app.post('/api/skills/:id/approve', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        activateImmediately?: unknown;
        resumeRunId?: unknown;
        inputArgs?: unknown;
        contentHash?: unknown;
        updatedAt?: unknown;
      };
      const skill = await getDynamicSkill(req.params.id);
      if (!skill || skill.status !== 'AWAITING_APPROVAL' || skill.contentHash !== body.contentHash ||
          skill.updatedAt !== body.updatedAt || approvalExpiresAt(skill.updatedAt) <= Date.now()) {
        res.status(409).json({ error: 'Skill approval is no longer pending or has expired.' });
        return;
      }
      const outcome = await approveDynamicSkill(req.params.id, {
        approvedBy: 'local_user',
        activateImmediately: body.activateImmediately !== false,
        registry: defaultCapabilityRegistry,
        expectedContentHash: skill.contentHash,
        expectedUpdatedAt: skill.updatedAt,
      });

      let resumedRun = null;
      const runToResume =
        typeof body.resumeRunId === 'string' && body.resumeRunId.trim()
          ? body.resumeRunId.trim()
          : outcome.skill.pendingResumeRunId ?? null;

      if (outcome.activated && runToResume) {
        const resOutcome = await resumeObjectiveWithApprovedSkill({
          runId: runToResume,
          skillIdOrRecordId: outcome.skill.id,
          inputArgs:
            body.inputArgs && typeof body.inputArgs === 'object'
              ? (body.inputArgs as Record<string, unknown>)
              : undefined,
          registry: defaultCapabilityRegistry,
        });
        resumedRun = resOutcome.run;
      }

      res.json({
        skill: outcome.skill,
        activated: outcome.activated,
        note: outcome.note,
        resumedRun,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Skill approval failed.',
      });
    }
  });

  app.post('/api/skills/:id/reject', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { reason?: unknown };
      const skill = await rejectDynamicSkill(
        req.params.id,
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim().slice(0, 240)
          : 'Rejected by user.',
        defaultCapabilityRegistry,
      );
      res.json({ skill });
    } catch (err) {
      res.status(404).json({
        error: err instanceof Error ? err.message : 'Skill not found.',
      });
    }
  });

  app.post('/api/skills/:id/activate', async (req, res) => {
    try {
      const skill = await setDynamicSkillEnabled(
        req.params.id,
        true,
        defaultCapabilityRegistry,
      );
      res.json({ skill });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to activate skill.',
      });
    }
  });

  app.post('/api/skills/:id/disable', async (req, res) => {
    try {
      const skill = await setDynamicSkillEnabled(
        req.params.id,
        false,
        defaultCapabilityRegistry,
      );
      res.json({ skill });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to disable skill.',
      });
    }
  });

  app.post('/api/skills/:id/revoke', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { reason?: unknown };
      const skill = await revokeDynamicSkill(
        req.params.id,
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim().slice(0, 240)
          : 'Revoked by user.',
        defaultCapabilityRegistry,
      );
      res.json({ skill });
    } catch (err) {
      res.status(404).json({
        error: err instanceof Error ? err.message : 'Skill not found.',
      });
    }
  });

  app.post('/api/skills/:id/rollback', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { version?: unknown };
      if (typeof body.version !== 'string' || !body.version.trim()) {
        res.status(400).json({ error: 'Target version string is required.' });
        return;
      }
      const skill = await rollbackDynamicSkillVersion(
        req.params.id,
        body.version.trim(),
        defaultCapabilityRegistry,
      );
      res.json({ skill });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to roll back skill version.',
      });
    }
  });

  app.post('/api/skills/sandbox/verify', async (_req, res) => {
    const sandbox = await verifyOsSandboxRuntime();
    res.json({ sandbox });
  });

  app.post('/api/skills/:id/repair', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { failureReason?: unknown };
      const outcome = await repairDynamicWorkflowSkill({
        idOrSkillId: req.params.id,
        failureReason:
          typeof body.failureReason === 'string' && body.failureReason.trim()
            ? body.failureReason.trim().slice(0, 300)
            : undefined,
        registry: defaultCapabilityRegistry,
      });
      res.json({
        skill: outcome.repairedSkill,
        changesApplied: outcome.changesApplied,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to repair skill.',
      });
    }
  });

  app.delete('/api/skills/:id', async (req, res) => {
    const deleted = await removeDynamicSkillRecord(
      req.params.id,
      defaultCapabilityRegistry,
    );
    if (!deleted) {
      res.status(404).json({ error: 'Skill not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // --- Phase 5: Notes CRUD ---
  app.get('/api/notes', async (_req, res) => {
    const items = await listNotes();
    res.json({ items });
  });

  app.post('/api/notes', async (req, res) => {
    const body = (req.body ?? {}) as {
      title?: unknown;
      content?: unknown;
      tags?: unknown;
      pinned?: unknown;
    };
    if (
      typeof body.title !== 'string' ||
      !body.title.trim() ||
      typeof body.content !== 'string' ||
      !body.content.trim()
    ) {
      res.status(400).json({ error: 'Note title and content are required.' });
      return;
    }
    const created = await createNote({
      title: body.title.trim().slice(0, 140),
      content: body.content.trim().slice(0, 8000),
      tags: Array.isArray(body.tags)
        ? body.tags.filter((t): t is string => typeof t === 'string').slice(0, 10)
        : [],
      pinned: Boolean(body.pinned),
    });
    res.status(201).json({ item: created });
  });

  app.patch('/api/notes/:id', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Parameters<typeof updateNote>[1] = {};
    if (typeof body.title === 'string' && body.title.trim()) {
      patch.title = body.title.trim().slice(0, 140);
    }
    if (typeof body.content === 'string' && body.content.trim()) {
      patch.content = body.content.trim().slice(0, 8000);
    }
    if (Array.isArray(body.tags)) {
      patch.tags = body.tags.filter((t): t is string => typeof t === 'string').slice(0, 10);
    }
    if (typeof body.pinned === 'boolean') {
      patch.pinned = body.pinned;
    }
    const updated = await updateNote(req.params.id, patch);
    if (!updated) {
      res.status(404).json({ error: 'Note not found.' });
      return;
    }
    res.json({ item: updated });
  });

  app.delete('/api/notes/:id', async (req, res) => {
    const deleted = await deleteNote(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: 'Note not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // --- Phase 5: Generated Documents & Safe Downloads ---
  app.get('/api/documents', async (_req, res) => {
    const docs = await listGeneratedDocuments();
    res.json({
      items: docs.map((d) => ({
        id: d.id,
        filename: d.filename,
        title: d.title,
        format: d.format,
        mimeType: d.mimeType,
        sizeBytes: d.sizeBytes,
        createdAt: d.createdAt,
        downloadUrl: `/api/documents/${d.id}/download`,
      })),
    });
  });

  app.get('/api/documents/:id/download', async (req, res) => {
    const doc = await getGeneratedDocument(req.params.id);
    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }
    const safeFilename = doc.filename.replace(/[^a-zA-Z0-9._-]/g, '-');
    res.setHeader('Content-Type', doc.mimeType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeFilename}"`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(doc.content);
  });

  // --- Phase 5: Uploaded Workspace Files ---
  app.get('/api/files', async (_req, res) => {
    const files = await listUploadedFiles();
    res.json({
      items: files.map((f) => ({
        id: f.id,
        filename: f.filename,
        mimeType: f.mimeType,
        sizeBytes: f.sizeBytes,
        promptInjectionSignals: f.promptInjectionSignals,
        createdAt: f.createdAt,
      })),
    });
  });

  app.post('/api/files/upload', async (req, res) => {
    const body = (req.body ?? {}) as {
      filename?: unknown;
      mimeType?: unknown;
      textContent?: unknown;
      base64Data?: unknown;
    };
    const rawName =
      typeof body.filename === 'string' && body.filename.trim()
        ? body.filename.trim()
        : '';
    if (!rawName) {
      res.status(400).json({ error: 'Filename is required.' });
      return;
    }
    const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 120);
    const allowedExt = /\.(txt|md|markdown|json|csv|tsv|log|yaml|yml|xml|ts|tsx|js|jsx|py)$/i;
    if (!allowedExt.test(safeName)) {
      res.status(400).json({
        error:
          'Unsupported text/structured file extension. Allowed: txt, md, json, csv, tsv, log, yaml, xml, ts, js, py.',
      });
      return;
    }

    let textContent = '';
    if (typeof body.textContent === 'string') {
      textContent = body.textContent;
    } else if (typeof body.base64Data === 'string') {
      textContent = Buffer.from(body.base64Data, 'base64').toString('utf8');
    } else {
      res.status(400).json({ error: 'File textContent or base64Data is required.' });
      return;
    }

    const byteSize = Buffer.byteLength(textContent, 'utf8');
    if (byteSize === 0 || byteSize > AGENT_LIMITS.MAX_UPLOADED_FILE_BYTES) {
      res.status(400).json({
        error: `File size must be between 1 byte and ${AGENT_LIMITS.MAX_UPLOADED_FILE_BYTES} bytes.`,
      });
      return;
    }

    const mimeType =
      typeof body.mimeType === 'string' && body.mimeType.trim()
        ? body.mimeType.trim().slice(0, 80)
        : 'text/plain; charset=utf-8';
    const signals = detectPromptInjectionSignals(textContent);

    const stored = await createUploadedFile({
      filename: safeName,
      mimeType,
      textContent,
      promptInjectionSignals: signals,
    });

    res.status(201).json({
      item: {
        id: stored.id,
        filename: stored.filename,
        mimeType: stored.mimeType,
        sizeBytes: stored.sizeBytes,
        promptInjectionSignals: stored.promptInjectionSignals,
        createdAt: stored.createdAt,
      },
    });
  });

  app.delete('/api/files/:id', async (req, res) => {
    const deleted = await deleteUploadedFile(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: 'Uploaded file not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // Settings routes
  app.get('/api/settings', async (_req, res) => {
    const settings = await getSettings();
    res.json({ settings });
  });

  app.put('/api/settings', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    if (typeof body.lightweightMode === 'boolean') {
      patch.lightweightMode = body.lightweightMode;
    }
    if (
      body.orbGeometry === 'auto' ||
      body.orbGeometry === 'sphere' ||
      body.orbGeometry === 'lattice' ||
      body.orbGeometry === 'torus' ||
      body.orbGeometry === 'geodesic'
    ) {
      patch.orbGeometry = body.orbGeometry;
    }
    if (body.voiceMode === 'live-voice' || body.voiceMode === 'live-transcribe') {
      patch.voiceMode = body.voiceMode;
    }
    if (
      body.voiceName === 'Zephyr' ||
      body.voiceName === 'Kore' ||
      body.voiceName === 'Fenrir' ||
      body.voiceName === 'Puck' ||
      body.voiceName === 'Charon'
    ) {
      patch.voiceName = body.voiceName;
    }
    if (typeof body.includeMemoryContext === 'boolean') {
      patch.includeMemoryContext = body.includeMemoryContext;
    }
    if (typeof body.autoExtractMemory === 'boolean') {
      patch.autoExtractMemory = body.autoExtractMemory;
    }
    if (typeof body.semanticSearchEnabled === 'boolean') {
      patch.semanticSearchEnabled = body.semanticSearchEnabled;
    }
    if (
      typeof body.memoryRetentionDays === 'number' &&
      Number.isFinite(body.memoryRetentionDays)
    ) {
      patch.memoryRetentionDays = Math.max(
        0,
        Math.min(365, Math.round(body.memoryRetentionDays)),
      );
    }
    if (body.aiProvider === 'gemini' || body.aiProvider === 'groq') {
      patch.aiProvider = body.aiProvider;
    }
    if (typeof body.geminiModel === 'string' && body.geminiModel.trim()) {
      patch.geminiModel = body.geminiModel.trim().slice(0, 120);
    }
    if (typeof body.groqModel === 'string' && body.groqModel.trim()) {
      patch.groqModel = body.groqModel.trim().slice(0, 120);
    }
    if (typeof body.enableFallback === 'boolean') {
      patch.enableFallback = body.enableFallback;
    }
    if (typeof body.enableTools === 'boolean') {
      patch.enableTools = body.enableTools;
    }
    if (typeof body.requestTimeoutMs === 'number' && Number.isFinite(body.requestTimeoutMs)) {
      patch.requestTimeoutMs = Math.max(5000, Math.min(60000, Math.round(body.requestTimeoutMs)));
    }
    if (typeof body.maxRetries === 'number' && Number.isFinite(body.maxRetries)) {
      patch.maxRetries = Math.max(0, Math.min(3, Math.round(body.maxRetries)));
    }
    if (typeof body.wakeWordEnabled === 'boolean') {
      patch.wakeWordEnabled = body.wakeWordEnabled;
    }
    if (typeof body.wakePhrase === 'string' && body.wakePhrase.trim()) {
      patch.wakePhrase = body.wakePhrase.trim().toLowerCase().slice(0, 48);
    }
    if (
      typeof body.wakeWordSensitivity === 'number' &&
      Number.isFinite(body.wakeWordSensitivity)
    ) {
      patch.wakeWordSensitivity = Math.max(
        0.1,
        Math.min(0.95, Number(body.wakeWordSensitivity.toFixed(2))),
      );
    }
    if (
      typeof body.inactivityTimeoutSeconds === 'number' &&
      Number.isFinite(body.inactivityTimeoutSeconds)
    ) {
      patch.inactivityTimeoutSeconds = Math.max(
        0,
        Math.min(600, Math.round(body.inactivityTimeoutSeconds)),
      );
    }
    if (typeof body.continuousFollowUp === 'boolean') {
      patch.continuousFollowUp = body.continuousFollowUp;
    }
    if (typeof body.activationChimeEnabled === 'boolean') {
      patch.activationChimeEnabled = body.activationChimeEnabled;
    }
    if (typeof body.autoStartOnWindowsLogin === 'boolean') {
      patch.autoStartOnWindowsLogin = body.autoStartOnWindowsLogin;
    }
    if (typeof body.minimizedTrayStartup === 'boolean') {
      patch.minimizedTrayStartup = body.minimizedTrayStartup;
    }
    if (typeof body.lifecycleNotifications === 'boolean') {
      patch.lifecycleNotifications = body.lifecycleNotifications;
    }
    if (typeof body.micMuted === 'boolean') {
      patch.micMuted = body.micMuted;
    }
    if (typeof body.micDevicePreferred === 'string' && body.micDevicePreferred.trim()) {
      patch.micDevicePreferred = body.micDevicePreferred.trim().slice(0, 120);
    }
    if (
      typeof body.postSpeechCooldownMs === 'number' &&
      Number.isFinite(body.postSpeechCooldownMs)
    ) {
      patch.postSpeechCooldownMs = Math.max(
        250,
        Math.min(5000, Math.round(body.postSpeechCooldownMs)),
      );
    }

    const settings = await updateSettings(patch);
    const lifecyclePatch: Partial<LifecycleConfig> = {
      wakeWordEnabled: settings.wakeWordEnabled,
      wakePhrase: settings.wakePhrase,
      wakeWordSensitivity: settings.wakeWordSensitivity,
      inactivityTimeoutSeconds: settings.inactivityTimeoutSeconds,
      continuousFollowUp: settings.continuousFollowUp,
      activationChimeEnabled: settings.activationChimeEnabled,
      autoStartOnWindowsLogin: settings.autoStartOnWindowsLogin,
      minimizedTrayStartup: settings.minimizedTrayStartup,
      lifecycleNotifications: settings.lifecycleNotifications,
      micMuted: settings.micMuted,
      micDevicePreferred: settings.micDevicePreferred,
      postSpeechCooldownMs: settings.postSpeechCooldownMs,
    };
    defaultLifecycleCoordinator.updateConfig(lifecyclePatch);
    void defaultCompanionClient.updateLifecycleConfig({
      wakeWordEnabled: settings.wakeWordEnabled,
      wakePhrase: settings.wakePhrase,
      sensitivity: settings.wakeWordSensitivity,
      muted: settings.micMuted,
      postSpeechCooldownMs: settings.postSpeechCooldownMs,
    });
    res.json({ settings });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    if (!matchesRequest(request, allowedHosts) ||
        (desktopToken && request.headers['x-project-x-desktop'] !== desktopToken)) {
      socket.destroy();
      return;
    }
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    if (url.pathname === '/ws/live' || url.pathname === '/ws/transcribe') {
      if (isDisabled()) {
        socket.destroy();
        return;
      }
      const lease = url.searchParams.get('micLeaseId');
      if (!lease || lease !== issuedBrowserLease || lease !== defaultLifecycleCoordinator.getSnapshot().micLeaseId ||
          activeVoiceSocket !== null) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, async (ws) => {
        voiceSockets.add(ws);
        ws.once('close', () => voiceSockets.delete(ws));
        activeVoiceSocket = { socket: ws, lease };
        ws.once('close', () => {
          if (activeVoiceSocket?.socket !== ws) return;
          activeVoiceSocket = null;
          // Give the owner time to report its more specific standby reason.
          setTimeout(() => {
            if (activeVoiceSocket || defaultLifecycleCoordinator.getSnapshot().micLeaseId !== lease) return;
            const standby = defaultLifecycleCoordinator.enterStandby('manual', 'Voice socket closed.');
            traceMic('mic_socket_closed', standby.micOwner);
            void defaultCompanionClient.sendLifecycleCommand('standby', {
              handBackMic: standby.micOwner === 'companion_wake_word',
            });
          }, 500).unref();
        });
        try {
          if (url.pathname === '/ws/live') {
            const settings = await getSettings();
            const [memories, tasks] = await Promise.all([
              settings.includeMemoryContext ? listMemories() : Promise.resolve([]),
              listTasks(),
            ]);
            if (isDisabled() || ws.readyState !== ws.OPEN) return;
            const sessionId = normalizeSessionId(url.searchParams.get('sessionId'));
            await handleLiveVoiceSocket(ws, {
              sessionId,
              voiceName: settings.voiceName,
              memories,
              tasks,
            });
          } else {
            await handleLiveTranscribeSocket(ws);
          }
        } catch (error) {
          console.warn('Voice session initialization failed', error instanceof Error ? error.name : 'UnknownError');
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'error', code: 'VOICE_START_FAILED', message: 'OPHION could not start the Gemini voice session.' }));
            ws.close(1011, 'VOICE_START_FAILED');
          }
        }
      });
    } else {
      socket.destroy();
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  let reminderTickRunning = false;
  const deliverReminders = async () => {
    if (reminderTickRunning || !process.send || !process.connected || isDisabled()) return;
    reminderTickRunning = true;
    try {
      if (!(await getSettings()).lifecycleNotifications) return;
      const due = await claimDueReminders();
      if (due.length && process.connected) process.send?.({ type: 'command-reminders-due', count: due.length }, () => {});
    } catch {
      console.warn('Could not check for due reminders.');
    } finally {
      reminderTickRunning = false;
    }
  };
  const reminderTimer = setInterval(() => void deliverReminders(), 5000);
  reminderTimer.unref();
  server.listen(PORT, host, () => {
    console.log(`OPHION server listening on http://${host}:${PORT}`);
    defaultCompanionClient.startMonitor(desktopToken ? 5000 : undefined);
    void deliverReminders();
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(reminderTimer);
    console.log(`[lifecycle] Received ${signal}; performing graceful shutdown...`);
    unsubscribeCompanionLifecycle();
    defaultLifecycleCoordinator.dispose();
    defaultCompanionClient.stopMonitor();
    wss.clients.forEach((client) => {
      try {
        client.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
    });
    await processLock.release();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref?.();
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  if (process.send) process.once('disconnect', () => void shutdown('desktop closed'));
}

startServer().catch((err) => {
  console.error('Failed to start OPHION server:', err);
  process.exit(1);
});
