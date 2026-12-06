import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  AgentExecutionRunSummary,
  AssistantSettings,
  AssistantState,
  CapabilityRegistryEntry,
  CompanionAuditEntry,
  CompanionPendingApproval,
  CompanionStatusSnapshot,
  ContextBudgetSummary,
  GatewayMetricsSummary,
  GeneratedDocumentItem,
  MemoryEntry,
  MemoryRetrievalMetrics,
  NavSection,
  NoteItem,
  ProviderDiagnosticResult,
  StateTransitionEvent,
  SystemCapabilities,
  TaskItem,
  TaskStatus,
  TokenUsageMetrics,
  TranscriptEntry,
  UploadedFileItem,
  WindowsCompanionSpecSummary,
  WorkingMemorySnapshot,
} from '../types/assistant';
import { canTransition, STATE_PROFILES } from '../state/assistantMachine';
import {
  cancelBrowserSynthesis,
  float32ToPcm16Base64,
  GaplessPcmPlayer,
  speakWithBrowserSynthesis,
} from '../audio/liveAudioSession';

interface AssistantContextValue {
  state: AssistantState;
  stateReason: string;
  stateHistory: StateTransitionEvent[];
  activeSection: NavSection;
  setActiveSection: (section: NavSection) => void;
  transcriptOpen: boolean;
  setTranscriptOpen: (open: boolean) => void;
  transcript: TranscriptEntry[];
  interimTranscript: string;
  isStreaming: boolean;
  streamingEntryId: string | null;
  clearTranscript: () => void;
  settings: AssistantSettings;
  updateSettings: (patch: Partial<AssistantSettings>) => Promise<void>;
  capabilities: SystemCapabilities | null;
  diagnostics: ProviderDiagnosticResult[];
  diagnosticsRunning: boolean;
  runDiagnostics: () => Promise<void>;
  gatewayMetrics: GatewayMetricsSummary | null;
  refreshMetrics: () => Promise<void>;
  memories: MemoryEntry[];
  memoryMetrics: MemoryRetrievalMetrics | null;
  refreshMemoryMetrics: () => Promise<void>;
  addMemory: (input: {
    title: string;
    content: string;
    category: MemoryEntry['category'];
    memoryType?: MemoryEntry['memoryType'];
    sensitivity?: MemoryEntry['sensitivity'];
    importance?: number;
    projectName?: string;
    expiresInDays?: number;
    tags?: string[];
  }) => Promise<void>;
  editMemory: (
    id: string,
    patch: Partial<{
      title: string;
      content: string;
      category: MemoryEntry['category'];
      memoryType: MemoryEntry['memoryType'];
      sensitivity: MemoryEntry['sensitivity'];
      confidence: MemoryEntry['confidence'];
      importance: number;
      projectName: string;
    }>,
  ) => Promise<void>;
  searchMemories: (
    query: string,
    filters?: {
      category?: MemoryEntry['category'];
      memoryType?: MemoryEntry['memoryType'];
    },
  ) => Promise<{
    items: MemoryEntry[];
    retrievalLatencyMs: number;
    usedSemanticEmbeddings: boolean;
    tokenEstimate: number;
  }>;
  exportMemories: (excludePrivate: boolean) => Promise<Record<string, unknown>>;
  importMemoriesBundle: (
    bundle: unknown,
  ) => Promise<{ imported: number; skippedDuplicates: number; updated: number }>;
  runMemoryMaintenance: () => Promise<{
    expiredPruned: number;
    remainingCount: number;
  }>;
  removeMemory: (id: string) => Promise<void>;
  tasks: TaskItem[];
  addTask: (input: {
    title: string;
    notes: string;
    priority: TaskItem['priority'];
  }) => Promise<void>;
  setTaskStatus: (id: string, status: TaskStatus) => Promise<void>;
  removeTask: (id: string) => Promise<void>;
  agentRuns: AgentExecutionRunSummary[];
  refreshAgentRuns: () => Promise<void>;
  approveAgentRun: (runId: string) => Promise<void>;
  rejectAgentRun: (runId: string, reason?: string) => Promise<void>;
  cancelAgentRun: (runId: string) => Promise<void>;
  rollbackAgentRun: (runId: string) => Promise<void>;
  notes: NoteItem[];
  addNote: (input: { title: string; content: string; tags?: string[] }) => Promise<void>;
  removeNote: (id: string) => Promise<void>;
  documents: GeneratedDocumentItem[];
  uploadedFiles: UploadedFileItem[];
  uploadWorkspaceFile: (file: File) => Promise<void>;
  removeUploadedFile: (id: string) => Promise<void>;
  capabilityRegistry: CapabilityRegistryEntry[];
  windowsCompanionSpec: WindowsCompanionSpecSummary | null;
  companionStatus: CompanionStatusSnapshot | null;
  companionAudit: CompanionAuditEntry[];
  companionApprovals: CompanionPendingApproval[];
  refreshCompanion: () => Promise<void>;
  reconnectCompanion: () => Promise<void>;
  toggleCompanionPermission: (
    toolName: string,
    patch: { enabled?: boolean; requireConfirmation?: boolean },
  ) => Promise<void>;
  triggerEmergencyStop: (reason?: string) => Promise<void>;
  resetEmergencyStop: () => Promise<void>;
  resolveCompanionApproval: (approvalId: string, approved: boolean) => Promise<void>;
  workingMemory: WorkingMemorySnapshot | null;
  lastContextBudget: ContextBudgetSummary | null;
  resetContextSession: () => Promise<void>;
  transitionTo: (next: AssistantState, reason: string, force?: boolean) => void;
  sendTextPrompt: (text: string) => Promise<void>;
  cancelActiveRequest: () => void;
  transcribeUploadedAudio: (file: File) => Promise<void>;
  micActive: boolean;
  toggleMicrophone: () => Promise<void>;
  stopMicrophone: () => void;
  audioInputLevelRef: React.MutableRefObject<number>;
  audioOutputLevelRef: React.MutableRefObject<number>;
  lastError: string | null;
  dismissError: () => void;
}

const DEFAULT_SETTINGS: AssistantSettings = {
  lightweightMode: false,
  orbGeometry: 'auto',
  voiceMode: 'live-voice',
  voiceName: 'Zephyr',
  localSpeechSynthesis: false,
  includeMemoryContext: true,
  autoExtractMemory: true,
  semanticSearchEnabled: true,
  memoryRetentionDays: 0,
  aiProvider: 'gemini',
  geminiModel: 'gemini-4-hydrogen',
  groqModel: 'llama-3.3-70b-versatile',
  enableFallback: true,
  enableTools: true,
  requestTimeoutMs: 25000,
  maxRetries: 2,
};

const AssistantContext = createContext<AssistantContextValue | null>(null);

function makeEntry(
  role: TranscriptEntry['role'],
  content: string,
  stateAtCreation: AssistantState,
  extra?: Partial<TranscriptEntry>,
): TranscriptEntry {
  return {
    id: crypto.randomUUID(),
    role,
    content,
    timestamp: new Date().toISOString(),
    stateAtCreation,
    ...extra,
  };
}

export function AssistantProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AssistantState>(AssistantState.STANDBY);
  const [stateReason, setStateReason] = useState<string>(
    STATE_PROFILES[AssistantState.STANDBY].descriptor,
  );
  const [stateHistory, setStateHistory] = useState<StateTransitionEvent[]>([]);
  const [activeSection, setActiveSection] = useState<NavSection>('core');
  const [transcriptOpen, setTranscriptOpen] = useState<boolean>(false);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [interimTranscript, setInterimTranscript] = useState<string>('');
  const [isStreaming, setIsStreaming] = useState<boolean>(false);
  const [streamingEntryId, setStreamingEntryId] = useState<string | null>(null);
  const [settings, setSettings] = useState<AssistantSettings>(DEFAULT_SETTINGS);
  const [capabilities, setCapabilities] = useState<SystemCapabilities | null>(null);
  const [diagnostics, setDiagnostics] = useState<ProviderDiagnosticResult[]>([]);
  const [diagnosticsRunning, setDiagnosticsRunning] = useState<boolean>(false);
  const [gatewayMetrics, setGatewayMetrics] = useState<GatewayMetricsSummary | null>(null);
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [memoryMetrics, setMemoryMetrics] = useState<MemoryRetrievalMetrics | null>(null);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [agentRuns, setAgentRuns] = useState<AgentExecutionRunSummary[]>([]);
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [documents, setDocuments] = useState<GeneratedDocumentItem[]>([]);
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFileItem[]>([]);
  const [capabilityRegistry, setCapabilityRegistry] = useState<CapabilityRegistryEntry[]>([]);
  const [windowsCompanionSpec, setWindowsCompanionSpec] =
    useState<WindowsCompanionSpecSummary | null>(null);
  const [companionStatus, setCompanionStatus] =
    useState<CompanionStatusSnapshot | null>(null);
  const [companionAudit, setCompanionAudit] = useState<CompanionAuditEntry[]>([]);
  const [companionApprovals, setCompanionApprovals] = useState<CompanionPendingApproval[]>([]);
  const [workingMemory, setWorkingMemory] = useState<WorkingMemorySnapshot | null>(null);
  const [lastContextBudget, setLastContextBudget] =
    useState<ContextBudgetSummary | null>(null);
  const [micActive, setMicActive] = useState<boolean>(false);
  const [lastError, setLastError] = useState<string | null>(null);

  const sessionIdRef = useRef<string>(crypto.randomUUID());
  const stateRef = useRef<AssistantState>(AssistantState.STANDBY);
  const settingsRef = useRef<AssistantSettings>(DEFAULT_SETTINGS);
  const audioInputLevelRef = useRef<number>(0);
  const audioOutputLevelRef = useRef<number>(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micCtxRef = useRef<AudioContext | null>(null);
  const micProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const playerRef = useRef<GaplessPcmPlayer | null>(null);
  const liveOutputBufferRef = useRef<string>('');
  const liveInputBufferRef = useRef<string>('');

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const transitionTo = useCallback(
    (next: AssistantState, reason: string, force = false) => {
      const current = stateRef.current;
      if (!canTransition(current, next, force)) {
        return;
      }
      stateRef.current = next;
      setState(next);
      setStateReason(reason);
      if (next !== AssistantState.ERROR) {
        setLastError(null);
      }
      setStateHistory((prev) => [
        {
          from: current,
          to: next,
          reason,
          timestamp: new Date().toISOString(),
        },
        ...prev.slice(0, 24),
      ]);
    },
    [],
  );

  const refreshMemories = useCallback(async () => {
    try {
      const res = await fetch('/api/memory');
      if (res.ok) {
        const json = (await res.json()) as {
          items: MemoryEntry[];
          metrics?: MemoryRetrievalMetrics;
        };
        setMemories(json.items);
        if (json.metrics) setMemoryMetrics(json.metrics);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const refreshMemoryMetrics = useCallback(async () => {
    try {
      const res = await fetch('/api/memory/metrics');
      if (res.ok) {
        const json = (await res.json()) as { metrics: MemoryRetrievalMetrics };
        setMemoryMetrics(json.metrics);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const refreshTasks = useCallback(async () => {
    try {
      const res = await fetch('/api/tasks');
      if (res.ok) {
        const json = (await res.json()) as { items: TaskItem[] };
        setTasks(json.items);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const refreshAgentRuns = useCallback(async () => {
    try {
      const res = await fetch('/api/agent/runs');
      if (res.ok) {
        const json = (await res.json()) as { items: AgentExecutionRunSummary[] };
        setAgentRuns(json.items);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const refreshNotes = useCallback(async () => {
    try {
      const res = await fetch('/api/notes');
      if (res.ok) {
        const json = (await res.json()) as { items: NoteItem[] };
        setNotes(json.items);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const refreshDocuments = useCallback(async () => {
    try {
      const res = await fetch('/api/documents');
      if (res.ok) {
        const json = (await res.json()) as { items: GeneratedDocumentItem[] };
        setDocuments(json.items);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const refreshUploadedFiles = useCallback(async () => {
    try {
      const res = await fetch('/api/files');
      if (res.ok) {
        const json = (await res.json()) as { items: UploadedFileItem[] };
        setUploadedFiles(json.items);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const refreshMetrics = useCallback(async () => {
    try {
      const res = await fetch('/api/gateway/metrics');
      if (res.ok) {
        const json = (await res.json()) as { metrics: GatewayMetricsSummary };
        setGatewayMetrics(json.metrics);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const refreshWorkingMemory = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/context/session?sessionId=${encodeURIComponent(sessionIdRef.current)}`,
      );
      if (res.ok) {
        const json = (await res.json()) as { session: WorkingMemorySnapshot };
        setWorkingMemory(json.session);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const refreshCompanion = useCallback(async () => {
    try {
      const [statusRes, auditRes, approvalsRes, regRes, capRes] = await Promise.all([
        fetch('/api/companion/status'),
        fetch('/api/companion/audit?limit=80'),
        fetch('/api/companion/approvals'),
        fetch('/api/capabilities/registry'),
        fetch('/api/system/capabilities'),
      ]);
      if (statusRes.ok) {
        const json = (await statusRes.json()) as { status: CompanionStatusSnapshot };
        setCompanionStatus(json.status);
      }
      if (auditRes.ok) {
        const json = (await auditRes.json()) as { entries: CompanionAuditEntry[] };
        setCompanionAudit(json.entries ?? []);
      }
      if (approvalsRes.ok) {
        const json = (await approvalsRes.json()) as { approvals: CompanionPendingApproval[] };
        setCompanionApprovals(json.approvals ?? []);
      }
      if (regRes.ok) {
        const regJson = (await regRes.json()) as {
          capabilities: CapabilityRegistryEntry[];
          windowsCompanion: WindowsCompanionSpecSummary;
        };
        setCapabilityRegistry(regJson.capabilities);
        setWindowsCompanionSpec(regJson.windowsCompanion);
      }
      if (capRes.ok) {
        const capJson = (await capRes.json()) as SystemCapabilities;
        setCapabilities(capJson);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const reconnectCompanion = useCallback(async () => {
    const res = await fetch('/api/companion/reconnect', { method: 'POST' });
    if (res.ok) {
      const json = (await res.json()) as { status: CompanionStatusSnapshot };
      setCompanionStatus(json.status);
    }
    await refreshCompanion();
  }, [refreshCompanion]);

  const toggleCompanionPermission = useCallback(
    async (
      toolName: string,
      patch: { enabled?: boolean; requireConfirmation?: boolean },
    ) => {
      const res = await fetch(
        `/api/companion/permissions/${encodeURIComponent(toolName)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        },
      );
      if (res.ok) {
        const json = (await res.json()) as { status: CompanionStatusSnapshot };
        setCompanionStatus(json.status);
      }
      await refreshCompanion();
    },
    [refreshCompanion],
  );

  const triggerEmergencyStop = useCallback(
    async (reason?: string) => {
      const res = await fetch('/api/companion/emergency-stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      });
      if (res.ok) {
        const json = (await res.json()) as { status: CompanionStatusSnapshot };
        setCompanionStatus(json.status);
      }
      transitionTo(AssistantState.ERROR, 'Windows Companion emergency stop active', true);
      await refreshCompanion();
    },
    [refreshCompanion, transitionTo],
  );

  const resetEmergencyStop = useCallback(async () => {
    const res = await fetch('/api/companion/emergency-stop/reset', {
      method: 'POST',
    });
    if (res.ok) {
      const json = (await res.json()) as { status: CompanionStatusSnapshot };
      setCompanionStatus(json.status);
    }
    if (stateRef.current === AssistantState.ERROR) {
      transitionTo(AssistantState.STANDBY, 'Windows Companion emergency stop reset', true);
    }
    await refreshCompanion();
  }, [refreshCompanion, transitionTo]);

  const resolveCompanionApproval = useCallback(
    async (approvalId: string, approved: boolean) => {
      const res = await fetch(
        `/api/companion/approvals/${encodeURIComponent(approvalId)}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ approved }),
        },
      );
      if (res.ok) {
        await refreshCompanion();
      }
    },
    [refreshCompanion],
  );

  const runDiagnostics = useCallback(async () => {
    setDiagnosticsRunning(true);
    try {
      const res = await fetch('/api/gateway/diagnostics', {
        method: 'POST',
      });
      if (res.ok) {
        const json = (await res.json()) as {
          diagnostics: ProviderDiagnosticResult[];
        };
        setDiagnostics(json.diagnostics);
      }
    } finally {
      setDiagnosticsRunning(false);
    }
  }, []);

  // Initial load of capabilities, settings, memory, tasks, agent runs, notes, docs, files, and metrics
  useEffect(() => {
    let active = true;
    async function bootstrap() {
      try {
        const [
          capRes,
          setRes,
          memRes,
          taskRes,
          metRes,
          runsRes,
          notesRes,
          docsRes,
          filesRes,
          regRes,
        ] = await Promise.all([
          fetch('/api/system/capabilities'),
          fetch('/api/settings'),
          fetch('/api/memory'),
          fetch('/api/tasks'),
          fetch('/api/gateway/metrics'),
          fetch('/api/agent/runs'),
          fetch('/api/notes'),
          fetch('/api/documents'),
          fetch('/api/files'),
          fetch('/api/capabilities/registry'),
        ]);
        if (!active) return;

        if (capRes.ok) {
          const capJson = (await capRes.json()) as SystemCapabilities;
          setCapabilities(capJson);
        }
        if (setRes.ok) {
          const setJson = (await setRes.json()) as { settings: AssistantSettings };
          setSettings({ ...DEFAULT_SETTINGS, ...setJson.settings });
          settingsRef.current = { ...DEFAULT_SETTINGS, ...setJson.settings };
        }
        if (memRes.ok) {
          const memJson = (await memRes.json()) as {
            items: MemoryEntry[];
            metrics?: MemoryRetrievalMetrics;
          };
          setMemories(memJson.items);
          if (memJson.metrics) setMemoryMetrics(memJson.metrics);
        }
        if (taskRes.ok) {
          const taskJson = (await taskRes.json()) as { items: TaskItem[] };
          setTasks(taskJson.items);
        }
        if (metRes.ok) {
          const metJson = (await metRes.json()) as { metrics: GatewayMetricsSummary };
          setGatewayMetrics(metJson.metrics);
        }
        if (runsRes.ok) {
          const runsJson = (await runsRes.json()) as { items: AgentExecutionRunSummary[] };
          setAgentRuns(runsJson.items);
        }
        if (notesRes.ok) {
          const notesJson = (await notesRes.json()) as { items: NoteItem[] };
          setNotes(notesJson.items);
        }
        if (docsRes.ok) {
          const docsJson = (await docsRes.json()) as { items: GeneratedDocumentItem[] };
          setDocuments(docsJson.items);
        }
        if (filesRes.ok) {
          const filesJson = (await filesRes.json()) as { items: UploadedFileItem[] };
          setUploadedFiles(filesJson.items);
        }
        if (regRes.ok) {
          const regJson = (await regRes.json()) as {
            capabilities: CapabilityRegistryEntry[];
            windowsCompanion: WindowsCompanionSpecSummary;
          };
          setCapabilityRegistry(regJson.capabilities);
          setWindowsCompanionSpec(regJson.windowsCompanion);
        }
        await refreshCompanion();
      } catch {
        // Non-fatal bootstrap error
      }
    }
    void bootstrap();
    return () => {
      active = false;
    };
  }, [refreshCompanion]);

  // Subscribe to live Windows Companion events via SSE and drive 3D orb state transitions
  useEffect(() => {
    const es = new EventSource('/api/companion/events');

    es.addEventListener('status', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data) as {
          status?: CompanionStatusSnapshot;
        };
        if (payload.status) {
          setCompanionStatus(payload.status);
        }
      } catch {
        // ignore malformed SSE packet
      }
    });

    es.addEventListener('companion_event', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data) as {
          type?: string;
          toolName?: string;
          summary?: string;
          reason?: string;
          error?: string;
          status?: CompanionStatusSnapshot;
        };
        if (payload.status) {
          setCompanionStatus(payload.status);
        }
        if (payload.type === 'tool_started') {
          transitionTo(
            AssistantState.EXECUTING,
            `Windows Companion: ${payload.toolName ?? 'executing'}`,
            true,
          );
        } else if (payload.type === 'tool_verified') {
          if (stateRef.current === AssistantState.EXECUTING) {
            transitionTo(
              AssistantState.STANDBY,
              payload.summary || `Verified ${payload.toolName ?? 'tool'}`,
              true,
            );
          }
          void refreshCompanion();
        } else if (payload.type === 'tool_error') {
          const msg = payload.error || `Windows Companion error (${payload.toolName ?? 'tool'})`;
          setLastError(msg);
          transitionTo(AssistantState.ERROR, msg, true);
          void refreshCompanion();
        } else if (payload.type === 'emergency_stop') {
          const reason = payload.reason || 'Windows Companion emergency stop triggered';
          setLastError(reason);
          transitionTo(AssistantState.ERROR, reason, true);
          void refreshCompanion();
        } else if (
          payload.type === 'emergency_stop_reset' ||
          payload.type === 'companion_connected' ||
          payload.type === 'companion_disconnected' ||
          payload.type === 'permission_updated' ||
          payload.type === 'approval_required' ||
          payload.type === 'approval_resolved'
        ) {
          void refreshCompanion();
        }
      } catch {
        // ignore malformed SSE event
      }
    });

    return () => {
      es.close();
    };
  }, [refreshCompanion, transitionTo]);

  const updateSettings = useCallback(async (patch: Partial<AssistantSettings>) => {
    setSettings((prev) => {
      const merged = { ...prev, ...patch };
      settingsRef.current = merged;
      return merged;
    });
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (res.ok) {
        const json = (await res.json()) as { settings: AssistantSettings };
        const merged = { ...DEFAULT_SETTINGS, ...json.settings };
        setSettings(merged);
        settingsRef.current = merged;
      }
    } catch {
      // Retain local optimistic update
    }
  }, []);

  const addMemory = useCallback(
    async (input: {
      title: string;
      content: string;
      category: MemoryEntry['category'];
      memoryType?: MemoryEntry['memoryType'];
      sensitivity?: MemoryEntry['sensitivity'];
      importance?: number;
      projectName?: string;
      expiresInDays?: number;
      tags?: string[];
    }) => {
      const res = await fetch('/api/memory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        throw new Error('Failed to save memory entry.');
      }
      await Promise.all([refreshMemories(), refreshMemoryMetrics()]);
    },
    [refreshMemories, refreshMemoryMetrics],
  );

  const editMemory = useCallback(
    async (
      id: string,
      patch: Partial<{
        title: string;
        content: string;
        category: MemoryEntry['category'];
        memoryType: MemoryEntry['memoryType'];
        sensitivity: MemoryEntry['sensitivity'];
        confidence: MemoryEntry['confidence'];
        importance: number;
        projectName: string;
      }>,
    ) => {
      const res = await fetch(`/api/memory/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        throw new Error('Failed to update memory entry.');
      }
      const json = (await res.json()) as { item: MemoryEntry };
      setMemories((prev) => prev.map((m) => (m.id === id ? json.item : m)));
    },
    [],
  );

  const searchMemories = useCallback(
    async (
      query: string,
      filters?: {
        category?: MemoryEntry['category'];
        memoryType?: MemoryEntry['memoryType'];
      },
    ) => {
      const res = await fetch('/api/memory/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query,
          limit: 30,
          category: filters?.category,
          memoryType: filters?.memoryType,
        }),
      });
      if (!res.ok) {
        throw new Error('Memory search failed.');
      }
      const json = (await res.json()) as {
        items: Array<{ memory: MemoryEntry }>;
        retrievalLatencyMs: number;
        usedSemanticEmbeddings: boolean;
        tokenEstimate: number;
        metrics?: MemoryRetrievalMetrics;
      };
      if (json.metrics) setMemoryMetrics(json.metrics);
      return {
        items: json.items.map((r) => r.memory),
        retrievalLatencyMs: json.retrievalLatencyMs,
        usedSemanticEmbeddings: json.usedSemanticEmbeddings,
        tokenEstimate: json.tokenEstimate,
      };
    },
    [],
  );

  const exportMemories = useCallback(async (excludePrivate: boolean) => {
    const res = await fetch(
      `/api/memory/export?excludePrivate=${excludePrivate ? 'true' : 'false'}`,
    );
    if (!res.ok) {
      throw new Error('Failed to export memory bundle.');
    }
    return (await res.json()) as Record<string, unknown>;
  }, []);

  const importMemoriesBundle = useCallback(
    async (bundle: unknown) => {
      const res = await fetch('/api/memory/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bundle),
      });
      const json = (await res.json()) as {
        imported?: number;
        skippedDuplicates?: number;
        updated?: number;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || 'Failed to import memory bundle.');
      }
      await Promise.all([refreshMemories(), refreshMemoryMetrics()]);
      return {
        imported: json.imported ?? 0,
        skippedDuplicates: json.skippedDuplicates ?? 0,
        updated: json.updated ?? 0,
      };
    },
    [refreshMemories, refreshMemoryMetrics],
  );

  const runMemoryMaintenance = useCallback(async () => {
    const res = await fetch('/api/memory/maintenance', { method: 'POST' });
    if (!res.ok) {
      throw new Error('Failed to run memory maintenance.');
    }
    const json = (await res.json()) as {
      expiredPruned: number;
      remainingCount: number;
      metrics?: MemoryRetrievalMetrics;
    };
    if (json.metrics) setMemoryMetrics(json.metrics);
    await refreshMemories();
    return {
      expiredPruned: json.expiredPruned,
      remainingCount: json.remainingCount,
    };
  }, [refreshMemories]);

  const removeMemory = useCallback(async (id: string) => {
    const res = await fetch(`/api/memory/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      setMemories((prev) => prev.filter((item) => item.id !== id));
    }
  }, []);

  const addTask = useCallback(
    async (input: {
      title: string;
      notes: string;
      priority: TaskItem['priority'];
    }) => {
      const res = await fetch('/api/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        throw new Error('Failed to create task.');
      }
      const json = (await res.json()) as { item: TaskItem };
      setTasks((prev) => [json.item, ...prev]);
    },
    [],
  );

  const setTaskStatus = useCallback(async (id: string, status: TaskStatus) => {
    const res = await fetch(`/api/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    if (res.ok) {
      const json = (await res.json()) as { item: TaskItem };
      setTasks((prev) => prev.map((t) => (t.id === id ? json.item : t)));
    }
  }, []);

  const removeTask = useCallback(async (id: string) => {
    const res = await fetch(`/api/tasks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      setTasks((prev) => prev.filter((item) => item.id !== id));
    }
  }, []);

  const upsertLocalRun = useCallback((run: AgentExecutionRunSummary) => {
    setAgentRuns((prev) => {
      const idx = prev.findIndex((r) => r.id === run.id);
      if (idx === -1) return [run, ...prev.slice(0, 39)];
      const next = [...prev];
      next[idx] = run;
      return next;
    });
  }, []);

  const approveAgentRun = useCallback(
    async (runId: string) => {
      transitionTo(AssistantState.EXECUTING, 'Executing user-approved action', true);
      try {
        const res = await fetch(`/api/agent/runs/${encodeURIComponent(runId)}/approve`, {
          method: 'POST',
        });
        if (!res.ok) throw new Error('Failed to approve run.');
        const json = (await res.json()) as { item: AgentExecutionRunSummary };
        upsertLocalRun(json.item);
        await Promise.all([
          refreshTasks(),
          refreshNotes(),
          refreshDocuments(),
          refreshMemories(),
          refreshMemoryMetrics(),
        ]);
        if (json.item.finalSummary) {
          setTranscript((prev) => [
            ...prev,
            makeEntry('assistant', json.item.finalSummary!, AssistantState.EXECUTING, {
              source: 'text',
              agentRun: json.item,
            }),
          ]);
        }
        transitionTo(
          json.item.state === 'FAILED' ? AssistantState.ERROR : AssistantState.STANDBY,
          json.item.state === 'FAILED'
            ? json.item.error || 'Approved action failed'
            : 'Approved action completed',
          true,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Approval execution failed.';
        setLastError(msg);
        transitionTo(AssistantState.ERROR, msg, true);
      }
    },
    [
      refreshDocuments,
      refreshMemories,
      refreshMemoryMetrics,
      refreshNotes,
      refreshTasks,
      transitionTo,
      upsertLocalRun,
    ],
  );

  const rejectAgentRun = useCallback(
    async (runId: string, reason?: string) => {
      const res = await fetch(`/api/agent/runs/${encodeURIComponent(runId)}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      });
      if (res.ok) {
        const json = (await res.json()) as { item: AgentExecutionRunSummary };
        upsertLocalRun(json.item);
        transitionTo(AssistantState.STANDBY, 'Action approval declined', true);
      }
    },
    [transitionTo, upsertLocalRun],
  );

  const cancelAgentRun = useCallback(
    async (runId: string) => {
      const res = await fetch(`/api/agent/runs/${encodeURIComponent(runId)}/cancel`, {
        method: 'POST',
      });
      if (res.ok) {
        const json = (await res.json()) as { item: AgentExecutionRunSummary };
        upsertLocalRun(json.item);
        transitionTo(AssistantState.STANDBY, 'Agent execution cancelled', true);
      }
    },
    [transitionTo, upsertLocalRun],
  );

  const rollbackAgentRun = useCallback(
    async (runId: string) => {
      const res = await fetch(`/api/agent/runs/${encodeURIComponent(runId)}/rollback`, {
        method: 'POST',
      });
      if (res.ok) {
        const json = (await res.json()) as { item: AgentExecutionRunSummary };
        upsertLocalRun(json.item);
        await Promise.all([
          refreshTasks(),
          refreshNotes(),
          refreshDocuments(),
          refreshMemories(),
        ]);
      }
    },
    [refreshDocuments, refreshMemories, refreshNotes, refreshTasks, upsertLocalRun],
  );

  const addNote = useCallback(
    async (input: { title: string; content: string; tags?: string[] }) => {
      const res = await fetch('/api/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw new Error('Failed to create note.');
      const json = (await res.json()) as { item: NoteItem };
      setNotes((prev) => [json.item, ...prev]);
    },
    [],
  );

  const removeNote = useCallback(async (id: string) => {
    const res = await fetch(`/api/notes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      setNotes((prev) => prev.filter((n) => n.id !== id));
    }
  }, []);

  const uploadWorkspaceFile = useCallback(
    async (file: File) => {
      transitionTo(AssistantState.EXECUTING, `Uploading ${file.name}`, true);
      setTranscriptOpen(true);
      try {
        const textContent = await file.text();
        const res = await fetch('/api/files/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: file.name,
            mimeType: file.type || 'text/plain',
            textContent,
          }),
        });
        const json = (await res.json()) as { item?: UploadedFileItem; error?: string };
        if (!res.ok || !json.item) {
          throw new Error(json.error || 'File upload failed.');
        }
        await refreshUploadedFiles();
        const notice =
          json.item.promptInjectionSignals.length > 0
            ? `Uploaded "${json.item.filename}" (${json.item.sizeBytes} bytes). Prompt-injection patterns detected and isolated as passive data.`
            : `Uploaded "${json.item.filename}" (${json.item.sizeBytes} bytes) to workspace. Ask PROJECT X to analyze or summarize it.`;
        setTranscript((prev) => [
          ...prev,
          makeEntry('system', notice, AssistantState.EXECUTING, { source: 'text' }),
        ]);
        transitionTo(AssistantState.STANDBY, `File ${json.item.filename} ready`, true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to upload file.';
        setLastError(msg);
        setTranscript((prev) => [
          ...prev,
          makeEntry('system', msg, AssistantState.ERROR, { source: 'text' }),
        ]);
        transitionTo(AssistantState.ERROR, msg, true);
      }
    },
    [refreshUploadedFiles, transitionTo],
  );

  const removeUploadedFile = useCallback(async (id: string) => {
    const res = await fetch(`/api/files/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      setUploadedFiles((prev) => prev.filter((f) => f.id !== id));
    }
  }, []);

  const resetContextSession = useCallback(async () => {
    const previousId = sessionIdRef.current;
    sessionIdRef.current = crypto.randomUUID();
    setTranscript([]);
    setInterimTranscript('');
    setLastContextBudget(null);
    setWorkingMemory(null);
    try {
      await fetch('/api/context/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: previousId }),
      });
    } catch {
      // Ignore network error on reset
    }
  }, []);

  const clearTranscript = useCallback(() => {
    void resetContextSession();
  }, [resetContextSession]);

  const dismissError = useCallback(() => {
    setLastError(null);
    if (stateRef.current === AssistantState.ERROR) {
      transitionTo(AssistantState.STANDBY, 'Cleared diagnostic notice', true);
    }
  }, [transitionTo]);

  const stopMicrophone = useCallback(() => {
    audioInputLevelRef.current = 0;
    audioOutputLevelRef.current = 0;
    setInterimTranscript('');

    if (micProcessorRef.current) {
      try {
        micProcessorRef.current.disconnect();
      } catch {
        // Ignore
      }
      micProcessorRef.current.onaudioprocess = null;
      micProcessorRef.current = null;
    }

    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        track.stop();
      }
      micStreamRef.current = null;
    }

    if (micCtxRef.current && micCtxRef.current.state !== 'closed') {
      void micCtxRef.current.close().catch(() => undefined);
      micCtxRef.current = null;
    }

    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // Ignore
      }
      wsRef.current = null;
    }

    if (playerRef.current) {
      void playerRef.current.dispose();
      playerRef.current = null;
    }

    setMicActive(false);
    if (
      stateRef.current === AssistantState.LISTENING ||
      stateRef.current === AssistantState.SPEAKING
    ) {
      transitionTo(AssistantState.STANDBY, 'Microphone session closed', true);
    }
  }, [transitionTo]);

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
      stopMicrophone();
      cancelBrowserSynthesis();
    };
  }, [stopMicrophone]);

  const cancelActiveRequest = useCallback(() => {
    if (activeAbortRef.current) {
      activeAbortRef.current.abort();
      activeAbortRef.current = null;
    }
    cancelBrowserSynthesis();
    audioOutputLevelRef.current = 0;
    setIsStreaming(false);
    setStreamingEntryId(null);
    transitionTo(AssistantState.STANDBY, 'Request cancelled by user', true);
  }, [transitionTo]);

  const sendTextPrompt = useCallback(
    async (rawText: string) => {
      const prompt = rawText.trim();
      if (!prompt) return;

      cancelBrowserSynthesis();

      // Forward text to open live voice session if active
      if (
        micActive &&
        wsRef.current &&
        wsRef.current.readyState === WebSocket.OPEN &&
        settingsRef.current.voiceMode === 'live-voice'
      ) {
        setTranscript((prev) => [
          ...prev,
          makeEntry('user', prompt, stateRef.current, { source: 'text' }),
        ]);
        setTranscriptOpen(true);
        transitionTo(
          AssistantState.THINKING,
          'Forwarding prompt to live voice session',
          true,
        );
        wsRef.current.send(JSON.stringify({ text: prompt }));
        return;
      }

      // Cancel any previous in-flight text stream
      if (activeAbortRef.current) {
        activeAbortRef.current.abort();
      }
      const abortController = new AbortController();
      activeAbortRef.current = abortController;

      const activeProvider = settingsRef.current.aiProvider;
      const activeModel =
        activeProvider === 'gemini'
          ? settingsRef.current.geminiModel
          : settingsRef.current.groqModel;

      const userEntry = makeEntry('user', prompt, stateRef.current, {
        source: 'text',
      });
      const assistantEntryId = crypto.randomUUID();
      const assistantEntry: TranscriptEntry = {
        id: assistantEntryId,
        role: 'assistant',
        content: '',
        timestamp: new Date().toISOString(),
        stateAtCreation: AssistantState.THINKING,
        source: 'text',
        provider: activeProvider,
        model: activeModel,
      };

      const historyPayload = transcript
        .filter(
          (entry) =>
            (entry.role === 'user' || entry.role === 'assistant') &&
            entry.content.trim().length > 0,
        )
        .slice(-16)
        .map((entry) => ({
          role: entry.role as 'user' | 'assistant',
          content: entry.content,
        }));

      setTranscript((prev) => [...prev, userEntry, assistantEntry]);
      setTranscriptOpen(true);
      setIsStreaming(true);
      setStreamingEntryId(assistantEntryId);
      transitionTo(
        AssistantState.THINKING,
        `Routing to ${activeProvider} (${activeModel})`,
        true,
      );

      let accumulatedText = '';
      let streamDoneData: {
        provider?: 'gemini' | 'groq';
        model?: string;
        fallbackUsed?: boolean;
        fallbackFrom?: 'gemini' | 'groq';
        latencyMs?: number;
        ttftMs?: number;
        usage?: TokenUsageMetrics;
        toolsUsed?: string[];
        agentRun?: AgentExecutionRunSummary;
      } | null = null;
      let latestRunRef: AgentExecutionRunSummary | undefined;
      let streamErrorMsg: string | null = null;

      try {
        const response = await fetch('/api/assistant/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: sessionIdRef.current,
            prompt,
            history: historyPayload,
            provider: activeProvider,
            model: activeModel,
            includeMemoryContext: settingsRef.current.includeMemoryContext,
            enableFallback: settingsRef.current.enableFallback,
            enableTools: settingsRef.current.enableTools,
          }),
          signal: abortController.signal,
        });

        if (!response.ok || !response.body) {
          const errJson = (await response.json().catch(() => ({}))) as {
            error?: string;
          };
          throw new Error(
            errJson.error || `Gateway request failed (${response.status})`,
          );
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const handleSseBlock = (block: string) => {
          const lines = block.split('\n');
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length === 0) return;

          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
          } catch {
            return;
          }

          if (eventName === 'context') {
            if (payload.budget) {
              setLastContextBudget(payload.budget as ContextBudgetSummary);
            }
          } else if (eventName === 'lifecycle') {
            const stage = payload.stage as string;
            const detail =
              typeof payload.detail === 'string'
                ? payload.detail
                : 'Processing request';
            if (stage === 'executing_tools') {
              transitionTo(AssistantState.EXECUTING, detail, true);
            } else if (stage === 'streaming') {
              transitionTo(AssistantState.SPEAKING, detail, true);
            } else {
              transitionTo(AssistantState.THINKING, detail, true);
            }
          } else if (eventName === 'tool_result') {
            if (payload.mutatedStore === 'memory') {
              void refreshMemories();
            } else if (payload.mutatedStore === 'tasks') {
              void refreshTasks();
            } else if (payload.mutatedStore === 'notes') {
              void refreshNotes();
            } else if (payload.mutatedStore === 'documents') {
              void refreshDocuments();
            } else if (payload.mutatedStore === 'files') {
              void refreshUploadedFiles();
            }
          } else if (eventName === 'agent_run' || eventName === 'approval_required') {
            const runObj = payload.run as AgentExecutionRunSummary | undefined;
            if (runObj) {
              latestRunRef = runObj;
              upsertLocalRun(runObj);
              if (eventName === 'approval_required') {
                transitionTo(
                  AssistantState.STANDBY,
                  `Approval required for ${runObj.pendingApproval?.toolName || 'action'}`,
                  true,
                );
              }
            }
          } else if (eventName === 'delta') {
            const chunk = typeof payload.text === 'string' ? payload.text : '';
            if (chunk) {
              accumulatedText += chunk;
              audioOutputLevelRef.current = Math.min(
                0.75,
                0.28 + Math.min(0.45, chunk.length * 0.025),
              );
              setTranscript((prev) =>
                prev.map((item) =>
                  item.id === assistantEntryId
                    ? { ...item, content: accumulatedText }
                    : item,
                ),
              );
            }
          } else if (eventName === 'done') {
            streamDoneData = payload as typeof streamDoneData;
            if (streamDoneData?.agentRun) {
              latestRunRef = streamDoneData.agentRun;
              upsertLocalRun(streamDoneData.agentRun);
            }
          } else if (eventName === 'error') {
            streamErrorMsg =
              typeof payload.message === 'string'
                ? payload.message
                : 'AI provider stream failed.';
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let sepIdx = buffer.indexOf('\n\n');
          while (sepIdx !== -1) {
            const block = buffer.slice(0, sepIdx).trim();
            buffer = buffer.slice(sepIdx + 2);
            if (block) handleSseBlock(block);
            sepIdx = buffer.indexOf('\n\n');
          }
        }
        if (buffer.trim()) {
          handleSseBlock(buffer.trim());
        }

        audioOutputLevelRef.current = 0;

        if (streamErrorMsg) {
          throw new Error(streamErrorMsg);
        }

        const finalText = accumulatedText.trim();
        if (!finalText) {
          throw new Error('No response content was returned by the provider.');
        }

        setTranscript((prev) =>
          prev.map((item) =>
            item.id === assistantEntryId
              ? {
                  ...item,
                  content: finalText,
                  provider: streamDoneData?.provider ?? item.provider,
                  model: streamDoneData?.model ?? item.model,
                  latencyMs: streamDoneData?.latencyMs,
                  ttftMs: streamDoneData?.ttftMs,
                  usage: streamDoneData?.usage,
                  fallbackUsed: streamDoneData?.fallbackUsed,
                  fallbackFrom: streamDoneData?.fallbackFrom,
                  toolsUsed: streamDoneData?.toolsUsed,
                  agentRun: streamDoneData?.agentRun ?? latestRunRef,
                }
              : item,
          ),
        );

        void refreshMetrics();
        void refreshWorkingMemory();
        void refreshMemories();
        void refreshMemoryMetrics();
        void refreshTasks();
        void refreshNotes();
        void refreshDocuments();
        void refreshAgentRuns();

        if (settingsRef.current.localSpeechSynthesis) {
          const started = speakWithBrowserSynthesis(finalText, {
            onStart: () => {
              audioOutputLevelRef.current = 0.55;
              transitionTo(
                AssistantState.SPEAKING,
                'Synthesizing local speech',
                true,
              );
            },
            onEnd: () => {
              audioOutputLevelRef.current = 0;
              transitionTo(AssistantState.STANDBY, 'Response complete', true);
            },
            onError: () => {
              audioOutputLevelRef.current = 0;
              transitionTo(AssistantState.STANDBY, 'Speech synthesis ended', true);
            },
          });
          if (!started) {
            transitionTo(AssistantState.STANDBY, 'Response delivered', true);
          }
        } else {
          window.setTimeout(() => {
            if (stateRef.current === AssistantState.SPEAKING && !micActive) {
              transitionTo(AssistantState.STANDBY, 'Awaiting next directive', true);
            }
          }, 700);
        }
      } catch (err) {
        audioOutputLevelRef.current = 0;
        const isAbort =
          err instanceof DOMException && err.name === 'AbortError';

        if (isAbort || abortController.signal.aborted) {
          setTranscript((prev) =>
            prev.map((item) =>
              item.id === assistantEntryId
                ? {
                    ...item,
                    content:
                      accumulatedText.trim() || '(Request cancelled before response)',
                    cancelled: true,
                  }
                : item,
            ),
          );
          void refreshMetrics();
          void refreshWorkingMemory();
          transitionTo(AssistantState.STANDBY, 'Request cancelled', true);
        } else {
          const message =
            err instanceof Error ? err.message : 'AI gateway request failed.';
          setLastError(message);
          setTranscript((prev) => {
            const withoutEmptyAssistant = prev.filter(
              (item) => !(item.id === assistantEntryId && !item.content.trim()),
            );
            return [
              ...withoutEmptyAssistant,
              makeEntry('system', message, AssistantState.ERROR, {
                source: 'text',
              }),
            ];
          });
          void refreshMetrics();
          void refreshWorkingMemory();
          transitionTo(AssistantState.ERROR, message, true);
        }
      } finally {
        if (activeAbortRef.current === abortController) {
          activeAbortRef.current = null;
        }
        setIsStreaming(false);
        setStreamingEntryId(null);
      }
    },
    [
      micActive,
      refreshAgentRuns,
      refreshDocuments,
      refreshMemories,
      refreshMemoryMetrics,
      refreshMetrics,
      refreshNotes,
      refreshTasks,
      refreshUploadedFiles,
      refreshWorkingMemory,
      transcript,
      transitionTo,
      upsertLocalRun,
    ],
  );

  const transcribeUploadedAudio = useCallback(
    async (file: File) => {
      transitionTo(AssistantState.EXECUTING, `Transcribing ${file.name}`, true);
      setTranscriptOpen(true);

      try {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = '';
        const chunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += chunkSize) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        const base64Data = btoa(binary);
        const mimeType = file.type || 'audio/wav';

        const res = await fetch('/api/audio/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ base64Data, mimeType }),
        });

        const data = (await res.json()) as {
          text?: string;
          latencyMs?: number;
          error?: string;
        };

        if (!res.ok) {
          const msg = data.error || 'Audio transcription failed.';
          setLastError(msg);
          setTranscript((prev) => [
            ...prev,
            makeEntry('system', msg, AssistantState.ERROR, {
              source: 'audio-file',
            }),
          ]);
          transitionTo(AssistantState.ERROR, msg, true);
          return;
        }

        const transcribed = data.text || '(No speech detected in audio file)';
        setTranscript((prev) => [
          ...prev,
          makeEntry(
            'user',
            `[Audio: ${file.name}] ${transcribed}`,
            AssistantState.EXECUTING,
            {
              source: 'audio-file',
              latencyMs: data.latencyMs,
            },
          ),
        ]);
        transitionTo(AssistantState.STANDBY, 'Audio transcription complete', true);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Failed to process audio file.';
        setLastError(msg);
        setTranscript((prev) => [
          ...prev,
          makeEntry('system', msg, AssistantState.ERROR, {
            source: 'audio-file',
          }),
        ]);
        transitionTo(AssistantState.ERROR, msg, true);
      }
    },
    [transitionTo],
  );

  const toggleMicrophone = useCallback(async () => {
    if (micActive) {
      stopMicrophone();
      return;
    }

    cancelBrowserSynthesis();
    const mode = settingsRef.current.voiceMode;
    const wsPath =
      mode === 'live-voice'
        ? `/ws/live?sessionId=${encodeURIComponent(sessionIdRef.current)}`
        : '/ws/transcribe';
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProtocol}//${window.location.host}${wsPath}`;

    transitionTo(
      AssistantState.LISTENING,
      mode === 'live-voice'
        ? 'Opening real-time voice channel'
        : 'Opening live transcription stream',
      true,
    );
    setTranscriptOpen(true);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;

      const inputCtx = new AudioContext({ sampleRate: 16000 });
      micCtxRef.current = inputCtx;

      const player = new GaplessPcmPlayer(
        (level) => {
          audioOutputLevelRef.current = level;
        },
        () => {
          if (micStreamRef.current && stateRef.current === AssistantState.SPEAKING) {
            transitionTo(AssistantState.LISTENING, 'Listening for follow-up', true);
          }
        },
      );
      playerRef.current = player;

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;
      liveOutputBufferRef.current = '';
      liveInputBufferRef.current = '';

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as {
            type?: string;
            data?: string;
            text?: string;
            message?: string;
          };

          if (msg.type === 'ready') {
            setMicActive(true);
            transitionTo(
              AssistantState.LISTENING,
              mode === 'live-voice'
                ? 'Live voice active (gemini-4-live)'
                : 'Live transcription active (gemini-3.5-transcribe-live)',
              true,
            );
          } else if (msg.type === 'audio' && msg.data) {
            if (stateRef.current !== AssistantState.SPEAKING) {
              transitionTo(
                AssistantState.SPEAKING,
                'Receiving live vocal response',
                true,
              );
            }
            void player.enqueueBase64Pcm(msg.data);
          } else if (msg.type === 'inputTranscript' && msg.text) {
            liveInputBufferRef.current += msg.text;
            setInterimTranscript(liveInputBufferRef.current.trim());
          } else if (msg.type === 'outputTranscript' && msg.text) {
            liveOutputBufferRef.current += msg.text;
          } else if (msg.type === 'interimTranscript' && msg.text) {
            setInterimTranscript(msg.text.trim());
          } else if (msg.type === 'transcript' && msg.text) {
            const finalText = msg.text.trim();
            setInterimTranscript('');
            if (finalText) {
              setTranscript((prev) => [
                ...prev,
                makeEntry('user', finalText, AssistantState.LISTENING, {
                  source: 'live-transcribe',
                }),
              ]);
            }
          } else if (msg.type === 'turnComplete') {
            const userSaid = liveInputBufferRef.current.trim();
            const assistantSaid = liveOutputBufferRef.current.trim();
            liveInputBufferRef.current = '';
            liveOutputBufferRef.current = '';
            setInterimTranscript('');

            const additions: TranscriptEntry[] = [];
            if (userSaid) {
              additions.push(
                makeEntry('user', userSaid, AssistantState.LISTENING, {
                  source: 'live-voice',
                }),
              );
            }
            if (assistantSaid) {
              additions.push(
                makeEntry('assistant', assistantSaid, AssistantState.SPEAKING, {
                  source: 'live-voice',
                }),
              );
            }
            if (additions.length > 0) {
              setTranscript((prev) => [...prev, ...additions]);
            }
            void refreshMemories();
            void refreshMemoryMetrics();
          } else if (msg.type === 'toolCall') {
            const toolName = (msg as { name?: string }).name || 'tool';
            transitionTo(AssistantState.EXECUTING, `Voice executing ${toolName}`, true);
          } else if (msg.type === 'toolResult') {
            const mStore = (msg as { mutatedStore?: string }).mutatedStore;
            if (mStore === 'memory') void refreshMemories();
            if (mStore === 'tasks') void refreshTasks();
            if (mStore === 'notes') void refreshNotes();
            if (mStore === 'documents') void refreshDocuments();
            if (mStore === 'files') void refreshUploadedFiles();
          } else if (msg.type === 'approvalRequired') {
            const runObj = (msg as { run?: AgentExecutionRunSummary }).run;
            if (runObj) upsertLocalRun(runObj);
          } else if (msg.type === 'interrupted') {
            player.stopAll();
            transitionTo(AssistantState.LISTENING, 'Voice output interrupted', true);
          } else if (msg.type === 'error') {
            const errMsg = msg.message || 'Live WebSocket connection error.';
            setLastError(errMsg);
            setTranscript((prev) => [
              ...prev,
              makeEntry('system', errMsg, AssistantState.ERROR, { source: mode }),
            ]);
            stopMicrophone();
            transitionTo(AssistantState.ERROR, errMsg, true);
          }
        } catch {
          // Ignore malformed packet
        }
      };

      ws.onerror = () => {
        const msg = 'WebSocket connection error while streaming audio.';
        setLastError(msg);
        stopMicrophone();
        transitionTo(AssistantState.ERROR, msg, true);
      };

      ws.onclose = () => {
        if (micStreamRef.current) {
          stopMicrophone();
        }
      };

      const source = inputCtx.createMediaStreamSource(stream);
      const processor = inputCtx.createScriptProcessor(4096, 1, 1);
      micProcessorRef.current = processor;

      source.connect(processor);
      processor.connect(inputCtx.destination);

      processor.onaudioprocess = (e) => {
        const inputData = e.inputBuffer.getChannelData(0);
        const { base64, rms } = float32ToPcm16Base64(inputData);
        audioInputLevelRef.current = Math.min(1, rms * 5.0);

        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ audio: base64 }));
        }
      };
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Microphone permission denied or unavailable.';
      setLastError(msg);
      setTranscript((prev) => [
        ...prev,
        makeEntry('system', msg, AssistantState.ERROR, { source: mode }),
      ]);
      stopMicrophone();
      transitionTo(AssistantState.ERROR, msg, true);
    }
  }, [micActive, stopMicrophone, transitionTo]);

  return (
    <AssistantContext.Provider
      value={{
        state,
        stateReason,
        stateHistory,
        activeSection,
        setActiveSection,
        transcriptOpen,
        setTranscriptOpen,
        transcript,
        interimTranscript,
        isStreaming,
        streamingEntryId,
        clearTranscript,
        settings,
        updateSettings,
        capabilities,
        diagnostics,
        diagnosticsRunning,
        runDiagnostics,
        gatewayMetrics,
        refreshMetrics,
        memories,
        memoryMetrics,
        refreshMemoryMetrics,
        addMemory,
        editMemory,
        searchMemories,
        exportMemories,
        importMemoriesBundle,
        runMemoryMaintenance,
        removeMemory,
        tasks,
        addTask,
        setTaskStatus,
        removeTask,
        agentRuns,
        refreshAgentRuns,
        approveAgentRun,
        rejectAgentRun,
        cancelAgentRun,
        rollbackAgentRun,
        notes,
        addNote,
        removeNote,
        documents,
        uploadedFiles,
        uploadWorkspaceFile,
        removeUploadedFile,
        capabilityRegistry,
        windowsCompanionSpec,
        companionStatus,
        companionAudit,
        companionApprovals,
        refreshCompanion,
        reconnectCompanion,
        toggleCompanionPermission,
        triggerEmergencyStop,
        resetEmergencyStop,
        resolveCompanionApproval,
        workingMemory,
        lastContextBudget,
        resetContextSession,
        transitionTo,
        sendTextPrompt,
        cancelActiveRequest,
        transcribeUploadedAudio,
        micActive,
        toggleMicrophone,
        stopMicrophone,
        audioInputLevelRef,
        audioOutputLevelRef,
        lastError,
        dismissError,
      }}
    >
      {children}
    </AssistantContext.Provider>
  );
}

export function useAssistant(): AssistantContextValue {
  const ctx = useContext(AssistantContext);
  if (!ctx) {
    throw new Error('useAssistant must be used inside AssistantProvider');
  }
  return ctx;
}
