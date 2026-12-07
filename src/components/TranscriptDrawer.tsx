import { useEffect, useRef } from 'react';
import { Trash2, X } from 'lucide-react';
import { useAssistant } from '../context/AssistantContext';

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

export function TranscriptDrawer() {
  const {
    transcriptOpen,
    setTranscriptOpen,
    transcript,
    interimTranscript,
    streamingEntryId,
    clearTranscript,
    workingMemory,
    lastContextBudget,
  } = useAssistant();

  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (scrollRef.current && transcriptOpen) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [transcript, interimTranscript, transcriptOpen]);

  return (
    <aside
      aria-label="Conversation transcript"
      className={`fixed top-16 right-0 bottom-0 z-30 w-[min(440px,100vw)] bg-[#060608]/96 border-l border-white/12 flex flex-col transition-transform duration-200 ease-out ${
        transcriptOpen ? 'translate-x-0' : 'translate-x-full pointer-events-none'
      }`}
    >
      <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h2 className="font-display text-sm font-medium tracking-wide text-white">
            Conversation Transcript
          </h2>
          <p className="text-xs text-zinc-500 mt-0.5 tabular-nums truncate">
            {transcript.length} {transcript.length === 1 ? 'entry' : 'entries'}
            {lastContextBudget ? ` · ${lastContextBudget.usedTokens}/${lastContextBudget.maxContextTokens} ctx tok` : ''}
          </p>
          {workingMemory?.currentObjective && (
            <p className="text-[11px] font-mono text-zinc-400 mt-1 truncate">
              Objective · {workingMemory.currentObjective}
            </p>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {transcript.length > 0 && (
            <button
              type="button"
              onClick={clearTranscript}
              aria-label="Clear transcript"
              className="p-2 rounded-lg text-zinc-400 hover:text-white hover:bg-white/8 transition-colors cursor-pointer"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setTranscriptOpen(false)}
            aria-label="Close transcript"
            className="p-2 rounded-lg text-zinc-400 hover:text-white hover:bg-white/8 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div ref={scrollRef} className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
        {transcript.length === 0 && !interimTranscript && (
          <div className="py-12 text-center">
            <p className="text-sm text-zinc-400">No transcript entries yet.</p>
            <p className="text-xs text-zinc-600 mt-1.5 leading-relaxed">
              Submit a command below, upload an audio file, or start a live microphone stream.
            </p>
          </div>
        )}

        {transcript.map((entry) => {
          const roleLabel =
            entry.role === 'user'
              ? 'You'
              : entry.role === 'assistant'
                ? 'OPHION'
                : 'System';
          const isActivelyStreaming = streamingEntryId === entry.id;

          return (
            <div
              key={entry.id}
              className="pb-4 border-b border-white/8 last:border-b-0"
            >
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500 font-mono tabular-nums mb-1.5">
                <span
                  className={
                    entry.role === 'assistant'
                      ? 'text-white font-medium'
                      : entry.role === 'system'
                        ? 'text-red-300 font-medium'
                        : 'text-zinc-300 font-medium'
                  }
                >
                  {roleLabel}
                </span>
                <span aria-hidden="true">·</span>
                <span>{formatTime(entry.timestamp)}</span>
                {entry.model && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      {entry.provider ? `${entry.provider}/` : ''}
                      {entry.model}
                    </span>
                  </>
                )}
                {typeof entry.latencyMs === 'number' && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{entry.latencyMs} ms</span>
                  </>
                )}
                {entry.usage && entry.usage.totalTokens > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{entry.usage.totalTokens} tok</span>
                  </>
                )}
                {entry.fallbackUsed && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-zinc-300">
                      Fallback from {entry.fallbackFrom}
                    </span>
                  </>
                )}
                {entry.cancelled && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-zinc-400">Cancelled</span>
                  </>
                )}
              </div>

              {entry.toolsUsed && entry.toolsUsed.length > 0 && (
                <div className="text-[11px] font-mono text-zinc-400 mb-1.5">
                  Tools · {Array.from(new Set(entry.toolsUsed)).join(', ')}
                </div>
              )}

              {entry.agentRun && (
                <div className="mb-2 px-3 py-2 rounded-lg bg-zinc-950 border border-white/10 text-[11px] space-y-1">
                  <div className="flex items-center justify-between font-mono text-zinc-300">
                    <span>Agent Run · {entry.agentRun.state}</span>
                    <span>
                      {entry.agentRun.plan.filter((s) => s.status === 'verified').length}/
                      {entry.agentRun.plan.length} verified
                    </span>
                  </div>
                  {entry.agentRun.artifacts
                    .filter((a) => a.downloadUrl)
                    .map((art) => (
                      <div key={art.id} className="pt-1">
                        <a
                          href={art.downloadUrl}
                          download={art.label}
                          className="inline-flex items-center gap-1.5 text-white underline underline-offset-4 hover:text-zinc-300"
                        >
                          Download {art.label}
                        </a>
                      </div>
                    ))}
                </div>
              )}

              <p className="text-sm text-zinc-200 leading-relaxed whitespace-pre-wrap break-words">
                {entry.content}
                {entry.sources?.map((source) => (
                  <a key={source.url} href={source.url} target="_blank" rel="noopener noreferrer"
                    className="block break-words text-sm text-sky-200 underline">
                    {source.title}
                  </a>
                ))}
                {isActivelyStreaming && (
                  <span className="inline-block w-1.5 h-3.5 ml-1 align-middle bg-white/80 opacity-80" />
                )}
              </p>
            </div>
          );
        })}

        {interimTranscript && (
          <div className="pt-2 border-t border-white/10">
            <div className="text-[11px] font-mono text-zinc-400 mb-1">
              Live Input · Streaming
            </div>
            <p className="text-sm text-zinc-300 italic leading-relaxed">
              {interimTranscript}
            </p>
          </div>
        )}
      </div>
    </aside>
  );
}
