import { useState } from 'react';
import { OctagonX, RefreshCw, RotateCcw } from 'lucide-react';
import { useAssistant } from '../context/AssistantContext';
import { SkillModuleInfo } from '../types/assistant';

const STATUS_COPY: Record<SkillModuleInfo['status'], string> = {
  configured: 'Configured',
  unconfigured: 'Not Configured (Server Key Required)',
  browser_dependent: 'Browser Dependent',
  planned: 'Disconnected (Local Companion Required)',
};

export function SkillsView() {
  const {
    capabilities,
    capabilityRegistry,
    windowsCompanionSpec,
    companionStatus,
    reconnectCompanion,
    toggleCompanionPermission,
    triggerEmergencyStop,
    resetEmergencyStop,
  } = useAssistant();
  const [reconnecting, setReconnecting] = useState(false);

  const skills = capabilities?.skills ?? [];
  const winConnected = Boolean(companionStatus?.connected);
  const estopActive = Boolean(companionStatus?.emergencyStop?.active);

  const handleReconnect = async () => {
    if (reconnecting) return;
    setReconnecting(true);
    try {
      await reconnectCompanion();
    } finally {
      setReconnecting(false);
    }
  };

  return (
    <section className="max-w-4xl mx-auto px-6 py-10">
      <header className="pb-6 border-b border-white/10">
        <h1 className="font-display text-2xl font-medium tracking-tight text-white">
          Skills & Windows Companion Registry
        </h1>
        <p className="text-sm text-zinc-400 mt-1">
          Live status of runtime modules, governed agent capabilities, and local Windows Companion execution controls.
        </p>
      </header>

      {/* Windows Companion Bridge Control Panel */}
      <div className="mt-6 p-5 rounded-xl bg-zinc-950 border border-white/15 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
              <span
                className={
                  estopActive
                    ? 'text-red-300'
                    : winConnected
                      ? 'text-white'
                      : 'text-zinc-400'
                }
              >
                {estopActive
                  ? 'EMERGENCY STOP ACTIVE'
                  : winConnected
                    ? `WINDOWS COMPANION CONNECTED (${companionStatus?.capabilityCount ?? 0} TOOLS)`
                    : 'WINDOWS COMPANION DISCONNECTED'}
              </span>
              {companionStatus?.protocolVersion && (
                <span className="text-zinc-500">
                  · v{companionStatus.protocolVersion}
                </span>
              )}
              {companionStatus?.machineName && (
                <span className="text-zinc-500">
                  · {companionStatus.machineName} ({companionStatus.platform})
                </span>
              )}
            </div>
            <p className="text-xs text-zinc-400 mt-1.5 leading-relaxed">
              {winConnected
                ? `Authenticated loopback bridge active at ${companionStatus?.baseUrl}. Authorized folders: ${Object.keys(companionStatus?.authorizedFolders ?? {}).join(', ') || 'Desktop, Documents, Downloads'}.`
                : companionStatus?.lastError ||
                  'Run windows-companion on your Windows 11 laptop and set WINDOWS_COMPANION_SECRET in your local PROJECT X .env.'}
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={reconnecting}
              onClick={() => void handleReconnect()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-zinc-900 text-zinc-200 border border-white/15 hover:border-white/35 disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${reconnecting ? 'animate-spin' : ''}`}
              />
              <span>{reconnecting ? 'Probing...' : 'Reconnect'}</span>
            </button>

            {winConnected && !estopActive && (
              <button
                type="button"
                onClick={() => void triggerEmergencyStop('Triggered from Skills panel')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-red-400/40 text-red-300 hover:bg-red-500/15 cursor-pointer"
              >
                <OctagonX className="w-3.5 h-3.5" />
                <span>Emergency Stop</span>
              </button>
            )}

            {winConnected && estopActive && (
              <button
                type="button"
                onClick={() => void resetEmergencyStop()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white text-black hover:bg-zinc-200 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset Emergency Stop</span>
              </button>
            )}
          </div>
        </div>

        {/* Per-tool Windows Companion permission switches */}
        {winConnected && (companionStatus?.capabilities?.length ?? 0) > 0 && (
          <div className="pt-4 border-t border-white/10">
            <div className="text-xs font-medium text-zinc-300 mb-3">
              Windows Capability Permissions & Confirmation Gates
            </div>
            <ul className="divide-y divide-white/10 border border-white/10 rounded-lg px-4">
              {companionStatus!.capabilities.map((wcap) => (
                <li
                  key={wcap.name}
                  className="py-3 flex flex-col md:flex-row md:items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                      <span className="text-white">{wcap.name}</span>
                      <span className="text-zinc-500">· {wcap.permission}</span>
                      <span className="text-zinc-500">· {wcap.riskLevel} risk</span>
                    </div>
                    <p className="text-xs text-zinc-400 mt-0.5">{wcap.description}</p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() =>
                        void toggleCompanionPermission(wcap.name, {
                          requireConfirmation: !wcap.requireConfirmation,
                        })
                      }
                      className={`px-2.5 py-1 rounded border text-[11px] font-mono transition-colors cursor-pointer ${
                        wcap.requireConfirmation
                          ? 'border-white/40 text-white bg-white/10'
                          : 'border-white/12 text-zinc-400 hover:text-white'
                      }`}
                    >
                      {wcap.requireConfirmation ? 'Confirm: Required' : 'Confirm: Auto'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void toggleCompanionPermission(wcap.name, {
                          enabled: !wcap.enabled,
                        })
                      }
                      className={`px-2.5 py-1 rounded border text-[11px] font-mono transition-colors cursor-pointer ${
                        wcap.enabled
                          ? 'bg-white text-black border-white'
                          : 'bg-zinc-950 text-zinc-500 border-white/12 hover:text-white'
                      }`}
                    >
                      {wcap.enabled ? 'Enabled' : 'Disabled'}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {!capabilities ? (
        <div className="py-12 text-sm text-zinc-400">
          Inspecting server capabilities...
        </div>
      ) : (
        <>
          <ul className="mt-4 divide-y divide-white/10">
            {skills.map((skill) => (
              <li
                key={skill.id}
                className="py-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-xs text-zinc-500 mb-1">
                    <span className="capitalize">{skill.category}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono text-zinc-400">
                      {skill.modelOrEngine}
                    </span>
                  </div>
                  <h2 className="text-sm font-medium text-white">
                    {skill.name}
                  </h2>
                  <p className="text-sm text-zinc-400 mt-1 max-w-2xl">
                    {skill.description}
                  </p>
                </div>

                <div className="shrink-0 text-xs font-mono">
                  <span
                    className={
                      skill.status === 'configured'
                        ? 'text-white'
                        : skill.status === 'unconfigured'
                          ? 'text-red-300'
                          : 'text-zinc-400'
                    }
                  >
                    {STATUS_COPY[skill.status]}
                  </span>
                </div>
              </li>
            ))}
          </ul>

          {capabilityRegistry.length > 0 && (
            <div className="mt-8 pt-6 border-t border-white/10">
              <h2 className="text-sm font-medium text-white mb-3">
                Registered Agent Capabilities ({capabilityRegistry.length})
              </h2>
              <ul className="divide-y divide-white/10 border border-white/10 rounded-xl px-4">
                {capabilityRegistry.map((cap) => (
                  <li
                    key={cap.name}
                    className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                        <span className="text-white">{cap.name}</span>
                        <span className="text-zinc-500">· {cap.category}</span>
                        <span className="text-zinc-500">· {cap.riskLevel} risk</span>
                        {cap.requiresExplicitApproval && (
                          <span className="text-zinc-300">· approval gated</span>
                        )}
                      </div>
                      <p className="text-xs text-zinc-400 mt-1">
                        {cap.description}
                      </p>
                    </div>
                    <span
                      className={`text-xs font-mono shrink-0 ${
                        cap.availability === 'available'
                          ? 'text-white'
                          : 'text-zinc-500'
                      }`}
                    >
                      {cap.availability}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {windowsCompanionSpec && (
            <div className="mt-6 pt-6 border-t border-white/10 text-xs text-zinc-400 space-y-1.5">
              <div className="font-mono text-zinc-300">
                Windows Companion Interface ({windowsCompanionSpec.protocolVersion}) ·{' '}
                {windowsCompanionSpec.status}
              </div>
              <div className="text-zinc-500">
                {windowsCompanionSpec.safetyBoundary}
              </div>
            </div>
          )}

          {capabilities.storageCapabilities && (
            <div className="mt-4 pt-4 border-t border-white/10 text-xs text-zinc-400 space-y-1">
              <div className="font-mono text-zinc-300">
                Active Local Persistence: {capabilities.storageCapabilities.backendName}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
