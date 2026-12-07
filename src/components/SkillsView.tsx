import { useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  OctagonX,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import { useAssistant } from '../context/AssistantContext';
import { WindowsFolderAccess } from './WindowsFolderAccess';
import {
  DynamicSkillLifecycleState,
  SkillModuleInfo,
} from '../types/assistant';

const STATUS_COPY: Record<SkillModuleInfo['status'], string> = {
  configured: 'Configured',
  unconfigured: 'Not Configured (Server Key Required)',
  browser_dependent: 'Browser Dependent',
  planned: 'Disconnected (Local Companion Required)',
};

const SKILL_STATE_STYLE: Record<DynamicSkillLifecycleState, string> = {
  PROPOSED: 'text-zinc-400 border-white/15',
  GENERATED: 'text-zinc-300 border-white/20',
  VALIDATING: 'text-zinc-200 border-white/25',
  TESTING: 'text-zinc-200 border-white/25',
  AWAITING_APPROVAL: 'text-white border-white/50 bg-white/10',
  APPROVED: 'text-zinc-200 border-white/30',
  ACTIVE: 'text-white border-white/35',
  FAILED: 'text-red-300 border-red-400/35',
  REJECTED: 'text-zinc-500 border-white/15',
  DISABLED: 'text-zinc-400 border-white/15',
  REVOKED: 'text-red-300 border-red-400/30',
};

export function SkillsView() {
  const {
    capabilities,
    capabilityRegistry,
    windowsCompanionSpec,
    dynamicSkills,
    capabilityGaps,
    skillSandboxStatus,
    skillEvents,
    composeSkillOrWorkflow,
    approveDynamicSkillAction,
    rejectDynamicSkillAction,
    toggleDynamicSkillAction,
    revokeDynamicSkillAction,
    rollbackDynamicSkillAction,
    revalidateDynamicSkillAction,
    repairDynamicSkillAction,
    verifySandboxAction,
    companionStatus,
    companionPolicy,
    companionEnvironment,
    refreshCompanionEnvironment,
    updateCompanionPolicy,
    reconnectCompanion,
    toggleCompanionPermission,
    triggerEmergencyStop,
    resetEmergencyStop,
  } = useAssistant();
  const [reconnecting, setReconnecting] = useState(false);
  const [refreshingEnv, setRefreshingEnv] = useState(false);
  const [composeObjective, setComposeObjective] = useState('');
  const [composeName, setComposeName] = useState('');
  const [preferWorkflow, setPreferWorkflow] = useState(true);
  const [composing, setComposing] = useState(false);
  const [composeError, setComposeError] = useState<string | null>(null);
  const [expandedSkillIds, setExpandedSkillIds] = useState<Record<string, boolean>>({});

  const skills = capabilities?.skills ?? [];
  const winConnected = Boolean(companionStatus?.connected);
  const estopActive = Boolean(companionStatus?.emergencyStop?.active);

  const toggleExpanded = (id: string) => {
    setExpandedSkillIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleCompose = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!composeObjective.trim() || composing) return;
    setComposing(true);
    setComposeError(null);
    try {
      await composeSkillOrWorkflow({
        objective: composeObjective.trim(),
        name: composeName.trim() || undefined,
        preferWorkflow,
      });
      setComposeObjective('');
      setComposeName('');
    } catch (err) {
      setComposeError(err instanceof Error ? err.message : 'Composition failed.');
    } finally {
      setComposing(false);
    }
  };

  const handleRefreshEnv = async () => {
    if (refreshingEnv) return;
    setRefreshingEnv(true);
    try {
      await refreshCompanionEnvironment();
    } finally {
      setRefreshingEnv(false);
    }
  };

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
                  'Run windows-companion on your Windows 11 laptop and set WINDOWS_COMPANION_SECRET in your local OPHION .env.'}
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

        {/* Live Environment Awareness & Privacy Policy Controls */}
        {winConnected && (
          <div className="pt-4 border-t border-white/10 grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="p-3.5 rounded-lg border border-white/10 bg-black/50 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-zinc-200">
                  Environment Observation
                </span>
                <button
                  type="button"
                  disabled={refreshingEnv}
                  onClick={() => void handleRefreshEnv()}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-white/15 text-[11px] font-mono text-zinc-300 hover:text-white cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${refreshingEnv ? 'animate-spin' : ''}`} />
                  <span>Observe</span>
                </button>
              </div>
              {companionEnvironment ? (
                <div className="text-xs text-zinc-400 space-y-1 font-mono">
                  <div className="truncate text-zinc-200">
                    Active: {companionEnvironment.activeWindow?.title || 'None'}{' '}
                    {companionEnvironment.activeWindow?.processName
                      ? `(${companionEnvironment.activeWindow.processName})`
                      : ''}
                  </div>
                  <div>
                    Open windows: {companionEnvironment.openWindows.length} · UI elements:{' '}
                    {companionEnvironment.interactiveElements.length}
                  </div>
                  {companionEnvironment.detectedWorkspaces &&
                    companionEnvironment.detectedWorkspaces.length > 0 && (
                      <div className="truncate text-zinc-500">
                        Projects:{' '}
                        {companionEnvironment.detectedWorkspaces
                          .map((w) => w.name)
                          .slice(0, 5)
                          .join(', ')}
                      </div>
                    )}
                </div>
              ) : (
                <div className="text-xs text-zinc-500">
                  Click Observe to read active window & UI Automation tree.
                </div>
              )}
            </div>

            {companionPolicy && (
              <div className="p-3.5 rounded-lg border border-white/10 bg-black/50 space-y-2.5">
                <div className="text-xs font-medium text-zinc-200">
                  Privacy & Automation Policy
                </div>
                <div className="grid grid-cols-1 gap-1.5 text-xs">
                  {(
                    [
                      {
                        key: 'allowScreenCapture',
                        label: 'On-Demand Screen Capture',
                      },
                      {
                        key: 'allowCloudVisualDisclosure',
                        label: 'Cloud Visual Disclosure (Gemini Vision)',
                      },
                      {
                        key: 'allowGuiAutomation',
                        label: 'Windows GUI Automation (UIA)',
                      },
                      {
                        key: 'allowBrowserAutomation',
                        label: 'Playwright Browser Control',
                      },
                      {
                        key: 'allowDevWorkspaceWrite',
                        label: 'Dev Workspace Safe Presets',
                      },
                    ] as const
                  ).map((item) => {
                    const active = Boolean(companionPolicy[item.key]);
                    return (
                      <div
                        key={item.key}
                        className="flex items-center justify-between gap-2"
                      >
                        <span className="text-zinc-400">{item.label}</span>
                        <button
                          type="button"
                          onClick={() =>
                            void updateCompanionPolicy({ [item.key]: !active })
                          }
                          className={`px-2 py-0.5 rounded border text-[11px] font-mono cursor-pointer transition-colors ${
                            active
                              ? 'bg-white text-black border-white'
                              : 'bg-zinc-950 text-zinc-500 border-white/15 hover:text-white'
                          }`}
                        >
                          {active ? 'Enabled' : 'Disabled'}
                        </button>
                      </div>
                    );
                  })}
                </div>
                {companionPolicy.blockedApps.length > 0 && (
                  <div className="text-[11px] font-mono text-zinc-500 pt-1 border-t border-white/10 truncate">
                    Protected apps: {companionPolicy.blockedApps.slice(0, 6).join(', ')}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {winConnected && <WindowsFolderAccess />}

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

          {/* Dynamic Skill & Workflow Acquisition (Phase 8) */}
          <div className="mt-8 pt-6 border-t border-white/10 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-medium text-white">
                  Dynamic Skill & Workflow Acquisition ({dynamicSkills.length})
                </h2>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Compose registered capabilities into reusable workflows or stage validated skills gated by SHA-256 approval hashes.
                </p>
              </div>
              {skillSandboxStatus && (
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <div className="text-[11px] font-mono px-2.5 py-1 rounded border border-white/15 bg-zinc-950 text-zinc-300">
                    {skillSandboxStatus.osSandboxAvailable
                      ? `OS Sandbox Attested (${skillSandboxStatus.isolationMechanism ?? skillSandboxStatus.environment})`
                      : 'Workflow Isolation Active · Executable Code Blocked (No Verified OS Sandbox)'}
                  </div>
                  <button
                    type="button"
                    onClick={() => void verifySandboxAction()}
                    className="px-2.5 py-1 rounded border border-white/15 text-[11px] font-mono text-zinc-300 hover:text-white cursor-pointer"
                  >
                    Verify Attestation
                  </button>
                </div>
              )}
            </div>

            {skillSandboxStatus && !skillSandboxStatus.osSandboxAvailable && (
              <div className="p-3.5 rounded-lg border border-white/12 bg-zinc-950 text-xs text-zinc-400 flex items-start gap-2.5">
                <ShieldCheck className="w-4 h-4 text-zinc-300 shrink-0 mt-0.5" />
                <div>
                  <span className="text-zinc-200 font-medium">Sandbox Boundary:</span>{' '}
                  {skillSandboxStatus.reason}
                  {skillSandboxStatus.verificationMethod && (
                    <span className="block text-[11px] font-mono text-zinc-500 mt-1">
                      Verification: {skillSandboxStatus.verificationMethod}
                    </span>
                  )}
                </div>
              </div>
            )}

            <form
              onSubmit={(e) => void handleCompose(e)}
              className="p-4 rounded-xl bg-zinc-950 border border-white/12 space-y-3"
            >
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="md:col-span-2">
                  <label
                    htmlFor="skill-compose-objective"
                    className="block text-[11px] font-mono text-zinc-400 mb-1"
                  >
                    Workflow or Skill Objective
                  </label>
                  <input
                    id="skill-compose-objective"
                    type="text"
                    value={composeObjective}
                    onChange={(e) => setComposeObjective(e.target.value)}
                    placeholder="e.g., Research quarterly AI pricing trends and export a markdown brief and note"
                    className="w-full h-9 px-3 rounded-lg bg-black border border-white/15 text-xs text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/40"
                  />
                </div>
                <div>
                  <label
                    htmlFor="skill-compose-name"
                    className="block text-[11px] font-mono text-zinc-400 mb-1"
                  >
                    Optional Name
                  </label>
                  <input
                    id="skill-compose-name"
                    type="text"
                    value={composeName}
                    onChange={(e) => setComposeName(e.target.value)}
                    placeholder="AI Pricing Brief"
                    className="w-full h-9 px-3 rounded-lg bg-black border border-white/15 text-xs text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/40"
                  />
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <label className="inline-flex items-center gap-2 text-xs text-zinc-400 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={preferWorkflow}
                    onChange={(e) => setPreferWorkflow(e.target.checked)}
                    className="accent-white"
                  />
                  <span>Prefer declarative workflow composition (recommended)</span>
                </label>

                <button
                  type="submit"
                  disabled={!composeObjective.trim() || composing}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-white text-black text-xs font-medium hover:bg-zinc-200 disabled:bg-zinc-800 disabled:text-zinc-500 cursor-pointer disabled:cursor-not-allowed"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{composing ? 'Composing & Validating...' : 'Compose & Stage'}</span>
                </button>
              </div>
              {composeError && (
                <p className="text-xs text-red-300 font-mono">{composeError}</p>
              )}
            </form>

            {dynamicSkills.length === 0 ? (
              <div className="py-8 text-center border border-dashed border-white/10 rounded-xl text-xs text-zinc-500">
                No dynamic skills or workflows staged yet. Compose a workflow above or ask the agent to automate a multi-step routine.
              </div>
            ) : (
              <ul className="space-y-3">
                {dynamicSkills.map((skill) => {
                  const expanded = Boolean(expandedSkillIds[skill.id]);
                  const hashValid =
                    Boolean(skill.approvedVersionHash) &&
                    skill.approvedVersionHash === skill.contentHash;
                  return (
                    <li
                      key={skill.id}
                      className="p-4 rounded-xl bg-zinc-950 border border-white/12 space-y-3"
                    >
                      <div className="flex flex-col md:flex-row md:items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
                            <span
                              className={`px-2 py-0.5 rounded border ${SKILL_STATE_STYLE[skill.status]}`}
                            >
                              {skill.status}
                            </span>
                            <span className="text-white">{skill.skillId}</span>
                            <span className="text-zinc-500">v{skill.version}</span>
                            <span className="text-zinc-500">
                              · {skill.manifest.implementationType}
                            </span>
                            <span className="text-zinc-500">
                              · hash {skill.contentHash.slice(0, 10)}
                              {hashValid ? ' (approved)' : ''}
                            </span>
                            <span className="text-zinc-500">
                              · {skill.usageCount} run(s)
                            </span>
                          </div>
                          <h3 className="text-sm font-medium text-white mt-1.5">
                            {skill.manifest.name}
                          </h3>
                          <p className="text-xs text-zinc-400 mt-0.5">
                            {skill.manifest.description}
                          </p>
                          {skill.manifest.requiredPermissions.length > 0 && (
                            <div className="text-[11px] font-mono text-zinc-500 mt-1">
                              Permissions: {skill.manifest.requiredPermissions.join(', ')}
                            </div>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {skill.status === 'AWAITING_APPROVAL' && (
                            <>
                              <button
                                type="button"
                                onClick={() =>
                                  void approveDynamicSkillAction(
                                    skill.id,
                                    skill.pendingResumeRunId ?? undefined,
                                  )
                                }
                                className="px-2.5 py-1 rounded bg-white text-black text-xs font-medium hover:bg-zinc-200 cursor-pointer"
                              >
                                Approve & Activate
                              </button>
                              <button
                                type="button"
                                onClick={() => void rejectDynamicSkillAction(skill.id)}
                                className="px-2.5 py-1 rounded border border-white/20 text-xs text-zinc-300 hover:text-white cursor-pointer"
                              >
                                Reject
                              </button>
                            </>
                          )}
                          {skill.status === 'ACTIVE' && (
                            <button
                              type="button"
                              onClick={() => void toggleDynamicSkillAction(skill.id, false)}
                              className="px-2.5 py-1 rounded border border-white/20 text-xs text-zinc-300 hover:text-white cursor-pointer"
                            >
                              Disable
                            </button>
                          )}
                          {skill.status === 'DISABLED' && hashValid && (
                            <button
                              type="button"
                              onClick={() => void toggleDynamicSkillAction(skill.id, true)}
                              className="px-2.5 py-1 rounded bg-white text-black text-xs font-medium hover:bg-zinc-200 cursor-pointer"
                            >
                              Enable
                            </button>
                          )}
                          {skill.status !== 'REVOKED' && (
                            <>
                              {skill.implementation.type === 'declarative_workflow' &&
                                (skill.status === 'FAILED' ||
                                  skill.status === 'DISABLED' ||
                                  skill.status === 'ACTIVE') && (
                                  <button
                                    type="button"
                                    onClick={() => void repairDynamicSkillAction(skill.id)}
                                    className="px-2.5 py-1 rounded border border-white/25 text-xs text-zinc-200 hover:bg-white/10 cursor-pointer"
                                  >
                                    Propose Repair
                                  </button>
                                )}
                              <button
                                type="button"
                                onClick={() => void revalidateDynamicSkillAction(skill.id)}
                                className="px-2.5 py-1 rounded border border-white/15 text-xs text-zinc-400 hover:text-white cursor-pointer"
                              >
                                Re-validate
                              </button>
                              <button
                                type="button"
                                onClick={() => void revokeDynamicSkillAction(skill.id)}
                                className="px-2.5 py-1 rounded border border-red-400/35 text-xs text-red-300 hover:bg-red-500/15 cursor-pointer"
                              >
                                Revoke
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => toggleExpanded(skill.id)}
                            aria-label={`Inspect ${skill.skillId}`}
                            className="p-1.5 rounded border border-white/15 text-zinc-400 hover:text-white cursor-pointer"
                          >
                            {expanded ? (
                              <ChevronUp className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </div>
                      </div>

                      {skill.testEvidence && (
                        <div className="text-[11px] font-mono text-zinc-400 pt-2 border-t border-white/10">
                          Sandbox [{skill.testEvidence.sandboxStatus}]:{' '}
                          {skill.testEvidence.summary}
                        </div>
                      )}

                      {expanded && (
                        <div className="pt-3 border-t border-white/10 space-y-3 text-xs">
                          <div>
                            <div className="text-[11px] font-mono text-zinc-400 mb-1">
                              {skill.implementation.type === 'declarative_workflow'
                                ? 'Workflow Definition Preview'
                                : `Generated Source (${skill.implementation.language})`}
                            </div>
                            <pre className="p-3 rounded-lg bg-black border border-white/10 text-[11px] font-mono text-zinc-300 overflow-x-auto max-h-56">
                              {skill.implementation.type === 'declarative_workflow'
                                ? skill.implementation.sourceCodePreview
                                : skill.implementation.sourceCode}
                            </pre>
                          </div>

                          {skill.validationReport && (
                            <div>
                              <div className="text-[11px] font-mono text-zinc-400 mb-1">
                                Validation Checks ({skill.validationReport.valid ? 'Passed' : 'Failed'})
                              </div>
                              <ul className="space-y-1">
                                {skill.validationReport.checks.map((chk) => (
                                  <li
                                    key={chk.name}
                                    className={`text-[11px] font-mono ${
                                      chk.passed ? 'text-zinc-400' : 'text-red-300'
                                    }`}
                                  >
                                    [{chk.passed ? 'PASS' : 'FAIL'}] {chk.name}: {chk.detail}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {skill.versions.length > 1 && (
                            <div>
                              <div className="text-[11px] font-mono text-zinc-400 mb-1">
                                Version History & Rollback
                              </div>
                              <ul className="space-y-1">
                                {skill.versions.map((ver) => (
                                  <li
                                    key={`${ver.version}-${ver.contentHash}`}
                                    className="flex items-center justify-between gap-2 text-[11px] font-mono text-zinc-400"
                                  >
                                    <span>
                                      v{ver.version} · {ver.contentHash.slice(0, 10)} · {ver.changeNote}
                                    </span>
                                    {ver.version !== skill.version && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void rollbackDynamicSkillAction(skill.id, ver.version)
                                        }
                                        className="px-2 py-0.5 rounded border border-white/15 text-zinc-300 hover:text-white cursor-pointer"
                                      >
                                        Rollback
                                      </button>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {capabilityGaps.length > 0 && (
              <div className="pt-4 border-t border-white/10 space-y-2">
                <div className="text-xs font-medium text-zinc-300">
                  Recent Capability Gap Analyses ({capabilityGaps.length})
                </div>
                <ul className="divide-y divide-white/10 border border-white/10 rounded-xl px-4 bg-zinc-950/60">
                  {capabilityGaps.slice(0, 6).map((gap) => (
                    <li key={gap.id} className="py-2.5 text-xs space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                        <span className="text-white">{gap.category}</span>
                        <span className="text-zinc-500">· {gap.recommendedAction}</span>
                        {gap.proposedSkillId && (
                          <span className="text-zinc-400">· {gap.proposedSkillId}</span>
                        )}
                      </div>
                      <p className="text-zinc-300">{gap.summary}</p>
                      <p className="text-[11px] text-zinc-500 truncate">{gap.objective}</p>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {skillEvents.length > 0 && (
              <div className="pt-3 border-t border-white/10 space-y-1.5">
                <div className="text-[11px] font-mono text-zinc-400">
                  Live Skill Lifecycle Events (SSE)
                </div>
                <ul className="space-y-1 text-[11px] font-mono text-zinc-500">
                  {skillEvents.slice(0, 5).map((ev, idx) => (
                    <li key={`${ev.timestamp}-${idx}`} className="truncate">
                      [{new Date(ev.timestamp).toLocaleTimeString()}] {ev.type}
                      {ev.skillId ? ` (${ev.skillId})` : ''}: {ev.detail}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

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
