import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Check,
  Cpu,
  FileAudio,
  FileText,
  Loader2,
  Mic,
  MicOff,
  Radio,
  ShieldAlert,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import { useAssistant } from '../context/AssistantContext';
import { AssistantState } from '../types/assistant';
import { STATE_PROFILES } from '../state/assistantMachine';

const STATE_ORDER: AssistantState[] = [
  AssistantState.STANDBY,
  AssistantState.LISTENING,
  AssistantState.THINKING,
  AssistantState.EXECUTING,
  AssistantState.SPEAKING,
  AssistantState.ERROR,
];

function StateIcon({ state }: { state: AssistantState }) {
  switch (state) {
    case AssistantState.LISTENING:
      return <Mic className="w-3.5 h-3.5 text-white" aria-hidden="true" />;
    case AssistantState.THINKING:
      return <Loader2 className="w-3.5 h-3.5 text-zinc-200 animate-spin" aria-hidden="true" />;
    case AssistantState.EXECUTING:
      return <Cpu className="w-3.5 h-3.5 text-white" aria-hidden="true" />;
    case AssistantState.SPEAKING:
      return <Volume2 className="w-3.5 h-3.5 text-white" aria-hidden="true" />;
    case AssistantState.ERROR:
      return <AlertTriangle className="w-3.5 h-3.5 text-red-400" aria-hidden="true" />;
    case AssistantState.STANDBY:
    default:
      return <Radio className="w-3.5 h-3.5 text-zinc-400" aria-hidden="true" />;
  }
}

export function CoreOverlay() {
  const {
    state,
    stateReason,
    transitionTo,
    sendTextPrompt,
    cancelActiveRequest,
    isStreaming,
    transcribeUploadedAudio,
    uploadWorkspaceFile,
    agentRuns,
    approveAgentRun,
    rejectAgentRun,
    setActiveSection,
    micActive,
    toggleMicrophone,
    settings,
    updateSettings,
    lastError,
    dismissError,
    capabilities,
    companionStatus,
    companionEnvironment,
    companionApprovals,
    resolveCompanionApproval,
  } = useAssistant();

  const [input, setInput] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);

  const pendingApprovalRun = agentRuns.find((r) => r.state === 'AWAITING_APPROVAL');
  const pendingCompanionApproval = companionApprovals[0] ?? null;

  const profile = STATE_PROFILES[state];
  const activeModel =
    settings.aiProvider === 'gemini' ? settings.geminiModel : settings.groqModel;

  const providerConfigured = capabilities
    ? settings.aiProvider === 'gemini'
      ? capabilities.geminiConfigured
      : capabilities.groqConfigured
    : false;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isStreaming) {
      cancelActiveRequest();
      return;
    }
    const trimmed = input.trim();
    if (!trimmed) return;
    setInput('');
    await sendTextPrompt(trimmed);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await transcribeUploadedAudio(file);
  };

  const handleWorkspaceDocChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await uploadWorkspaceFile(file);
  };

  return (
    <div className="pointer-events-none fixed inset-0 z-20 flex flex-col justify-between pt-20 pb-6 px-4">
      {/* Top-center static state indicator */}
      <div className="flex flex-col items-center text-center select-none">
        <div className="inline-flex items-center gap-2.5 text-xs font-mono tracking-[0.24em] text-zinc-200">
          <StateIcon state={state} />
          <span
            className={
              state === AssistantState.ERROR ? 'text-red-300' : 'text-white'
            }
          >
            {profile.label}
          </span>
        </div>
        <p className="mt-1.5 text-xs text-zinc-400 max-w-md truncate">
          {stateReason}
        </p>
        {companionStatus?.connected && companionEnvironment?.activeWindow?.title && (
          <p className="mt-1 text-[11px] font-mono text-zinc-500 max-w-md truncate">
            Active Window: {companionEnvironment.activeWindow.title}
          </p>
        )}
      </div>

      {/* Bottom command dock */}
      <div className="w-full max-w-[780px] mx-auto flex flex-col gap-2.5">
        {pendingApprovalRun && pendingApprovalRun.pendingApproval && (
          <div
            role="region"
            aria-label="Pending action approval"
            className="pointer-events-auto flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 rounded-xl bg-zinc-950/96 border border-white/25 text-xs text-zinc-200"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <ShieldAlert className="w-4 h-4 text-white shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0">
                <div className="font-mono text-[11px] uppercase tracking-wider text-white">
                  Approval Required · {pendingApprovalRun.pendingApproval.toolName}
                </div>
                <div className="text-zinc-400 truncate mt-0.5">
                  {pendingApprovalRun.pendingApproval.reason}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void approveAgentRun(pendingApprovalRun.id)}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white text-black font-medium hover:bg-zinc-200 transition-colors cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>Approve</span>
              </button>
              <button
                type="button"
                onClick={() => void rejectAgentRun(pendingApprovalRun.id)}
                className="px-3 py-1.5 rounded-lg border border-white/20 text-zinc-300 hover:text-white hover:border-white/40 transition-colors cursor-pointer"
              >
                Reject
              </button>
              <button
                type="button"
                onClick={() => setActiveSection('tasks')}
                className="px-2.5 py-1.5 rounded-lg text-zinc-400 hover:text-white transition-colors cursor-pointer"
              >
                Inspect
              </button>
            </div>
          </div>
        )}

        {pendingCompanionApproval && (
          <div
            role="region"
            aria-label="Pending Windows Companion approval"
            className="pointer-events-auto flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 rounded-xl bg-zinc-950/96 border border-white/25 text-xs text-zinc-200"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <ShieldAlert className="w-4 h-4 text-white shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0">
                <div className="font-mono text-[11px] uppercase tracking-wider text-white">
                  Companion Approval · {pendingCompanionApproval.toolName}
                </div>
                <div className="text-zinc-400 truncate mt-0.5">
                  {pendingCompanionApproval.reason}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() =>
                  void resolveCompanionApproval(pendingCompanionApproval.approvalId, true)
                }
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white text-black font-medium hover:bg-zinc-200 transition-colors cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>Approve</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  void resolveCompanionApproval(pendingCompanionApproval.approvalId, false)
                }
                className="px-3 py-1.5 rounded-lg border border-white/20 text-zinc-300 hover:text-white hover:border-white/40 transition-colors cursor-pointer"
              >
                Reject
              </button>
            </div>
          </div>
        )}

        {lastError && (
          <div
            role="alert"
            className="pointer-events-auto flex items-center justify-between gap-4 px-4 py-2.5 rounded-xl bg-zinc-950/95 border border-red-400/35 text-xs text-red-200"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" aria-hidden="true" />
              <span className="truncate">{lastError}</span>
            </div>
            <button
              type="button"
              onClick={dismissError}
              aria-label="Dismiss error"
              className="p-1 text-zinc-400 hover:text-white transition-colors shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="pointer-events-auto rounded-2xl bg-[#070709]/95 border border-white/14 p-2.5 shadow-2xl">
          <form onSubmit={handleSubmit} className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="audio/*"
              onChange={handleFileChange}
              className="hidden"
              aria-label="Upload audio file for transcription"
            />
            <input
              ref={docInputRef}
              type="file"
              accept=".txt,.md,.markdown,.json,.csv,.tsv,.log,.yaml,.yml,.xml,.ts,.tsx,.js,.jsx,.py"
              onChange={handleWorkspaceDocChange}
              className="hidden"
              aria-label="Upload text or structured workspace file"
            />

            <button
              type="button"
              onClick={() => void toggleMicrophone()}
              title={
                micActive
                  ? 'Stop microphone stream'
                  : settings.voiceMode === 'live-voice'
                    ? 'Start live voice conversation'
                    : 'Start live speech transcription'
              }
              aria-label={micActive ? 'Stop microphone' : 'Start microphone'}
              className={`h-10 w-10 rounded-xl flex items-center justify-center shrink-0 border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/50 ${
                micActive
                  ? 'bg-white text-black border-white'
                  : 'bg-zinc-950 text-zinc-300 border-white/12 hover:border-white/30 hover:text-white'
              }`}
            >
              {micActive ? (
                <MicOff className="w-4 h-4" />
              ) : (
                <Mic className="w-4 h-4" />
              )}
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title="Transcribe audio file"
              aria-label="Upload audio file to transcribe"
              className="h-10 w-10 rounded-xl flex items-center justify-center shrink-0 bg-zinc-950 text-zinc-300 border border-white/12 hover:border-white/30 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/50"
            >
              <FileAudio className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => docInputRef.current?.click()}
              title="Upload workspace text/structured file for analysis"
              aria-label="Upload workspace file"
              className="h-10 w-10 rounded-xl flex items-center justify-center shrink-0 bg-zinc-950 text-zinc-300 border border-white/12 hover:border-white/30 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/50"
            >
              <FileText className="w-4 h-4" />
            </button>

            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask in English, Hindi, Gujarati, Hinglish, or Gujlish..."
              aria-label="Assistant command input"
              className="flex-1 min-w-0 h-10 px-3 bg-transparent text-sm text-white placeholder:text-zinc-500 focus:outline-none"
            />

            {isStreaming ? (
              <button
                type="button"
                onClick={cancelActiveRequest}
                aria-label="Cancel active request"
                className="h-10 px-4 rounded-xl inline-flex items-center justify-center gap-1.5 shrink-0 bg-zinc-900 text-white border border-white/25 text-xs font-medium hover:bg-zinc-800 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                <span className="hidden sm:inline">Stop</span>
              </button>
            ) : (
              <button
                type="submit"
                disabled={!input.trim()}
                aria-label="Send message"
                className="h-10 px-4 rounded-xl inline-flex items-center justify-center gap-1.5 shrink-0 bg-white text-black text-xs font-medium hover:bg-zinc-200 disabled:bg-zinc-800 disabled:text-zinc-500 transition-colors cursor-pointer disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60"
              >
                <ArrowUp className="w-4 h-4" />
                <span className="hidden sm:inline">Send</span>
              </button>
            )}
          </form>

          {/* Compact single-line state machine controls + provider/lightweight telemetry */}
          <div className="mt-2.5 pt-2.5 border-t border-white/10 flex flex-wrap items-center justify-between gap-3 px-1">
            <div
              className="flex items-center gap-1 overflow-x-auto"
              role="group"
              aria-label="Assistant state controls"
            >
              {STATE_ORDER.map((item) => {
                const isActive = state === item;
                return (
                  <button
                    key={item}
                    type="button"
                    onClick={() =>
                      transitionTo(item, STATE_PROFILES[item].descriptor, true)
                    }
                    className={`px-2 py-1 rounded text-[11px] font-mono tracking-wider whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-white/15 text-white'
                        : 'text-zinc-500 hover:text-zinc-300'
                    }`}
                  >
                    {item}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2.5 text-[11px] text-zinc-400 shrink-0">
              <span className="font-mono text-zinc-300">
                {settings.aiProvider} · {activeModel}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {capabilities
                  ? providerConfigured
                    ? 'Key Ready'
                    : 'Key Unset'
                  : 'Checking'}
              </span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() =>
                  void updateSettings({
                    lightweightMode: !settings.lightweightMode,
                  })
                }
                className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  settings.lightweightMode
                    ? 'text-white underline underline-offset-4'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {settings.lightweightMode
                  ? 'Lightweight Render: On'
                  : 'Lightweight Render: Off'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
