import crypto from 'node:crypto';
import type {
  EnvironmentObservation,
  EnvironmentObserver,
  PersistentMemoryProvider,
  ToolDescriptor,
  ToolExecutionOutcome,
  ToolRegistry,
} from './interfaces.ts';
import { filterCloudSafeMemories, isExplicitlyPrivateText } from './privacy.ts';
import { scoreRelevance, tokenizeMultilingual } from './retrieval.ts';
import { listMemories, type StoredMemory } from '../storage.ts';
import { retrieveRelevantMemories } from '../memory/engine.ts';
import { executeServerTool, TOOL_DESCRIPTORS } from '../tools.ts';
import { defaultCompanionClient } from '../companion/client.ts';

export class JsonPersistentMemoryProvider implements PersistentMemoryProvider {
  public readonly name = 'json-memory-store';

  async listAll(): Promise<StoredMemory[]> {
    return listMemories();
  }

  async queryRelevant(
    query: string,
    options?: { limit?: number; includePrivate?: boolean },
  ): Promise<StoredMemory[]> {
    const { results } = await retrieveRelevantMemories({
      query,
      limit: options?.limit ?? 6,
      includePrivate: options?.includePrivate ?? false,
      recordMetrics: false,
    });
    return results.map((r) => r.memory);
  }
}

const sessionObservations = new Map<string, EnvironmentObservation[]>();

export function recordSessionObservation(
  sessionId: string,
  obs: {
    source: EnvironmentObservation['source'];
    label: string;
    summary: string;
    sensitivity?: EnvironmentObservation['sensitivity'];
    metadata?: Record<string, string | number | boolean>;
  },
): EnvironmentObservation {
  const sensitivity =
    obs.sensitivity === 'private' || isExplicitlyPrivateText(obs.summary)
      ? 'private'
      : 'standard';

  const item: EnvironmentObservation = {
    id: crypto.randomUUID(),
    source: obs.source,
    label: obs.label.trim().slice(0, 80),
    summary: obs.summary.trim().slice(0, 400),
    sensitivity,
    observedAt: new Date().toISOString(),
    metadata: obs.metadata,
  };

  const list = sessionObservations.get(sessionId) ?? [];
  list.unshift(item);
  if (list.length > 10) list.length = 10;
  sessionObservations.set(sessionId, list);
  return item;
}

export function clearSessionObservations(sessionId: string): void {
  sessionObservations.delete(sessionId);
}

export class RuntimeEnvironmentObserver implements EnvironmentObserver {
  public readonly name = 'project-x-runtime-observer';
  private readonly sessionId: string;

  constructor(sessionId = 'default-session') {
    this.sessionId = sessionId;
  }

  async capture(input?: {
    channel?: 'text' | 'live-voice' | 'live-transcribe';
    activeSection?: string;
    voiceMode?: string;
    extraObservations?: EnvironmentObservation[];
  }): Promise<EnvironmentObservation[]> {
    const now = new Date();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const base: EnvironmentObservation[] = [
      {
        id: 'runtime-clock',
        source: 'runtime',
        label: 'Clock',
        summary: `${now.toISOString()} (${tz})`,
        sensitivity: 'standard',
        observedAt: now.toISOString(),
      },
      {
        id: 'active-channel',
        source: input?.channel === 'live-voice' ? 'audio' : 'workspace',
        label: 'Channel',
        summary: `Active modality: ${input?.channel ?? 'text'}${input?.voiceMode ? ` (${input.voiceMode})` : ''}${input?.activeSection ? `, view: ${input.activeSection}` : ''}`,
        sensitivity: 'standard',
        observedAt: now.toISOString(),
      },
    ];

    const companion = defaultCompanionClient.getStatus();
    base.push({
      id: 'windows-companion-status',
      source: 'runtime',
      label: 'Windows Companion',
      summary: companion.connected
        ? `Connected (${companion.platform ?? 'win32'}, ${companion.capabilityCount} OS tools ready, folders: ${Object.keys(companion.authorizedFolders).join(', ') || 'default'})`
        : `Disconnected (${companion.hostedEnvironmentLikely ? 'hosted cloud sandbox' : 'companion offline'})`,
      sensitivity: 'standard',
      observedAt: now.toISOString(),
    });

    const lastEnv = defaultCompanionClient.getLastEnvironment();
    if (companion.connected && lastEnv) {
      const activeLabel = lastEnv.activeWindow
        ? `${lastEnv.activeWindow.title} (${lastEnv.activeWindow.processName || 'app'})`
        : 'Unknown';
      const workspacesLabel =
        lastEnv.detectedWorkspaces && lastEnv.detectedWorkspaces.length > 0
          ? `; dev projects: ${lastEnv.detectedWorkspaces.map((w) => w.name).slice(0, 6).join(', ')}`
          : '';
      base.push({
        id: 'windows-environment-observation',
        source: 'workspace',
        label: 'Windows Environment',
        summary: `Active window: ${activeLabel}; open windows: ${lastEnv.openWindows.length}; UI elements: ${lastEnv.interactiveElements.length}${workspacesLabel}`,
        sensitivity: 'standard',
        observedAt: lastEnv.observedAt || now.toISOString(),
      });
    }

    const custom = sessionObservations.get(this.sessionId) ?? [];
    const extra = input?.extraObservations ?? [];
    return [...base, ...custom, ...extra];
  }
}

export class ServerToolRegistry implements ToolRegistry {
  listDescriptors(): ToolDescriptor[] {
    return TOOL_DESCRIPTORS;
  }

  getDescriptor(name: string): ToolDescriptor | undefined {
    return TOOL_DESCRIPTORS.find((t) => t.name === name);
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolExecutionOutcome> {
    return executeServerTool(name, args);
  }
}
