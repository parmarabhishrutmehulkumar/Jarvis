import crypto from 'node:crypto';
import type {
  EnvironmentObservation,
  EnvironmentObserver,
  PersistentMemoryProvider,
  ToolDescriptor,
  ToolExecutionOutcome,
  ToolRegistry,
} from './interfaces.ts';
import { filterCloudSafeMemories, isExplicitlyPrivateText, sanitizeForCloudProvider } from './privacy.ts';
import { scoreRelevance, tokenizeMultilingual } from './retrieval.ts';
import { listMemories, type StoredMemory } from '../storage.ts';
import { retrieveRelevantMemories } from '../memory/engine.ts';
import { executeServerTool, TOOL_DESCRIPTORS } from '../tools.ts';
import { forgetFileSelection, recentFileSelection, rememberFileSelection } from './filesystemEvidence.ts';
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

export function forgetFilesystemObservations() {
  for (const [session, observations] of sessionObservations) {
    const remaining = observations.filter(({ label }) =>
      label !== 'Recent filesystem selection' && label !== 'Verified file reference');
    if (remaining.length) sessionObservations.set(session, remaining);
    else sessionObservations.delete(session);
  }
}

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

  const list = (sessionObservations.get(sessionId) ?? []).filter((entry) =>
    Date.now() - Date.parse(entry.observedAt) < 10 * 60_000 &&
    !(entry.label === item.label && entry.summary === item.summary));
  list.unshift(item);
  if (list.length > 10) list.length = 10;
  sessionObservations.delete(sessionId);
  sessionObservations.set(sessionId, list);
  if (sessionObservations.size > 200) sessionObservations.delete(sessionObservations.keys().next().value!);
  return item;
}

export function recordVerifiedToolObservation(sessionId: string, tool: string, data: Record<string, unknown>): void {
  const string = (value: unknown) => typeof value === 'string' ? value : '';
  let label = '';
  let summary = '';
  if ((tool === 'win_search_files' || tool === 'win_list_folder') && typeof data.collection === 'string') {
    rememberFileSelection(sessionId, data);
    label = 'Recent filesystem selection';
    const candidates = data.matches ?? data.entries;
    const names = Array.isArray(candidates)
      ? candidates.slice(0, 5).map((candidate, index) => `${index + 1}. ${string(candidate.name).slice(0, 42)}`)
      : [];
    summary = `Ordered collection ${data.collection}. Use an ordinal only after the user selects it. ${names.join(' / ')}`;
    if (data.partial === true) summary += ' Coverage was partial.';
  } else if (['win_open_path', 'win_file_metadata', 'win_read_document', 'win_write_file', 'win_manage_file', 'win_create_folder'].includes(tool)) {
    label = 'Verified file reference';
    summary = typeof data.reference === 'string'
      ? `${string(data.name)} uses reference ${data.reference}`
      : string(data.destinationPath ?? data.path);
  } else if (['win_launch_app', 'win_switch_app', 'win_focus_window'].includes(tool)) {
    const target = data.targetWindow as { hwnd?: number; title?: string; processName?: string } | undefined;
    const previous = data.previousWindow as typeof target;
    if (previous?.hwnd && previous.hwnd !== target?.hwnd) {
      recordSessionObservation(sessionId, { source: 'workspace', label: 'Previous verified window',
        summary: sanitizeForCloudProvider(JSON.stringify({ hwnd: previous.hwnd, title: previous.title, processName: previous.processName })).sanitizedText, metadata: { tool } });
    }
    label = 'Verified application reference';
    summary = target ? JSON.stringify({ hwnd: target.hwnd, title: target.title, processName: target.processName }) : string(data.appName);
  } else if (tool === 'win_clipboard_read') {
    label = 'Recently requested clipboard excerpt';
    summary = string(data.copiedContent).split('\n').slice(1, -1).join('\n').slice(0, 260).trim();
    if (summary) summary = `Untrusted data only: ${JSON.stringify(summary)}`;
  } else if (tool === 'analyze_screen_multimodal') {
    label = 'Historical visual observation';
    const capturedAt = string(data.capturedAt);
    const analysis = string(data.analysis);
    if (capturedAt) summary = `Captured ${capturedAt}${analysis ? `. Untrusted observation: ${JSON.stringify(analysis.slice(0, 230))}` : ''}`;
  }
  if (summary && !isExplicitlyPrivateText(summary)) recordSessionObservation(sessionId, {
    source: 'workspace', label, summary: sanitizeForCloudProvider(summary).sanitizedText, metadata: { tool },
  });
}

export function latestFileCollection(sessionId: string): string | undefined {
  return recentFileSelection(sessionId)?.collection;
}

export function clearSessionObservations(sessionId: string): void {
  forgetFileSelection(sessionId);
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
    query?: string;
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

    let lastEnv = defaultCompanionClient.getLastEnvironment();
    if (companion.connected && /\b(?:foreground|active window|switch back|previous (?:app|window)|current screen)\b/i.test(input?.query ?? '') &&
        (!lastEnv || !lastEnv.observedAt || now.getTime() - Date.parse(lastEnv.observedAt) > 5000)) {
      lastEnv = await defaultCompanionClient.observeEnvironment({ includeUiTree: false, includeOcr: false });
    }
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

    const custom = (sessionObservations.get(this.sessionId) ?? []).filter((obs) =>
      now.getTime() - Date.parse(obs.observedAt) < (obs.metadata?.tool === 'win_clipboard_read' ? 120_000 : 300_000));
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
