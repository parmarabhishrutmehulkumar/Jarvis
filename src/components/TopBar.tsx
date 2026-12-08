import { Mic, MicOff, OctagonX, PanelRight } from 'lucide-react';
import { useAssistant } from '../context/AssistantContext';
import { NavSection } from '../types/assistant';

const NAV_ITEMS: Array<{ id: NavSection; label: string }> = [
  { id: 'core', label: 'Core' },
  { id: 'commands', label: 'Commands' },
  { id: 'memory', label: 'Memory' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'skills', label: 'Skills' },
  { id: 'settings', label: 'Settings' },
];

export function TopBar() {
  const {
    activeSection,
    setActiveSection,
    transcriptOpen,
    setTranscriptOpen,
    transcript,
    companionStatus,
    triggerEmergencyStop,
    lifecycleSnapshot,
    sendLifecycleCommand,
    micActive,
  } = useAssistant();

  const estopActive = Boolean(companionStatus?.emergencyStop?.active);
  const winConnected = Boolean(companionStatus?.connected);
  const isMuted = Boolean(lifecycleSnapshot?.muted);
  const isPaused = Boolean(lifecycleSnapshot?.paused);

  return (
    <header className="fixed top-0 left-0 right-0 z-40 h-16 px-6 md:px-10 flex items-center justify-between gap-6 bg-black/88 border-b border-white/10">
      {/* Zone 1: Single-line wordmark */}
      <button
        type="button"
        onClick={() => setActiveSection('core')}
        className="font-display text-sm md:text-base font-medium tracking-[0.22em] text-white whitespace-nowrap shrink-0 hover:text-zinc-200 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/50"
      >
        OPHION
      </button>

      {/* Zone 2: Clean single-line navigation links */}
      <nav
        aria-label="Primary sections"
        className="flex items-center gap-5 md:gap-8 overflow-x-auto"
      >
        {NAV_ITEMS.map((item) => {
          const active = activeSection === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveSection(item.id)}
              className={`relative py-1 text-xs md:text-sm font-medium tracking-wide whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/50 ${
                active ? 'text-white' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              {item.label}
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute left-0 right-0 -bottom-[1px] h-[1px] bg-white"
                />
              )}
            </button>
          );
        })}
      </nav>

      {/* Zone 3: Lifecycle Mic, Companion status + Transcript toggle */}
      <div className="flex items-center gap-3 shrink-0">
        {lifecycleSnapshot && (
          <button
            type="button"
            onClick={() => void sendLifecycleCommand(isMuted ? 'unmute' : 'mute')}
            title={`Mic Owner: ${lifecycleSnapshot.micOwner} · Wake Phrase: "${lifecycleSnapshot.config.wakePhrase}" (click to ${isMuted ? 'unmute' : 'mute'})`}
            className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-mono border border-white/12 text-zinc-400 hover:text-white hover:border-white/30 transition-colors cursor-pointer"
          >
            {isMuted ? (
              <MicOff className="w-3 h-3 text-zinc-500" aria-hidden="true" />
            ) : (
              <Mic className={`w-3 h-3 ${micActive ? 'text-white' : 'text-zinc-300'}`} aria-hidden="true" />
            )}
            <span>
              {isMuted
                ? 'MIC · MUTED'
                : micActive
                  ? 'MIC · LIVE'
                  : isPaused
                    ? 'WAKE · PAUSED'
                    : lifecycleSnapshot.config.wakeWordEnabled
                      ? 'WAKE · READY'
                      : 'WAKE · OFF'}
            </span>
          </button>
        )}

        {companionStatus && (
          <button
            type="button"
            onClick={() => setActiveSection('skills')}
            title={
              winConnected
                ? `Windows Companion connected (${companionStatus.capabilityCount} tools)`
                : companionStatus.lastError || 'Windows Companion offline'
            }
            className="hidden sm:inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[11px] font-mono border border-white/12 text-zinc-400 hover:text-white hover:border-white/30 transition-colors cursor-pointer"
          >
            <span
              aria-hidden="true"
              className={`w-1.5 h-1.5 rounded-full ${
                estopActive
                  ? 'bg-red-400'
                  : winConnected
                    ? 'bg-white'
                    : 'bg-zinc-600'
              }`}
            />
            <span>
              {estopActive
                ? 'PC · HALTED'
                : winConnected
                  ? 'PC · ONLINE'
                  : 'PC · OFFLINE'}
            </span>
          </button>
        )}

        {winConnected && !estopActive && (
          <button
            type="button"
            onClick={() => void triggerEmergencyStop('Top bar emergency stop')}
            title="Emergency Stop Windows Companion"
            className="inline-flex items-center gap-1.5 px-2.5 py-2 rounded-lg text-[11px] font-mono border border-red-400/35 text-red-300 hover:bg-red-500/15 transition-colors cursor-pointer"
          >
            <OctagonX className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden md:inline">STOP</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => setTranscriptOpen(!transcriptOpen)}
          aria-expanded={transcriptOpen}
          className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-medium tracking-wide whitespace-nowrap shrink-0 border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/50 ${
            transcriptOpen
              ? 'bg-white text-black border-white'
              : 'bg-zinc-950 text-zinc-200 border-white/15 hover:border-white/35 hover:text-white'
          }`}
        >
          <PanelRight className="w-3.5 h-3.5" aria-hidden="true" />
          <span className="tabular-nums">
            {transcript.length > 0 ? `Transcript · ${transcript.length}` : 'Transcript'}
          </span>
        </button>
      </div>
    </header>
  );
}
