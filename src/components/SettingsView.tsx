import { Activity, RefreshCw } from 'lucide-react';
import { useAssistant } from '../context/AssistantContext';
import {
  AIProviderId,
  AssistantState,
  OrbGeometryMode,
  PresetVoiceName,
  VoiceMode,
} from '../types/assistant';
import { STATE_PROFILES } from '../state/assistantMachine';

const GEOMETRY_OPTIONS: Array<{ id: OrbGeometryMode; label: string }> = [
  { id: 'auto', label: 'Auto (State-Driven)' },
  { id: 'sphere', label: 'Harmonic Sphere' },
  { id: 'lattice', label: 'Orbital Lattice' },
  { id: 'torus', label: 'Toroidal Vortex' },
  { id: 'geodesic', label: 'Geodesic Shell' },
];

const VOICE_OPTIONS: PresetVoiceName[] = [
  'Zephyr',
  'Kore',
  'Fenrir',
  'Puck',
  'Charon',
];

const TIMEOUT_OPTIONS = [10000, 25000, 45000];
const RETRY_OPTIONS = [0, 1, 2, 3];

export function SettingsView() {
  const {
    settings,
    updateSettings,
    capabilities,
    diagnostics,
    diagnosticsRunning,
    runDiagnostics,
    gatewayMetrics,
    refreshMetrics,
    state,
    transitionTo,
    stateHistory,
    setActiveSection,
    companionStatus,
    reconnectCompanion,
  } = useAssistant();

  const geminiModels = capabilities?.providerCatalog?.gemini ?? [
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', provider: 'gemini', notes: '' },
    { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', provider: 'gemini', notes: '' },
  ];
  const groqModels = capabilities?.providerCatalog?.groq ?? [
    { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile', provider: 'groq', notes: '' },
    { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant', provider: 'groq', notes: '' },
  ];

  const activeCatalog =
    settings.aiProvider === 'gemini' ? geminiModels : groqModels;
  const activeModelId =
    settings.aiProvider === 'gemini' ? settings.geminiModel : settings.groqModel;

  return (
    <section className="max-w-4xl mx-auto px-6 py-10 space-y-10">
      <header className="pb-6 border-b border-white/10">
        <h1 className="font-display text-2xl font-medium tracking-tight text-white">
          System Settings
        </h1>
        <p className="text-sm text-zinc-400 mt-1">
          Configure AI provider gateway routing, connection diagnostics, rendering fidelity, and voice channels.
        </p>
      </header>

      {/* AI Provider Gateway Configuration */}
      <div className="space-y-6 pb-8 border-b border-white/10">
        <div>
          <h2 className="text-sm font-medium text-white">
            AI Provider Gateway
          </h2>
          <p className="text-xs text-zinc-400 mt-1">
            Route streaming text conversations through server-side Google Gemini or Groq APIs with English, Hindi, Gujarati, Hinglish, and Gujlish support.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
          <div>
            <div className="text-sm text-zinc-200 mb-2">Primary Provider</div>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  {
                    id: 'gemini',
                    label: 'Google Gemini',
                    configured: capabilities?.geminiConfigured,
                  },
                  {
                    id: 'groq',
                    label: 'Groq API',
                    configured: capabilities?.groqConfigured,
                  },
                ] as Array<{ id: AIProviderId; label: string; configured?: boolean }>
              ).map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => void updateSettings({ aiProvider: p.id })}
                  className={`px-3.5 py-2 rounded-lg text-xs font-medium border whitespace-nowrap transition-colors cursor-pointer ${
                    settings.aiProvider === p.id
                      ? 'bg-white text-black border-white'
                      : 'bg-zinc-950 text-zinc-300 border-white/12 hover:border-white/30'
                  }`}
                >
                  {p.label} · {p.configured ? 'Ready' : 'Key Unset'}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label
              htmlFor="provider-model-select"
              className="block text-sm text-zinc-200 mb-2"
            >
              Active Model ({settings.aiProvider})
            </label>
            <select
              id="provider-model-select"
              value={activeModelId}
              onChange={(e) => {
                const value = e.target.value;
                if (settings.aiProvider === 'gemini') {
                  void updateSettings({ geminiModel: value });
                } else {
                  void updateSettings({ groqModel: value });
                }
              }}
              className="w-full h-10 px-3 rounded-lg bg-zinc-950 border border-white/14 text-sm text-white focus:outline-none focus:border-white/40"
            >
              {activeCatalog.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} ({m.id})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-sm text-zinc-200">Automatic Provider Fallback</div>
              <div className="text-xs text-zinc-500">
                Fall back to the secondary configured provider on rate limits or timeouts
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.enableFallback}
              onClick={() =>
                void updateSettings({ enableFallback: !settings.enableFallback })
              }
              className={`px-3.5 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                settings.enableFallback
                  ? 'bg-white text-black border-white'
                  : 'bg-zinc-950 text-zinc-400 border-white/15 hover:text-white'
              }`}
            >
              {settings.enableFallback ? 'Enabled' : 'Disabled'}
            </button>
          </div>

          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-sm text-zinc-200">Structured Tool Calling</div>
              <div className="text-xs text-zinc-500">
                Allow models to query and update Memory Store and Task Queue
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.enableTools}
              onClick={() =>
                void updateSettings({ enableTools: !settings.enableTools })
              }
              className={`px-3.5 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                settings.enableTools
                  ? 'bg-white text-black border-white'
                  : 'bg-zinc-950 text-zinc-400 border-white/15 hover:text-white'
              }`}
            >
              {settings.enableTools ? 'Enabled' : 'Disabled'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
          <div>
            <div className="text-sm text-zinc-200 mb-2">Request Timeout</div>
            <div className="flex flex-wrap gap-2">
              {TIMEOUT_OPTIONS.map((ms) => (
                <button
                  key={ms}
                  type="button"
                  onClick={() => void updateSettings({ requestTimeoutMs: ms })}
                  className={`px-3 py-1.5 rounded-lg text-xs font-mono border transition-colors cursor-pointer ${
                    settings.requestTimeoutMs === ms
                      ? 'bg-white text-black border-white'
                      : 'bg-zinc-950 text-zinc-400 border-white/12 hover:text-white'
                  }`}
                >
                  {ms / 1000}s
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="text-sm text-zinc-200 mb-2">Bounded Retries</div>
            <div className="flex flex-wrap gap-2">
              {RETRY_OPTIONS.map((count) => (
                <button
                  key={count}
                  type="button"
                  onClick={() => void updateSettings({ maxRetries: count })}
                  className={`px-3 py-1.5 rounded-lg text-xs font-mono border transition-colors cursor-pointer ${
                    settings.maxRetries === count
                      ? 'bg-white text-black border-white'
                      : 'bg-zinc-950 text-zinc-400 border-white/12 hover:text-white'
                  }`}
                >
                  {count} {count === 1 ? 'retry' : 'retries'}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Connection Diagnostics & Telemetry */}
      <div className="space-y-6 pb-8 border-b border-white/10">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-medium text-white">
              Connection Diagnostics & Gateway Telemetry
            </h2>
            <p className="text-xs text-zinc-400 mt-1">
              Verify live server-side reachability and monitor cumulative token consumption and latency.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refreshMetrics()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-zinc-950 text-zinc-300 border border-white/15 hover:border-white/35 whitespace-nowrap cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Refresh Metrics</span>
            </button>
            <button
              type="button"
              disabled={diagnosticsRunning}
              onClick={() => void runDiagnostics()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-medium bg-white text-black hover:bg-zinc-200 disabled:bg-zinc-800 disabled:text-zinc-500 whitespace-nowrap cursor-pointer"
            >
              <Activity className="w-3.5 h-3.5" />
              <span>{diagnosticsRunning ? 'Probing...' : 'Run Diagnostics'}</span>
            </button>
          </div>
        </div>

        {diagnostics.length > 0 && (
          <ul className="divide-y divide-white/10 border border-white/10 rounded-xl px-4 bg-zinc-950/70">
            {diagnostics.map((d) => (
              <li
                key={d.provider}
                className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-xs font-mono">
                    <span className="text-white uppercase">{d.provider}</span>
                    <span aria-hidden="true">·</span>
                    <span
                      className={
                        d.status === 'healthy'
                          ? 'text-white'
                          : d.status === 'unconfigured'
                            ? 'text-zinc-400'
                            : 'text-red-300'
                      }
                    >
                      {d.status.replace('_', ' ')}
                    </span>
                    {d.latencyMs !== null && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-zinc-400 tabular-nums">
                          {d.latencyMs} ms
                        </span>
                      </>
                    )}
                  </div>
                  <p className="text-xs text-zinc-400 mt-1">{d.message}</p>
                </div>
                <span className="text-[11px] font-mono text-zinc-500 tabular-nums shrink-0">
                  {new Date(d.checkedAt).toLocaleTimeString()}
                </span>
              </li>
            ))}
          </ul>
        )}

        {gatewayMetrics && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-4 py-3 border-y border-white/10">
              <div>
                <div className="text-[11px] text-zinc-500">Requests</div>
                <div className="text-base font-mono text-white tabular-nums mt-0.5">
                  {gatewayMetrics.totalRequests}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Total Tokens</div>
                <div className="text-base font-mono text-white tabular-nums mt-0.5">
                  {gatewayMetrics.totalTokens.toLocaleString()}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Avg Latency</div>
                <div className="text-base font-mono text-white tabular-nums mt-0.5">
                  {gatewayMetrics.avgLatencyMs} ms
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Fallbacks</div>
                <div className="text-base font-mono text-white tabular-nums mt-0.5">
                  {gatewayMetrics.fallbackEvents}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Rate Limits</div>
                <div className="text-base font-mono text-white tabular-nums mt-0.5">
                  {gatewayMetrics.rateLimitEvents}
                </div>
              </div>
            </div>

            {gatewayMetrics.recent.length > 0 && (
              <ul className="divide-y divide-white/8">
                {gatewayMetrics.recent.slice(0, 6).map((rec) => (
                  <li
                    key={rec.id}
                    className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs font-mono"
                  >
                    <div className="text-zinc-300 truncate">
                      <span>
                        {rec.provider}/{rec.model}
                      </span>
                      <span className="text-zinc-500 ml-2">{rec.status}</span>
                      {rec.fallbackUsed && (
                        <span className="text-zinc-400 ml-2">
                          (fallback from {rec.fallbackFrom})
                        </span>
                      )}
                    </div>
                    <div className="text-zinc-400 tabular-nums shrink-0">
                      {rec.latencyMs} ms · {rec.usage.totalTokens} tok
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* Rendering Fidelity */}
      <div className="space-y-6 pb-8 border-b border-white/10">
        <div>
          <h2 className="text-sm font-medium text-white">
            Visualizer & Hardware Mode
          </h2>
          <p className="text-xs text-zinc-400 mt-1">
            Switch to Lightweight Rendering for lower-end GPUs, integrated graphics, or battery efficiency.
          </p>
        </div>

        <div className="flex items-center justify-between gap-6">
          <div>
            <div className="text-sm text-zinc-200">Lightweight Rendering Mode</div>
            <div className="text-xs text-zinc-500 mt-0.5">
              Reduces particle count (12,000 → 2,400), caps pixel ratio to 1x, and disables secondary dust/tick layers.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.lightweightMode}
            onClick={() =>
              void updateSettings({ lightweightMode: !settings.lightweightMode })
            }
            className={`px-4 py-2 rounded-lg text-xs font-medium border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              settings.lightweightMode
                ? 'bg-white text-black border-white'
                : 'bg-zinc-950 text-zinc-300 border-white/15 hover:border-white/35'
            }`}
          >
            {settings.lightweightMode ? 'Lightweight Active' : 'High Fidelity Active'}
          </button>
        </div>

        <div>
          <div className="text-sm text-zinc-200 mb-2">Orb Shape Morphology</div>
          <div className="flex flex-wrap gap-2">
            {GEOMETRY_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => void updateSettings({ orbGeometry: opt.id })}
                className={`px-3.5 py-2 rounded-lg text-xs font-medium border whitespace-nowrap transition-colors cursor-pointer ${
                  settings.orbGeometry === opt.id
                    ? 'bg-white text-black border-white'
                    : 'bg-zinc-950 text-zinc-400 border-white/12 hover:text-white hover:border-white/30'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Voice & Speech Settings */}
      <div className="space-y-6 pb-8 border-b border-white/10">
        <div>
          <h2 className="text-sm font-medium text-white">
            Microphone & Speech Pipeline
          </h2>
          <p className="text-xs text-zinc-400 mt-1">
            Select how the microphone button operates when activated from the command dock.
          </p>
        </div>

        <div>
          <div className="text-sm text-zinc-200 mb-2">Microphone Mode</div>
          <div className="inline-flex flex-wrap gap-2">
            {(
              [
                { id: 'live-voice', label: 'Live Voice Conversation (gemini-4-live)' },
                { id: 'live-transcribe', label: 'Live Speech-to-Text (gemini-3.5-transcribe-live)' },
              ] as Array<{ id: VoiceMode; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => void updateSettings({ voiceMode: opt.id })}
                className={`px-3.5 py-2 rounded-lg text-xs font-medium border whitespace-nowrap transition-colors cursor-pointer ${
                  settings.voiceMode === opt.id
                    ? 'bg-white text-black border-white'
                    : 'bg-zinc-950 text-zinc-400 border-white/12 hover:text-white hover:border-white/30'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
          <div>
            <label
              htmlFor="voice-persona"
              className="block text-sm text-zinc-200 mb-2"
            >
              Live Voice Persona
            </label>
            <select
              id="voice-persona"
              value={settings.voiceName}
              onChange={(e) =>
                void updateSettings({
                  voiceName: e.target.value as PresetVoiceName,
                })
              }
              className="w-full h-10 px-3 rounded-lg bg-zinc-950 border border-white/14 text-sm text-white focus:outline-none focus:border-white/40"
            >
              {VOICE_OPTIONS.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between gap-4 pt-6">
            <div>
              <div className="text-sm text-zinc-200">Local Speech Synthesis</div>
              <div className="text-xs text-zinc-500">
                Speak text replies via browser speechSynthesis
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.localSpeechSynthesis}
              onClick={() =>
                void updateSettings({
                  localSpeechSynthesis: !settings.localSpeechSynthesis,
                })
              }
              className={`px-3.5 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                settings.localSpeechSynthesis
                  ? 'bg-white text-black border-white'
                  : 'bg-zinc-950 text-zinc-400 border-white/15 hover:text-white'
              }`}
            >
              {settings.localSpeechSynthesis ? 'Enabled' : 'Disabled'}
            </button>
          </div>
        </div>

        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm text-zinc-200">Inject Saved Memory Context</div>
            <div className="text-xs text-zinc-500">
              Include relevance-ranked entries from Memory Store when sending prompts
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.includeMemoryContext}
            onClick={() =>
              void updateSettings({
                includeMemoryContext: !settings.includeMemoryContext,
              })
            }
            className={`px-3.5 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              settings.includeMemoryContext
                ? 'bg-white text-black border-white'
                : 'bg-zinc-950 text-zinc-400 border-white/15 hover:text-white'
            }`}
          >
            {settings.includeMemoryContext ? 'Included' : 'Excluded'}
          </button>
        </div>

        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm text-zinc-200">Auto-Extract Long-Term Memory</div>
            <div className="text-xs text-zinc-500">
              Automatically extract preferences, project details, decisions, and procedures as inferred memories (skips small talk and private inputs)
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.autoExtractMemory}
            onClick={() =>
              void updateSettings({
                autoExtractMemory: !settings.autoExtractMemory,
              })
            }
            className={`px-3.5 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              settings.autoExtractMemory
                ? 'bg-white text-black border-white'
                : 'bg-zinc-950 text-zinc-400 border-white/15 hover:text-white'
            }`}
          >
            {settings.autoExtractMemory ? 'Enabled' : 'Disabled'}
          </button>
        </div>

        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm text-zinc-200">Semantic Relevance Retrieval</div>
            <div className="text-xs text-zinc-500">
              Combine semantic similarity with recency and importance scoring when selecting context
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.semanticSearchEnabled}
            onClick={() =>
              void updateSettings({
                semanticSearchEnabled: !settings.semanticSearchEnabled,
              })
            }
            className={`px-3.5 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              settings.semanticSearchEnabled
                ? 'bg-white text-black border-white'
                : 'bg-zinc-950 text-zinc-400 border-white/15 hover:text-white'
            }`}
          >
            {settings.semanticSearchEnabled ? 'Enabled' : 'Lexical Only'}
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="text-sm text-zinc-200">Episodic Auto-Memory Retention</div>
            <div className="text-xs text-zinc-500">
              Optional automatic expiration window for newly extracted episodic decisions
            </div>
          </div>
          <div className="flex gap-2">
            {[
              { days: 0, label: 'Never Expire' },
              { days: 30, label: '30 Days' },
              { days: 90, label: '90 Days' },
            ].map((opt) => (
              <button
                key={opt.days}
                type="button"
                onClick={() =>
                  void updateSettings({ memoryRetentionDays: opt.days })
                }
                className={`px-3 py-1.5 rounded-lg text-xs font-mono border transition-colors cursor-pointer ${
                  settings.memoryRetentionDays === opt.days
                    ? 'bg-white text-black border-white'
                    : 'bg-zinc-950 text-zinc-400 border-white/12 hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {capabilities?.storageCapabilities && (
          <div className="pt-2 space-y-2 text-xs font-mono text-zinc-500">
            <div>
              Active Storage: {capabilities.storageCapabilities.backendName} · Durable:{' '}
              {capabilities.storageCapabilities.durableAcrossRestarts ? 'Yes' : 'No'} · Windows Companion:{' '}
              {companionStatus?.connected
                ? `Connected (${companionStatus.capabilityCount} tools · v${companionStatus.protocolVersion ?? '1.0.0'})`
                : 'Not connected'}
            </div>
            {companionStatus && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-zinc-400">
                <span>
                  Bridge Target: {companionStatus.baseUrl} · Auth Secret:{' '}
                  {companionStatus.configured ? 'Configured on Server' : 'Unset on Server'}
                </span>
                <button
                  type="button"
                  onClick={() => void reconnectCompanion()}
                  className="px-2.5 py-1 rounded border border-white/15 text-[11px] text-zinc-300 hover:text-white cursor-pointer"
                >
                  Probe Companion
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* State Machine Diagnostics */}
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-medium text-white">
              State Machine Preview & Transition Log
            </h2>
            <p className="text-xs text-zinc-400 mt-1">
              Trigger any assistant state and return to Core to observe the 3D particle choreography.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setActiveSection('core')}
            className="px-3.5 py-1.5 rounded-lg text-xs font-medium bg-zinc-950 text-zinc-200 border border-white/15 hover:border-white/35 whitespace-nowrap shrink-0 cursor-pointer"
          >
            View Orb
          </button>
        </div>

        <div className="flex flex-wrap gap-2">
          {Object.values(AssistantState).map((st) => (
            <button
              key={st}
              type="button"
              onClick={() =>
                transitionTo(st, STATE_PROFILES[st].descriptor, true)
              }
              className={`px-3 py-1.5 rounded-lg text-xs font-mono tracking-wider border transition-colors cursor-pointer ${
                state === st
                  ? 'bg-white text-black border-white'
                  : 'bg-zinc-950 text-zinc-400 border-white/12 hover:text-white'
              }`}
            >
              {st}
            </button>
          ))}
        </div>

        {stateHistory.length > 0 && (
          <ul className="mt-4 divide-y divide-white/8 border-t border-white/10">
            {stateHistory.slice(0, 8).map((ev, idx) => (
              <li
                key={`${ev.timestamp}-${idx}`}
                className="py-2.5 flex items-center justify-between gap-4 text-xs"
              >
                <div className="font-mono text-zinc-300 truncate">
                  {ev.from} → <span className="text-white">{ev.to}</span>{' '}
                  <span className="font-sans text-zinc-500 ml-2">
                    {ev.reason}
                  </span>
                </div>
                <span className="font-mono text-zinc-500 tabular-nums shrink-0">
                  {new Date(ev.timestamp).toLocaleTimeString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
