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
  CapabilityGapSummary,
  CapabilityRegistryEntry,
  CompanionAuditEntry,
  CompanionEnvironmentSnapshot,
  CompanionPendingApproval,
  CompanionPrivacyPolicy,
  CompanionStatusSnapshot,
  CompanionUndoEntry,
  ContextBudgetSummary,
  DynamicSkillRecordSummary,
  GatewayMetricsSummary,
  GeneratedDocumentItem,
  LifecycleEventItem,
  LifecycleSnapshot,
  MemoryEntry,
  MemoryRetrievalMetrics,
  NavSection,
  NoteItem,
  ProviderDiagnosticResult,
  RecoveryHealthOverview,
  RecoveryProgressEventItem,
  SkillLifecycleEventItem,
  SkillSandboxAvailability,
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
  float32ToPcm16Base64,
  GaplessPcmPlayer,
  createAudioTrace,
  playActivationChime,
  playStandbyChime,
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
  resumeAgentRun: (runId: string) => Promise<void>;
  notes: NoteItem[];
  addNote: (input: { title: string; content: string; tags?: string[] }) => Promise<void>;
  removeNote: (id: string) => Promise<void>;
  documents: GeneratedDocumentItem[];
  uploadedFiles: UploadedFileItem[];
  uploadWorkspaceFile: (file: File) => Promise<void>;
  removeUploadedFile: (id: string) => Promise<void>;
  capabilityRegistry: CapabilityRegistryEntry[];
  windowsCompanionSpec: WindowsCompanionSpecSummary | null;
  dynamicSkills: DynamicSkillRecordSummary[];
  capabilityGaps: CapabilityGapSummary[];
  skillSandboxStatus: SkillSandboxAvailability | null;
  skillEvents: SkillLifecycleEventItem[];
  recoveryHealth: RecoveryHealthOverview | null;
  recoveryEvents: RecoveryProgressEventItem[];
  refreshRecoveryHealth: () => Promise<void>;
  resetServiceCircuit: (serviceId: string) => Promise<void>;
  verifySandboxAction: () => Promise<void>;
  refreshDynamicSkills: () => Promise<void>;
  composeSkillOrWorkflow: (input: {
    objective: string;
    name?: string;
    preferWorkflow?: boolean;
  }) => Promise<DynamicSkillRecordSummary>;
  approveDynamicSkillAction: (id: string, resumeRunId?: string) => Promise<void>;
  rejectDynamicSkillAction: (id: string, reason?: string) => Promise<void>;
  toggleDynamicSkillAction: (id: string, enabled: boolean) => Promise<void>;
  revokeDynamicSkillAction: (id: string, reason?: string) => Promise<void>;
  rollbackDynamicSkillAction: (id: string, version: string) => Promise<void>;
  revalidateDynamicSkillAction: (id: string) => Promise<void>;
  repairDynamicSkillAction: (id: string, failureReason?: string) => Promise<void>;
  companionStatus: CompanionStatusSnapshot | null;
  companionAudit: CompanionAuditEntry[];
  companionApprovals: CompanionPendingApproval[];
  companionPolicy: CompanionPrivacyPolicy | null;
  companionEnvironment: CompanionEnvironmentSnapshot | null;
  companionUndoHistory: CompanionUndoEntry[];
  refreshCompanion: () => Promise<void>;
  refreshCompanionEnvironment: () => Promise<void>;
  updateCompanionPolicy: (
    patch: Partial<Omit<CompanionPrivacyPolicy, 'updatedAt'>>,
  ) => Promise<void>;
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
  lifecycleSnapshot: LifecycleSnapshot | null;
  lifecycleEvents: LifecycleEventItem[];
  sendLifecycleCommand: (
    action: string,
    payload?: Record<string, unknown>,
  ) => Promise<string | undefined>;
  transitionTo: (next: AssistantState, reason: string, force?: boolean) => void;
  sendTextPrompt: (text: string) => Promise<void>;
  cancelActiveRequest: () => void;
  transcribeUploadedAudio: (file: File) => Promise<void>;
  micActive: boolean;
  micOpening: boolean;
  toggleMicrophone: () => Promise<void>;
  stopMicrophone: () => void;
  audioInputLevelRef: React.MutableRefObject<number>;
  audioOutputLevelRef: React.MutableRefObject<number>;
  lastError: string | null;
  dismissError: () => void;
}

const SLEEP_COMMAND_REGEXES: RegExp[] = [
  /^(?:hey\s+|ok(?:ay)?\s+|please\s+)?(?:ophion|jarvis|project\s*x)[,\s]+(?:go to sleep|sleep now|go standby|enter standby|stand\s*by|stop listening|you can sleep(?: now)?|good\s*night|mute yourself|so\s*jao|so\s*ja|sui\s*jao?|sui\s*ja)[.!?]*$/i,
  /^(?:go to sleep|sleep now|enter standby|go into standby|standby mode|stop listening now|so\s*jao\s*(?:ophion|jarvis)?|sui\s*ja\s*(?:ophion|jarvis)?)[,.\s!]*(?:ophion|jarvis|project\s*x)?[.!?]*$/i,
  /^(?:ophion|jarvis|project\s*x)[,\s]+(?:please\s+)?(?:sleep|standby)[.!?]*$/i,
];

function isNaturalSleepCommand(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 96 || trimmed.includes('?')) return false;
  return SLEEP_COMMAND_REGEXES.some((re) => re.test(trimmed));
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
  wakeWordEnabled: true,
  wakePhrase: 'hey jarvis',
  wakeWordSensitivity: 0.5,
  inactivityTimeoutSeconds: 45,
  continuousFollowUp: true,
  activationChimeEnabled: true,
  autoStartOnWindowsLogin: false,
  minimizedTrayStartup: true,
  lifecycleNotifications: true,
  micMuted: false,
  micDevicePreferred: 'default',
  postSpeechCooldownMs: 1200,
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

function researchSourceEntry(raw: unknown): TranscriptEntry | undefined {
  if (!Array.isArray(raw)) return undefined;
  const sources = raw.slice(0, 8).flatMap((item) => {
    if (!item || typeof item.url !== 'string' || typeof item.title !== 'string') return [];
    try {
      const url = new URL(item.url);
      return url.protocol === 'https:' && !url.username && !url.password ? [{ title: item.title, url: url.href }] : [];
    } catch { return []; }
  });
  return sources.length ? makeEntry('system', 'Research sources', AssistantState.EXECUTING, { sources }) : undefined;
}

export function AssistantProvider({ children, nativeOrb = false }: { children: React.ReactNode; nativeOrb?: boolean }) {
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
  const [dynamicSkills, setDynamicSkills] = useState<DynamicSkillRecordSummary[]>([]);
  const [capabilityGaps, setCapabilityGaps] = useState<CapabilityGapSummary[]>([]);
  const [skillSandboxStatus, setSkillSandboxStatus] =
    useState<SkillSandboxAvailability | null>(null);
  const [skillEvents, setSkillEvents] = useState<SkillLifecycleEventItem[]>([]);
  const [recoveryHealth, setRecoveryHealth] =
    useState<RecoveryHealthOverview | null>(null);
  const [recoveryEvents, setRecoveryEvents] = useState<RecoveryProgressEventItem[]>([]);
  const [companionStatus, setCompanionStatus] =
    useState<CompanionStatusSnapshot | null>(null);
  const [companionAudit, setCompanionAudit] = useState<CompanionAuditEntry[]>([]);
  const [companionApprovals, setCompanionApprovals] = useState<CompanionPendingApproval[]>([]);
  const [companionPolicy, setCompanionPolicy] = useState<CompanionPrivacyPolicy | null>(null);
  const [companionEnvironment, setCompanionEnvironment] =
    useState<CompanionEnvironmentSnapshot | null>(null);
  const [companionUndoHistory, setCompanionUndoHistory] = useState<CompanionUndoEntry[]>([]);
  const [workingMemory, setWorkingMemory] = useState<WorkingMemorySnapshot | null>(null);
  const [lastContextBudget, setLastContextBudget] =
    useState<ContextBudgetSummary | null>(null);
  const [lifecycleSnapshot, setLifecycleSnapshot] =
    useState<LifecycleSnapshot | null>(null);
  const [lifecycleEvents, setLifecycleEvents] = useState<LifecycleEventItem[]>([]);
  const [micActive, setMicActive] = useState<boolean>(false);
  const [micOpening, setMicOpening] = useState(false);
  const micOpeningRef = useRef(false);
  const micAttemptRef = useRef(0);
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
  const micProcessorRef = useRef<AudioWorkletNode | null>(null);
  const audioTraceRef = useRef<ReturnType<typeof createAudioTrace> | null>(null);
  const playerRef = useRef<GaplessPcmPlayer | null>(null);
  const liveOutputBufferRef = useRef<string>('');
  const liveInputBufferRef = useRef<string>('');
  const micLeaseIdRef = useRef<string | null>(null);
  const inactivityTimerRef = useRef<number | null>(null);
  const stopMicrophoneRef = useRef<((reason?: 'manual' | 'inactivity_timeout' | 'sleep_command' | 'mic_lost') => void) | null>(null);
  const disabledRef = useRef(false);
  const startMicrophoneRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  // Support tray deep-linking such as /#settings
  useEffect(() => {
    const syncHash = () => {
      const hash = window.location.hash.replace('#', '').toLowerCase();
      if (
        hash === 'core' ||
        hash === 'commands' ||
        hash === 'memory' ||
        hash === 'tasks' ||
        hash === 'skills' ||
        hash === 'settings'
      ) {
        setActiveSection(hash);
      }
    };
    syncHash();
    window.addEventListener('hashchange', syncHash);
    return () => window.removeEventListener('hashchange', syncHash);
  }, []);

  const postLifecycleCommand = useCallback(
    async (action: string, payload: Record<string, unknown> = {}) => {
      try {
        const res = await fetch('/api/lifecycle/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          keepalive: action === 'standby',
          body: JSON.stringify({ action, ...payload }),
        });
        if (res.ok) {
          const json = (await res.json()) as {
            lifecycle?: LifecycleSnapshot;
            claim?: { leaseId?: string | null };
            audioDiagnostics?: boolean;
          };
          if (json.lifecycle) {
            setLifecycleSnapshot(json.lifecycle);
          }
          if (action === 'claim_browser_mic' && json.claim?.leaseId) {
            if (json.audioDiagnostics) audioTraceRef.current?.enable();
            return json.claim.leaseId;
          }
        }
      } catch {
        // Non-fatal lifecycle coordination fallback
      }
    },
    [],
  );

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
      const [statusRes, auditRes, approvalsRes, regRes, capRes, polRes, envRes, undoRes] =
        await Promise.all([
          fetch('/api/companion/status'),
          fetch('/api/companion/audit?limit=80'),
          fetch('/api/companion/approvals'),
          fetch('/api/capabilities/registry'),
          fetch('/api/system/capabilities'),
          fetch('/api/companion/policy'),
          fetch('/api/companion/environment'),
          fetch('/api/companion/undo?limit=30'),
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
      if (polRes.ok) {
        const polJson = (await polRes.json()) as {
          connected?: boolean;
          policy: CompanionPrivacyPolicy | null;
        };
        setCompanionPolicy(polJson.policy ?? null);
      }
      if (envRes.ok) {
        const envJson = (await envRes.json()) as {
          connected?: boolean;
          environment: CompanionEnvironmentSnapshot | null;
        };
        setCompanionEnvironment(envJson.environment ?? null);
      }
      if (undoRes.ok) {
        const undoJson = (await undoRes.json()) as { entries: CompanionUndoEntry[] };
        setCompanionUndoHistory(undoJson.entries ?? []);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const refreshDynamicSkills = useCallback(async () => {
    try {
      const [dynRes, regRes, capRes] = await Promise.all([
        fetch('/api/skills/dynamic'),
        fetch('/api/capabilities/registry'),
        fetch('/api/system/capabilities'),
      ]);
      if (dynRes.ok) {
        const json = (await dynRes.json()) as {
          skills: DynamicSkillRecordSummary[];
          gaps: CapabilityGapSummary[];
          sandbox: SkillSandboxAvailability;
        };
        setDynamicSkills(json.skills ?? []);
        setCapabilityGaps(json.gaps ?? []);
        setSkillSandboxStatus(json.sandbox ?? null);
      }
      if (regRes.ok) {
        const regJson = (await regRes.json()) as {
          capabilities: CapabilityRegistryEntry[];
          windowsCompanion: WindowsCompanionSpecSummary;
        };
        setCapabilityRegistry(regJson.capabilities ?? []);
        setWindowsCompanionSpec(regJson.windowsCompanion ?? null);
      }
      if (capRes.ok) {
        const capJson = (await capRes.json()) as SystemCapabilities;
        setCapabilities(capJson);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const refreshRecoveryHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/recovery/health');
      if (res.ok) {
        const json = (await res.json()) as RecoveryHealthOverview;
        setRecoveryHealth(json);
        if (json.recentEvents) {
          setRecoveryEvents(json.recentEvents);
        }
        if (json.sandbox) {
          setSkillSandboxStatus(json.sandbox);
        }
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const resetServiceCircuit = useCallback(
    async (serviceId: string) => {
      const res = await fetch(
        `/api/recovery/circuits/${encodeURIComponent(serviceId)}/reset`,
        { method: 'POST' },
      );
      if (res.ok) {
        await refreshRecoveryHealth();
      }
    },
    [refreshRecoveryHealth],
  );

  const verifySandboxAction = useCallback(async () => {
    const res = await fetch('/api/skills/sandbox/verify', { method: 'POST' });
    if (res.ok) {
      const json = (await res.json()) as { sandbox: SkillSandboxAvailability };
      setSkillSandboxStatus(json.sandbox);
      await refreshRecoveryHealth();
    }
  }, [refreshRecoveryHealth]);

  const composeSkillOrWorkflow = useCallback(
    async (input: { objective: string; name?: string; preferWorkflow?: boolean }) => {
      transitionTo(AssistantState.THINKING, 'Analyzing capability gap & composing skill', true);
      const res = await fetch('/api/skills/compose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      const json = (await res.json()) as {
        skill?: DynamicSkillRecordSummary;
        error?: string;
      };
      if (!res.ok || !json.skill) {
        const msg = json.error || 'Failed to compose workflow or propose skill.';
        setLastError(msg);
        transitionTo(AssistantState.ERROR, msg, true);
        await refreshDynamicSkills();
        throw new Error(msg);
      }
      await refreshDynamicSkills();
      transitionTo(
        AssistantState.STANDBY,
        `Staged ${json.skill.skillId} (${json.skill.status})`,
        true,
      );
      return json.skill;
    },
    [refreshDynamicSkills, transitionTo],
  );

  const approveDynamicSkillAction = useCallback(
    async (id: string, resumeRunId?: string) => {
      const skill = dynamicSkills.find((entry) => entry.id === id || entry.skillId === id);
      if (!skill) return;
      transitionTo(AssistantState.EXECUTING, 'Approving & verifying dynamic skill', true);
      const res = await fetch(`/api/skills/${encodeURIComponent(id)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ activateImmediately: true, resumeRunId, contentHash: skill.contentHash, updatedAt: skill.updatedAt }),
      });
      const json = (await res.json()) as {
        note?: string;
        error?: string;
        resumedRun?: AgentExecutionRunSummary | null;
      };
      if (!res.ok) {
        const msg = json.error || 'Failed to approve skill.';
        setLastError(msg);
        transitionTo(AssistantState.ERROR, msg, true);
        throw new Error(msg);
      }
      await Promise.all([refreshDynamicSkills(), refreshAgentRuns(), refreshMemories()]);
      if (json.resumedRun) {
        setAgentRuns((prev) => [
          json.resumedRun!,
          ...prev.filter((r) => r.id !== json.resumedRun!.id),
        ]);
      }
      transitionTo(
        AssistantState.STANDBY,
        json.note || 'Dynamic skill approved and activated',
        true,
      );
    },
    [dynamicSkills, refreshAgentRuns, refreshDynamicSkills, refreshMemories, transitionTo],
  );

  const rejectDynamicSkillAction = useCallback(
    async (id: string, reason?: string) => {
      await fetch(`/api/skills/${encodeURIComponent(id)}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      });
      await Promise.all([refreshDynamicSkills(), refreshAgentRuns()]);
    },
    [refreshAgentRuns, refreshDynamicSkills],
  );

  const toggleDynamicSkillAction = useCallback(
    async (id: string, enabled: boolean) => {
      const res = await fetch(
        `/api/skills/${encodeURIComponent(id)}/${enabled ? 'activate' : 'disable'}`,
        { method: 'POST' },
      );
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        const msg = json.error || 'Failed to update skill status.';
        setLastError(msg);
        transitionTo(AssistantState.ERROR, msg, true);
        return;
      }
      await refreshDynamicSkills();
    },
    [refreshDynamicSkills, transitionTo],
  );

  const revokeDynamicSkillAction = useCallback(
    async (id: string, reason?: string) => {
      await fetch(`/api/skills/${encodeURIComponent(id)}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      });
      await refreshDynamicSkills();
    },
    [refreshDynamicSkills],
  );

  const rollbackDynamicSkillAction = useCallback(
    async (id: string, version: string) => {
      const res = await fetch(`/api/skills/${encodeURIComponent(id)}/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version }),
      });
      if (!res.ok) {
        const json = (await res.json()) as { error?: string };
        setLastError(json.error || 'Rollback failed.');
      }
      await refreshDynamicSkills();
    },
    [refreshDynamicSkills],
  );

  const revalidateDynamicSkillAction = useCallback(
    async (id: string) => {
      transitionTo(AssistantState.EXECUTING, 'Running static & isolated skill checks', true);
      await fetch(`/api/skills/${encodeURIComponent(id)}/validate`, {
        method: 'POST',
      });
      await refreshDynamicSkills();
      transitionTo(AssistantState.STANDBY, 'Skill validation complete', true);
    },
    [refreshDynamicSkills, transitionTo],
  );

  const repairDynamicSkillAction = useCallback(
    async (id: string, failureReason?: string) => {
      transitionTo(AssistantState.THINKING, 'Proposing controlled workflow repair', true);
      const res = await fetch(`/api/skills/${encodeURIComponent(id)}/repair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ failureReason }),
      });
      const json = (await res.json()) as {
        skill?: DynamicSkillRecordSummary;
        changesApplied?: string[];
        error?: string;
      };
      if (!res.ok) {
        const msg = json.error || 'Controlled skill repair failed.';
        setLastError(msg);
        transitionTo(AssistantState.ERROR, msg, true);
        return;
      }
      await Promise.all([refreshDynamicSkills(), refreshRecoveryHealth()]);
      transitionTo(
        AssistantState.STANDBY,
        `Repaired ${json.skill?.skillId ?? 'skill'} -> ${json.skill?.status ?? 'AWAITING_APPROVAL'}`,
        true,
      );
    },
    [refreshDynamicSkills, refreshRecoveryHealth, transitionTo],
  );

  const refreshCompanionEnvironment = useCallback(async () => {
    try {
      const res = await fetch('/api/companion/environment/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeUiTree: true, includeOcr: false }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          environment: CompanionEnvironmentSnapshot | null;
        };
        setCompanionEnvironment(json.environment ?? null);
      }
    } catch {
      // Ignore refresh failure
    }
  }, []);

  const updateCompanionPolicy = useCallback(
    async (patch: Partial<Omit<CompanionPrivacyPolicy, 'updatedAt'>>) => {
      const res = await fetch('/api/companion/policy', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (res.ok) {
        const json = (await res.json()) as { policy: CompanionPrivacyPolicy };
        setCompanionPolicy(json.policy);
      }
      await refreshCompanion();
    },
    [refreshCompanion],
  );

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
        await Promise.all([
          refreshCompanion(),
          refreshDynamicSkills(),
          refreshRecoveryHealth(),
        ]);
      } catch {
        // Non-fatal bootstrap error
      }
    }
    void bootstrap();
    return () => {
      active = false;
    };
  }, [refreshCompanion, refreshDynamicSkills, refreshRecoveryHealth]);

  // Subscribe to live Phase 9 recovery, circuit breaker & checkpoint events via SSE
  useEffect(() => {
    const recoveryEs = new EventSource('/api/recovery/events');

    recoveryEs.addEventListener('snapshot', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data) as RecoveryHealthOverview;
        setRecoveryHealth(payload);
        if (payload.recentEvents) setRecoveryEvents(payload.recentEvents);
      } catch {
        // ignore malformed packet
      }
    });

    recoveryEs.addEventListener('recovery_event', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data) as {
          event: RecoveryProgressEventItem;
          services?: RecoveryHealthOverview['services'];
        };
        if (payload.event) {
          setRecoveryEvents((prev) => [payload.event, ...prev.slice(0, 49)]);
          if (
            payload.event.type === 'checkpoint_saved' ||
            payload.event.type === 'partial_completion' ||
            payload.event.type === 'resumed_from_checkpoint' ||
            payload.event.type === 'recovery_memory_saved'
          ) {
            void refreshAgentRuns();
            void refreshRecoveryHealth();
          } else if (payload.event.type === 'skill_repair_staged') {
            void refreshDynamicSkills();
            void refreshRecoveryHealth();
          }
        }
        if (payload.services) {
          setRecoveryHealth((prev) =>
            prev ? { ...prev, services: payload.services! } : prev,
          );
        }
      } catch {
        // ignore malformed packet
      }
    });

    return () => {
      recoveryEs.close();
    };
  }, [refreshAgentRuns, refreshDynamicSkills, refreshRecoveryHealth]);

  // Subscribe to live Phase 8 dynamic skill lifecycle SSE events
  useEffect(() => {
    const skillEs = new EventSource('/api/skills/events');

    skillEs.addEventListener('snapshot', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data) as {
          skills?: DynamicSkillRecordSummary[];
          gaps?: CapabilityGapSummary[];
          sandbox?: SkillSandboxAvailability;
        };
        if (payload.skills) setDynamicSkills(payload.skills);
        if (payload.gaps) setCapabilityGaps(payload.gaps);
        if (payload.sandbox) setSkillSandboxStatus(payload.sandbox);
      } catch {
        // ignore malformed packet
      }
    });

    skillEs.addEventListener('skill_event', (ev) => {
      try {
        const item = JSON.parse((ev as MessageEvent).data) as SkillLifecycleEventItem;
        setSkillEvents((prev) => [item, ...prev.slice(0, 24)]);
        if (item.type === 'skill_generated' || item.type === 'skill_validated') {
          transitionTo(AssistantState.EXECUTING, item.detail, true);
        } else if (item.type === 'skill_awaiting_approval' || item.type === 'skill_activated') {
          if (stateRef.current === AssistantState.EXECUTING || stateRef.current === AssistantState.THINKING) {
            transitionTo(AssistantState.STANDBY, item.detail, true);
          }
        } else if (item.type === 'skill_failed') {
          if (stateRef.current === AssistantState.EXECUTING) {
            transitionTo(AssistantState.ERROR, item.detail, true);
          }
        }
        void refreshDynamicSkills();
      } catch {
        // ignore malformed packet
      }
    });

    return () => {
      skillEs.close();
    };
  }, [refreshDynamicSkills, transitionTo]);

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
        if (payload.toolName === 'win_capture_screen' && ['tool_started', 'tool_verified', 'tool_unverified', 'tool_error'].includes(payload.type ?? '')) {
          window.dispatchEvent(new CustomEvent('ophion-screen-capture', { detail: payload.type === 'tool_started' }));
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
        } else if (payload.type === 'environment_observed') {
          const snap = (payload as { snapshot?: CompanionEnvironmentSnapshot }).snapshot;
          if (snap) setCompanionEnvironment(snap);
        } else if (payload.type === 'policy_updated') {
          const pol = (payload as { policy?: CompanionPrivacyPolicy }).policy;
          if (pol) setCompanionPolicy(pol);
        } else if (payload.type === 'tool_error' || payload.type === 'tool_unverified') {
          const msg = payload.error || payload.summary || `Windows Companion error (${payload.toolName ?? 'tool'})`;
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

  // Subscribe to Phase 10 Always-Available lifecycle SSE & hardware/network events
  useEffect(() => {
    const lifecycleEs = new EventSource('/api/lifecycle/events');
    const applyLifecycle = (snapshot: LifecycleSnapshot) => {
      disabledRef.current = snapshot.paused;
      setLifecycleSnapshot(snapshot);
      if (!snapshot.paused) return;
      activeAbortRef.current?.abort();
      if (micStreamRef.current || micOpeningRef.current || wsRef.current || playerRef.current) {
        stopMicrophoneRef.current?.('manual');
      }
    };

    lifecycleEs.addEventListener('snapshot', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data) as {
          lifecycle?: LifecycleSnapshot;
        };
        if (payload.lifecycle) {
          applyLifecycle(payload.lifecycle);
          if (payload.lifecycle.recentEvents) {
            setLifecycleEvents(payload.lifecycle.recentEvents);
          }
        }
      } catch {
        // ignore malformed packet
      }
    });

    lifecycleEs.addEventListener('lifecycle_event', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data) as {
          event?: LifecycleEventItem;
          lifecycle?: LifecycleSnapshot;
          nativeOverlay?: boolean;
        };
        if (payload.lifecycle) {
          applyLifecycle(payload.lifecycle);
        }
        const item = payload.event;
        if (!item) return;
        setLifecycleEvents((prev) => [item, ...prev.slice(0, 29)]);
        if (payload.nativeOverlay && !nativeOrb) return;
        if (disabledRef.current) return;

        if (item.type === 'wake_word_detected') {
          if (!micStreamRef.current && !micOpeningRef.current && (nativeOrb || !settingsRef.current.micMuted)) {
            if (settingsRef.current.activationChimeEnabled) playActivationChime();
            void startMicrophoneRef.current?.();
          }
        } else if (
          item.type === 'tray_action' &&
          item.metadata?.action === 'activate'
        ) {
          if (!micStreamRef.current && !micOpeningRef.current) {
            if (settingsRef.current.activationChimeEnabled) playActivationChime();
            void startMicrophoneRef.current?.();
          }
        } else if (
          item.type === 'inactivity_timeout' ||
          item.type === 'sleep_command' ||
          item.type === 'power_suspend' ||
          item.type === 'mic_device_lost' ||
          (item.type === 'lifecycle_state_changed' && item.metadata?.to === 'STANDBY') ||
          (item.type === 'tray_action' &&
            (item.metadata?.action === 'mute' ||
              item.metadata?.action === 'pause' ||
              item.metadata?.action === 'standby'))
        ) {
          if (micStreamRef.current || micOpeningRef.current) {
            stopMicrophoneRef.current?.(
              item.type === 'inactivity_timeout'
                ? 'inactivity_timeout'
                : item.type === 'sleep_command'
                  ? 'sleep_command'
                  : item.type === 'mic_device_lost'
                    ? 'mic_lost'
                    : 'manual',
            );
          }
        } else if (item.type === 'power_resume') {
          void refreshCompanion();
        }
      } catch {
        // ignore malformed packet
      }
    });

    const handleDeviceChange = () => {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      void navigator.mediaDevices
        .enumerateDevices()
        .then((devices) => {
          const hasAudioInput = devices.some((d) => d.kind === 'audioinput');
          void fetch('/api/lifecycle/device-event', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              kind: 'mic',
              status: hasAudioInput ? 'restored' : 'lost',
              detail: hasAudioInput
                ? 'Audio input device detected by browser hardware watcher.'
                : 'No microphone input devices available.',
            }),
          });
        })
        .catch(() => undefined);
    };

    const handleOnline = () => {
      void fetch('/api/lifecycle/device-event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'network',
          status: 'online',
          detail: 'Browser network connectivity restored.',
        }),
      });
    };

    const handleOffline = () => {
      void fetch('/api/lifecycle/device-event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'network',
          status: 'offline',
          detail: 'Browser detected network interruption.',
        }),
      });
    };

    const handleBeforeUnload = () => {
      if (micStreamRef.current) {
        stopMicrophoneRef.current?.('manual');
      }
    };

    navigator.mediaDevices?.addEventListener?.('devicechange', handleDeviceChange);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      lifecycleEs.close();
      navigator.mediaDevices?.removeEventListener?.(
        'devicechange',
        handleDeviceChange,
      );
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [refreshCompanion, nativeOrb]);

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
      const expectedApproval = agentRuns.find((run) => run.id === runId)?.pendingApproval;
      if (!expectedApproval) return;
      transitionTo(AssistantState.EXECUTING, 'Executing user-approved action', true);
      try {
        const res = await fetch(`/api/agent/runs/${encodeURIComponent(runId)}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedApproval }),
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
      agentRuns,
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
      const expectedApproval = agentRuns.find((run) => run.id === runId)?.pendingApproval;
      if (!expectedApproval) return;
      const res = await fetch(`/api/agent/runs/${encodeURIComponent(runId)}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason, expectedApproval }),
      });
      if (res.ok) {
        const json = (await res.json()) as { item: AgentExecutionRunSummary };
        upsertLocalRun(json.item);
        transitionTo(AssistantState.STANDBY, 'Action approval declined', true);
      }
    },
    [agentRuns, transitionTo, upsertLocalRun],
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
          refreshRecoveryHealth(),
        ]);
      }
    },
    [
      refreshDocuments,
      refreshMemories,
      refreshNotes,
      refreshRecoveryHealth,
      refreshTasks,
      upsertLocalRun,
    ],
  );

  const resumeAgentRun = useCallback(
    async (runId: string) => {
      transitionTo(AssistantState.EXECUTING, 'Resuming execution from checkpoint', true);
      try {
        const res = await fetch(`/api/agent/runs/${encodeURIComponent(runId)}/resume`, {
          method: 'POST',
        });
        const json = (await res.json()) as {
          item?: AgentExecutionRunSummary;
          error?: string;
        };
        if (json.item) {
          upsertLocalRun(json.item);
        }
        if (!res.ok) {
          const msg = json.error || 'Checkpoint resumption failed.';
          setLastError(msg);
          transitionTo(AssistantState.ERROR, msg, true);
          return;
        }
        await Promise.all([
          refreshTasks(),
          refreshNotes(),
          refreshDocuments(),
          refreshMemories(),
          refreshRecoveryHealth(),
        ]);
        transitionTo(
          json.item?.state === 'FAILED' ? AssistantState.ERROR : AssistantState.STANDBY,
          json.item?.finalSummary || 'Resumed run updated',
          true,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Checkpoint resumption failed.';
        setLastError(msg);
        transitionTo(AssistantState.ERROR, msg, true);
      }
    },
    [
      refreshDocuments,
      refreshMemories,
      refreshNotes,
      refreshRecoveryHealth,
      refreshTasks,
      transitionTo,
      upsertLocalRun,
    ],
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
            : `Uploaded "${json.item.filename}" (${json.item.sizeBytes} bytes) to workspace. Ask OPHION to analyze or summarize it.`;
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

  const clearInactivityTimer = useCallback(() => {
    if (inactivityTimerRef.current !== null) {
      window.clearTimeout(inactivityTimerRef.current);
      inactivityTimerRef.current = null;
    }
  }, []);

  const stopMicrophone = useCallback(
    (
      reason: 'manual' | 'inactivity_timeout' | 'sleep_command' | 'mic_lost' = 'manual',
    ) => {
      clearInactivityTimer();
      audioInputLevelRef.current = 0;
      audioOutputLevelRef.current = 0;
      setInterimTranscript('');

      if (micProcessorRef.current) {
        micProcessorRef.current.port.onmessage = null;
        micProcessorRef.current.port.close();
        try {
          micProcessorRef.current.disconnect();
        } catch {
          // Ignore
        }
        micProcessorRef.current = null;
      }

      if (micStreamRef.current) {
        for (const track of micStreamRef.current.getTracks()) {
          track.onended = null;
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
      micAttemptRef.current++;
      micOpeningRef.current = false;
      setMicOpening(false);

      const leaseId = micLeaseIdRef.current;
      micLeaseIdRef.current = null;
      audioTraceRef.current?.trace('mic_releasing', { reason, owned: Boolean(leaseId) });
      audioTraceRef.current = null;
      if (leaseId) void postLifecycleCommand('standby', {
        reason,
        leaseId,
        handBackToWakeWord: reason !== 'mic_lost',
      });

      if (stateRef.current !== AssistantState.ERROR) {
        transitionTo(
          AssistantState.STANDBY,
          reason === 'inactivity_timeout'
            ? 'Returned to standby (inactivity timeout)'
            : reason === 'sleep_command'
              ? 'Returned to standby (sleep command)'
              : 'Microphone session closed',
          true,
        );
      }
    },
    [clearInactivityTimer, postLifecycleCommand, transitionTo],
  );

  useEffect(() => {
    stopMicrophoneRef.current = stopMicrophone;
  }, [stopMicrophone]);

  const scheduleInactivityTimeout = useCallback(() => {
    clearInactivityTimer();
    const timeoutSec = settingsRef.current.inactivityTimeoutSeconds;
    if (!micStreamRef.current || playerRef.current?.isPlaying() || timeoutSec <= 0) return;
    inactivityTimerRef.current = window.setTimeout(() => {
      if (!micStreamRef.current || playerRef.current?.isPlaying()) return;
      if (settingsRef.current.activationChimeEnabled) {
        playStandbyChime();
      }
      setTranscript((prev) => [
        ...prev,
        makeEntry(
          'system',
          `Returning to standby after ${timeoutSec}s of inactivity.`,
          AssistantState.STANDBY,
          { source: 'live-voice' },
        ),
      ]);
      stopMicrophone('inactivity_timeout');
    }, timeoutSec * 1000);
  }, [clearInactivityTimer, stopMicrophone]);

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
      stopMicrophone();
    };
  }, [stopMicrophone]);

  const cancelActiveRequest = useCallback(() => {
    if (activeAbortRef.current) {
      activeAbortRef.current.abort();
      activeAbortRef.current = null;
    }
    audioOutputLevelRef.current = 0;
    setIsStreaming(false);
    setStreamingEntryId(null);
    transitionTo(AssistantState.STANDBY, 'Request cancelled by user', true);
  }, [transitionTo]);

  const sendTextPrompt = useCallback(
    async (rawText: string) => {
      const prompt = rawText.trim();
      if (!prompt || disabledRef.current) return;


      if (isNaturalSleepCommand(prompt)) {
        if (settingsRef.current.activationChimeEnabled) {
          playStandbyChime();
        }
        setTranscript((prev) => [
          ...prev,
          makeEntry('user', prompt, stateRef.current, { source: 'text' }),
          makeEntry(
            'assistant',
            'Entering standby mode. Say "Hey Jarvis" whenever you need me.',
            AssistantState.STANDBY,
            { source: 'text' },
          ),
        ]);
        if (micStreamRef.current) {
          stopMicrophone('sleep_command');
        } else {
          await postLifecycleCommand('standby', { reason: 'sleep_command' });
          transitionTo(
            AssistantState.STANDBY,
            'Entered standby via sleep command',
            true,
          );
        }
        return;
      }

      // Forward text to open live voice session if active
      if (
        micActive &&
        wsRef.current &&
        wsRef.current.readyState === WebSocket.OPEN &&
        new URL(wsRef.current.url).pathname === '/ws/live'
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
            !(entry.agentRun?.model === 'local-windows-control' &&
              entry.agentRun.plan.some((step) => step.toolName === 'win_read_document')) &&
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
          if (abortController.signal.aborted || activeAbortRef.current !== abortController || disabledRef.current) return;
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
              transitionTo(AssistantState.THINKING, detail, true);
            } else {
              transitionTo(AssistantState.THINKING, detail, true);
            }
          } else if (eventName === 'tool_result') {
            const sources = researchSourceEntry(payload.sources);
            if (sources) setTranscript((prev) => [...prev, sources]);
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
            } else if (payload.mutatedStore === 'windows') {
              void refreshCompanion();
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
                    ? { ...item, content: accumulatedText, agentRun: latestRunRef }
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

        if (!micLeaseIdRef.current) transitionTo(AssistantState.STANDBY, 'Response delivered', true);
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
    if (disabledRef.current) return;
    if (micOpeningRef.current) return;
    if (micActive || micStreamRef.current) {
      stopMicrophone('manual');
      return;
    }

    activeAbortRef.current?.abort();
    const attempt = ++micAttemptRef.current;
    const diagnostics = createAudioTrace(nativeOrb ? 'electron' : 'dashboard');
    audioTraceRef.current = diagnostics;
    micOpeningRef.current = true;
    setMicOpening(true);

    if (nativeOrb) {
      const [configured, currentSettings] = await Promise.all([
        fetch('/api/system/capabilities', { signal: AbortSignal.timeout(5000) })
          .then(async (response) => response.ok && (await response.json()).geminiConfigured === true)
          .catch(() => false),
        fetch('/api/settings', { signal: AbortSignal.timeout(5000) })
          .then(async (response) => response.ok ? (await response.json()).settings as AssistantSettings : null)
          .catch(() => null),
      ]);
      if (attempt !== micAttemptRef.current) return;
      if (currentSettings) {
        settingsRef.current = currentSettings;
        setSettings(currentSettings);
      }
      if (!configured) {
        const message = 'Configure a Gemini API key to start live voice.';
        setLastError(message);
        transitionTo(AssistantState.ERROR, message, true);
        micOpeningRef.current = false;
        setMicOpening(false);
        await postLifecycleCommand('standby');
        return;
      }
    }

    // If microphone was muted, explicit manual click unmutes cleanly
    if (settingsRef.current.micMuted) {
      await updateSettings({ micMuted: false });
      await postLifecycleCommand('unmute');
    }

    // Coordinated ownership handoff barrier: release Windows Companion wake stream BEFORE opening browser mic
    const leaseId = await postLifecycleCommand('claim_browser_mic', { force: true });
    if (attempt !== micAttemptRef.current) {
      if (leaseId && micAttemptRef.current === attempt + 1) {
        void postLifecycleCommand('standby', { leaseId });
      }
      return;
    }
    if (!leaseId) {
      const message = 'The voice channel is unavailable. Check OPHION settings and companion status.';
      setLastError(message);
      transitionTo(AssistantState.ERROR, message, true);
      micOpeningRef.current = false;
      setMicOpening(false);
      return;
    }
    micLeaseIdRef.current = leaseId;
    diagnostics.trace('mic_lease_acquired');

    const mode = settingsRef.current.voiceMode;
    const wsRoute = mode === 'live-voice' ? '/ws/live' : '/ws/transcribe';
    const wsParams = new URLSearchParams({ micLeaseId: leaseId });
    if (mode === 'live-voice') wsParams.set('sessionId', sessionIdRef.current);
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProtocol}//${window.location.host}${wsRoute}?${wsParams}`;

    transitionTo(
      AssistantState.LISTENING,
      mode === 'live-voice'
        ? 'Opening real-time voice channel'
        : 'Opening live transcription stream',
      true,
    );
    setTranscriptOpen(true);

    let deviceTimeout: number | undefined;
    try {
      const capture = navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      }).then((stream) => {
        if (attempt !== micAttemptRef.current) stream.getTracks().forEach((track) => track.stop());
        return stream;
      });
      const deadline = new Promise<never>((_resolve, reject) => {
        deviceTimeout = window.setTimeout(() => reject(new Error('Microphone access timed out. Check Windows microphone permissions.')), 12000);
      });
      const stream = await Promise.race([capture, deadline]);
      if (attempt !== micAttemptRef.current) return;
      window.clearTimeout(deviceTimeout);
      micStreamRef.current = stream;
      diagnostics.trace('mic_track_open');

      for (const track of stream.getTracks()) {
        track.onended = () => {
          if (micStreamRef.current === stream) {
            void fetch('/api/lifecycle/device-event', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                kind: 'mic',
                status: 'lost',
                detail: 'Active microphone audio track ended unexpectedly.',
              }),
            });
            stopMicrophone('mic_lost');
            const message = 'Microphone disconnected during the active voice session.';
            transitionTo(AssistantState.ERROR, message, true);
            setLastError(message);
          }
        };
      }

      const inputCtx = new AudioContext({ sampleRate: 16000 });
      micCtxRef.current = inputCtx;
      if (inputCtx.sampleRate !== 16000) throw new Error(`Unexpected capture sample rate: ${inputCtx.sampleRate} Hz.`);
      await inputCtx.audioWorklet.addModule(new URL('../audio/micCaptureWorklet.js', import.meta.url));
      if (attempt !== micAttemptRef.current) return;
      diagnostics.trace('mic_worklet_ready');
      const device = stream.getAudioTracks()[0]?.getSettings();
      let speaking = false;
      const setSpeaking = (value: boolean) => {
        if (speaking === value || micLeaseIdRef.current !== leaseId) return;
        speaking = value;
        void postLifecycleCommand('speech_state', { speaking: value, leaseId });
      };

      const player = new GaplessPcmPlayer(
        (level) => {
          audioOutputLevelRef.current = level;
        },
        () => {
          if (playerRef.current !== player || !micStreamRef.current) return;
          setSpeaking(false);
          if (stateRef.current === AssistantState.SPEAKING) {
            transitionTo(AssistantState.LISTENING, 'Listening for follow-up', true);
          }
          if (settingsRef.current.continuousFollowUp) {
            scheduleInactivityTimeout();
          } else {
            stopMicrophone('manual');
          }
        },
        diagnostics.trace,
      );
      playerRef.current = player;

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;
      let upstreamReady = false;
      let discardedThrough = 0;
      let completedThrough = 0;
      let captureSequence = 0;
      const preReadyAudio: string[] = [];
      const providerStartup = window.setTimeout(() => {
        if (ws !== wsRef.current || upstreamReady) return;
        const message = 'Gemini did not finish opening the voice session. Activate OPHION again to retry.';
        diagnostics.trace('provider_ready_timeout');
        stopMicrophone('manual');
        transitionTo(AssistantState.ERROR, message, true);
        setLastError(message);
      }, 15_000);
      scheduleInactivityTimeout();
      liveOutputBufferRef.current = '';
      liveInputBufferRef.current = '';

      ws.onmessage = (event) => {
        if (ws !== wsRef.current || attempt !== micAttemptRef.current || disabledRef.current) return;
        try {
          const msg = JSON.parse(event.data as string) as {
            type?: string;
            data?: string;
            text?: string;
            message?: string;
            diagnostics?: boolean;
            turn?: number;
            sequence?: number;
            sampleRate?: number;
            voiceName?: string;
            textOnly?: boolean;
          };

          if (msg.type === 'ready') {
            if (upstreamReady) return;
            upstreamReady = true;
            window.clearTimeout(providerStartup);
            if (msg.diagnostics) diagnostics.enable();
            for (const audio of preReadyAudio) ws.send(JSON.stringify({ audio }));
            if (preReadyAudio.length) diagnostics.trace('startup_pcm_flushed', { frames: preReadyAudio.length });
            preReadyAudio.length = 0;
            diagnostics.trace('speech_engine_ready', { engine: mode === 'live-voice' ? 'gemini-live-pcm' : 'gemini-transcription', voice: msg.voiceName ?? '' });
            diagnostics.trace('mic_acquired', {
              captureSampleRate: inputCtx.sampleRate,
              deviceSampleRate: device?.sampleRate ?? 0,
              echoCancellation: device?.echoCancellation === true,
              noiseSuppression: device?.noiseSuppression === true,
              channels: device?.channelCount ?? 0,
            });
            setMicActive(true);
            micOpeningRef.current = false;
            setMicOpening(false);
            scheduleInactivityTimeout();
            transitionTo(
              AssistantState.LISTENING,
              mode === 'live-voice'
                ? 'Live voice active (gemini-4-live)'
                : 'Live transcription active (gemini-3.5-transcribe-live)',
              true,
            );
          } else if (msg.type === 'audio' && msg.data) {
            if (!upstreamReady || (msg.turn ?? 1) <= Math.max(discardedThrough, completedThrough)) return;
            diagnostics.trace('chunk_arrived', { turn: msg.turn ?? 0, sequence: msg.sequence ?? 0, chars: msg.data.length });
            clearInactivityTimer();
            setSpeaking(true);
            if (stateRef.current !== AssistantState.SPEAKING) {
              transitionTo(
                AssistantState.SPEAKING,
                'Receiving live vocal response',
                true,
              );
            }
            void player.enqueueBase64Pcm(msg.data, msg.turn, msg.sequence, msg.sampleRate)
              .catch(() => {
                if (ws !== wsRef.current) return;
                diagnostics.trace('playback_error', { turn: msg.turn ?? 0, sequence: msg.sequence ?? 0 });
                const message = 'Windows audio playback failed during Gemini Live.';
                stopMicrophone('manual');
                transitionTo(AssistantState.ERROR, message, true);
                setLastError(message);
              });
          } else if (msg.type === 'inputActivity') {
            scheduleInactivityTimeout();
            if ((msg as { activity?: string }).activity === 'end' && !player.isPlaying()) {
              transitionTo(AssistantState.THINKING, 'Waiting for Gemini Live', true);
            }
          } else if (msg.type === 'inputTranscript' && msg.text) {
            scheduleInactivityTimeout();
            liveInputBufferRef.current += msg.text;
            setInterimTranscript(liveInputBufferRef.current.trim());
            if ((msg as { finished?: boolean }).finished) {
              if (isNaturalSleepCommand(liveInputBufferRef.current.trim())) {
                if (settingsRef.current.activationChimeEnabled) playStandbyChime();
                stopMicrophone('sleep_command');
                return;
              }
              if (stateRef.current === AssistantState.LISTENING) {
                transitionTo(AssistantState.THINKING, 'Processing voice request', true);
              }
            }
          } else if (msg.type === 'outputTranscript' && msg.text) {
            if ((msg.turn ?? 1) <= Math.max(discardedThrough, completedThrough)) return;
            liveOutputBufferRef.current += msg.text;
          } else if (msg.type === 'interimTranscript' && msg.text) {
            scheduleInactivityTimeout();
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
              if (isNaturalSleepCommand(finalText)) {
                if (settingsRef.current.activationChimeEnabled) playStandbyChime();
                stopMicrophone('sleep_command');
                return;
              }
            }
            scheduleInactivityTimeout();
          } else if (msg.type === 'turnComplete') {
            const turn = msg.turn ?? 1;
            if (turn <= completedThrough) return;
            completedThrough = turn;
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
            if (userSaid && isNaturalSleepCommand(userSaid)) {
              if (settingsRef.current.activationChimeEnabled) {
                playStandbyChime();
              }
              stopMicrophone('sleep_command');
              return;
            }
            if (msg.textOnly && assistantSaid) {
              const notice = `Gemini returned text without audio. ${assistantSaid.slice(0, 180)}`;
              stopMicrophone('manual');
              transitionTo(AssistantState.ERROR, notice, true);
              setLastError(notice);
              return;
            }
            const hasPlayback = player.finishTurn(msg.turn ?? 1) || player.isPlaying();
            if (!hasPlayback && !settingsRef.current.continuousFollowUp) {
              stopMicrophone('manual');
              return;
            }
            if (!hasPlayback) {
              setSpeaking(false);
              scheduleInactivityTimeout();
              transitionTo(AssistantState.LISTENING, 'Listening for follow-up', true);
            }
            void refreshMemories();
            void refreshMemoryMetrics();
          } else if (msg.type === 'toolCall') {
            clearInactivityTimer();
            const toolName = (msg as { name?: string }).name || 'tool';
            transitionTo(AssistantState.EXECUTING, `Voice executing ${toolName}`, true);
          } else if (msg.type === 'toolResult') {
            const sources = researchSourceEntry((msg as { sources?: unknown }).sources);
            if (sources) setTranscript((prev) => [...prev, sources]);
            const mStore = (msg as { mutatedStore?: string }).mutatedStore;
            if (mStore === 'memory') void refreshMemories();
            if (mStore === 'tasks') void refreshTasks();
            if (mStore === 'notes') void refreshNotes();
            if (mStore === 'documents') void refreshDocuments();
            if (mStore === 'files') void refreshUploadedFiles();
          } else if (msg.type === 'approvalRequired' || msg.type === 'approvalResolved') {
            const runObj = (msg as { run?: AgentExecutionRunSummary }).run;
            if (runObj) upsertLocalRun(runObj);
          } else if (msg.type === 'interrupted') {
            const turn = msg.turn ?? 1;
            if (turn <= discardedThrough) return;
            discardedThrough = turn;
            if (turn > completedThrough) liveOutputBufferRef.current = '';
            const applied = player.stopTurn(turn);
            diagnostics.trace('interrupted', { turn: msg.turn ?? 0, stoppedPlayback: applied });
            if (!player.isPlaying()) {
              setSpeaking(false);
              scheduleInactivityTimeout();
              transitionTo(AssistantState.LISTENING, 'Voice output interrupted', true);
            }
          } else if (msg.type === 'error') {
            const errMsg = msg.message || 'Live WebSocket connection error.';
            const userSaid = liveInputBufferRef.current.trim();
            const partialReply = liveOutputBufferRef.current.trim();
            setTranscript((prev) => [
              ...prev,
              ...(userSaid ? [makeEntry('user', userSaid, AssistantState.LISTENING, { source: mode })] : []),
              ...(partialReply ? [makeEntry('assistant', partialReply, AssistantState.SPEAKING, { source: mode })] : []),
              makeEntry('system', errMsg, AssistantState.ERROR, { source: mode }),
            ]);
            stopMicrophone('manual');
            transitionTo(AssistantState.ERROR, errMsg, true);
            setLastError(errMsg);
          }
        } catch {
          // Ignore malformed packet
        }
      };

      ws.onerror = () => {
        if (ws !== wsRef.current) return;
        const msg = 'WebSocket connection error while streaming audio.';
        stopMicrophone('manual');
        transitionTo(AssistantState.ERROR, msg, true);
        setLastError(msg);
      };

      ws.onclose = (event) => {
        window.clearTimeout(providerStartup);
        if (ws !== wsRef.current) return;
        stopMicrophone('manual');
        if (event.reason === 'OPHION_STANDBY') return;
        void fetch('/api/lifecycle/status', { signal: AbortSignal.timeout(2500) })
          .then(async (response) => response.ok ? (await response.json()).lifecycle as LifecycleSnapshot : null)
          .catch(() => null)
          .then((snapshot) => {
            if (micAttemptRef.current !== attempt + 1 || disabledRef.current || snapshot?.paused) return;
            const message = 'The Gemini voice connection closed. Activate OPHION again to reconnect.';
            transitionTo(AssistantState.ERROR, message, true);
            setLastError(message);
          });
      };

      const source = inputCtx.createMediaStreamSource(stream);
      const processor = new AudioWorkletNode(inputCtx, 'ophion-mic-capture', {
        channelCount: 1, channelCountMode: 'explicit',
      });
      micProcessorRef.current = processor;

      source.connect(processor);
      processor.connect(inputCtx.destination);

      processor.port.onmessage = (e: MessageEvent<Float32Array>) => {
        if (attempt !== micAttemptRef.current || ws !== wsRef.current) return;
        const inputData = e.data;
        const { base64, rms } = float32ToPcm16Base64(inputData);
        audioInputLevelRef.current = Math.min(1, rms * 5.0);

        if (upstreamReady && ws.readyState === WebSocket.OPEN) {
          diagnostics.trace('mic_frame', { sequence: ++captureSequence, frames: inputData.length,
            rms: Number(rms.toFixed(4)), pendingBytes: ws.bufferedAmount });
          ws.send(JSON.stringify({ audio: base64 }));
        } else if (!upstreamReady && mode === 'live-voice' && ws.readyState < WebSocket.CLOSING) {
          if (preReadyAudio.length >= 100) preReadyAudio.shift();
          preReadyAudio.push(base64);
        }
      };
      if (inputCtx.state === 'suspended') await inputCtx.resume();
    } catch (err) {
      if (attempt !== micAttemptRef.current) return;
      diagnostics.trace('mic_start_error', { error: err instanceof Error ? err.name : 'unknown' });
      const msg = err instanceof DOMException && ['NotAllowedError', 'NotReadableError', 'NotFoundError'].includes(err.name)
        ? `The Windows microphone could not be opened (${err.name}). ${err.message}`
        : err instanceof Error ? err.message : 'The Windows microphone is unavailable.';
      setTranscript((prev) => [
        ...prev,
        makeEntry('system', msg, AssistantState.ERROR, { source: mode }),
      ]);
      stopMicrophone('mic_lost');
      transitionTo(AssistantState.ERROR, msg, true);
      setLastError(msg);
    } finally {
      window.clearTimeout(deviceTimeout);
      if (attempt === micAttemptRef.current && !wsRef.current) {
        micOpeningRef.current = false;
        setMicOpening(false);
      }
    }
  }, [
    clearInactivityTimer,
    micActive,
    nativeOrb,
    postLifecycleCommand,
    refreshDocuments,
    refreshMemories,
    refreshMemoryMetrics,
    refreshNotes,
    refreshTasks,
    refreshUploadedFiles,
    scheduleInactivityTimeout,
    stopMicrophone,
    transitionTo,
    updateSettings,
    upsertLocalRun,
  ]);

  useEffect(() => {
    startMicrophoneRef.current = toggleMicrophone;
  }, [toggleMicrophone]);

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
        resumeAgentRun,
        notes,
        addNote,
        removeNote,
        documents,
        uploadedFiles,
        uploadWorkspaceFile,
        removeUploadedFile,
        capabilityRegistry,
        windowsCompanionSpec,
        dynamicSkills,
        capabilityGaps,
        skillSandboxStatus,
        skillEvents,
        recoveryHealth,
        recoveryEvents,
        refreshRecoveryHealth,
        resetServiceCircuit,
        verifySandboxAction,
        refreshDynamicSkills,
        composeSkillOrWorkflow,
        approveDynamicSkillAction,
        rejectDynamicSkillAction,
        toggleDynamicSkillAction,
        revokeDynamicSkillAction,
        rollbackDynamicSkillAction,
        revalidateDynamicSkillAction,
        repairDynamicSkillAction,
        companionStatus,
        companionAudit,
        companionApprovals,
        companionPolicy,
        companionEnvironment,
        companionUndoHistory,
        refreshCompanion,
        refreshCompanionEnvironment,
        updateCompanionPolicy,
        reconnectCompanion,
        toggleCompanionPermission,
        triggerEmergencyStop,
        resetEmergencyStop,
        resolveCompanionApproval,
        workingMemory,
        lastContextBudget,
        resetContextSession,
        lifecycleSnapshot,
        lifecycleEvents,
        sendLifecycleCommand: postLifecycleCommand,
        transitionTo,
        sendTextPrompt,
        cancelActiveRequest,
        transcribeUploadedAudio,
        micActive,
        micOpening,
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
