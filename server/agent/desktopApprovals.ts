import { getAgentRun, listAgentRuns, listDynamicSkills } from '../storage.ts';
import { defaultCompanionClient } from '../companion/client.ts';
import { defaultCapabilityRegistry } from './registry.ts';
import { approveDynamicSkill, rejectDynamicSkill } from '../skills/manager.ts';
import type { DynamicSkillRecord } from '../skills/types.ts';
import { approveAgentRun, rejectAgentRun } from './orchestrator.ts';
import { approvalExpiresAt, approvalKey, ApprovalConflict } from './approval.ts';
import type { AgentExecutionRun } from './types.ts';
import { describeFileSelection } from '../context/filesystemEvidence.ts';

function skillActions(skill: DynamicSkillRecord) {
  return skill.implementation.type === 'declarative_workflow'
    ? skill.implementation.steps.map((step) => `${step.capabilityName} ${JSON.stringify(step.argsTemplate)}`)
    : [skill.manifest.description];
}

function agentItem(run: AgentExecutionRun, linkedSkill?: DynamicSkillRecord) {
  const pending = run.pendingApproval!;
  const step = run.plan.find((entry) => entry.stepId === pending.stepId);
  const capability = defaultCapabilityRegistry.get(pending.toolName);
  const selectedFile = typeof pending.args.reference === 'string' && pending.toolName.startsWith('win_')
    ? describeFileSelection(run.sessionId, pending.args) : undefined;
  return {
    kind: 'agent' as const, id: run.id, key: approvalKey([run.id, pending]), expiresAt: approvalExpiresAt(pending.requestedAt),
    title: run.objective, actions: linkedSkill ? skillActions(linkedSkill) : [
      `${pending.toolName}: ${capability?.description || step?.description || pending.reason}`,
    ],
    parameters: selectedFile ? { ...pending.args, selectedFile } : pending.args,
    permissions: pending.requiredPermissions, risk: pending.riskLevel,
    consequences: pending.reason,
  };
}

export function skillApprovalKey(skill: DynamicSkillRecord): string {
  return approvalKey({ id: skill.id, status: skill.status, contentHash: skill.contentHash, updatedAt: skill.updatedAt });
}

function skillItem(skill: DynamicSkillRecord) {
  return {
    kind: 'skill' as const, id: skill.id, key: skillApprovalKey(skill), expiresAt: approvalExpiresAt(skill.updatedAt),
    title: `Activate ${skill.manifest.name}`, actions: skillActions(skill),
    parameters: { version: skill.version, contentHash: skill.contentHash },
    permissions: skill.manifest.requiredPermissions, risk: skill.manifest.riskLevel,
    consequences: `Activates a reusable workflow under the permissions shown. ${skill.manifest.rollbackStrategy}`,
  };
}

function companionItem(approval: Record<string, unknown>) {
  const capability = defaultCompanionClient.getStatus().capabilities.find((cap) => cap.name === approval.toolName);
  return {
    kind: 'companion' as const, id: String(approval.approvalId),
    key: approvalKey([approval.approvalId, approval.toolName, approval.args, approval.createdAt, capability?.permission]),
    expiresAt: approvalExpiresAt(Number(approval.createdAt)), title: `Run ${String(approval.toolName)}`,
    actions: [capability?.description || String(approval.toolName)], parameters: approval.args,
    permissions: capability ? [capability.permission] : [], risk: capability?.riskLevel ?? 'unavailable',
    consequences: String(approval.reason ?? 'Runs against the Windows targets shown.'),
  };
}

export async function getDesktopApprovals() {
  const [runs, skills, companion] = await Promise.all([
    listAgentRuns(), listDynamicSkills(), defaultCompanionClient.getPendingApprovals(),
  ]);
  const awaiting = runs.filter((run) => run.state === 'AWAITING_APPROVAL' && run.pendingApproval);
  const linked = new Set(runs.map((run) => run.proposedSkillRecordId));
  const items = [
    ...awaiting.map((run) => agentItem(run, skills.find((skill) => skill.id === run.proposedSkillRecordId))),
    ...skills.filter((skill) => skill.status === 'AWAITING_APPROVAL' && !linked.has(skill.id)).map(skillItem),
    ...companion.filter((entry) => entry.status === 'pending').map(companionItem),
  ];
  const now = Date.now();
  await Promise.allSettled(items.filter((item) => item.expiresAt <= now)
    .map((item) => resolveDesktopApproval(item.kind, item.id, item.key, false, 'Approval expired.')));
  return items.filter((item) => item.expiresAt > now).sort((a, b) => a.expiresAt - b.expiresAt);
}

export async function resolveDesktopApproval(kind: string, id: string, key: string, approved: boolean, reason?: string) {
  if (kind === 'agent') {
    const run = await getAgentRun(id);
    if (!run?.pendingApproval || agentItem(run).key !== key) throw new ApprovalConflict('Approval is no longer pending.');
    const expected = approvalKey(run.pendingApproval);
    return approved ? approveAgentRun(id, undefined, expected) : rejectAgentRun(id, reason, undefined, expected);
  }
  if (kind === 'skill') {
    const skill = (await listDynamicSkills()).find((entry) => entry.id === id);
    if (!skill || skill.status !== 'AWAITING_APPROVAL' || skillApprovalKey(skill) !== key) {
      throw new ApprovalConflict('Skill approval is no longer pending.');
    }
    if (!approved || approvalExpiresAt(skill.updatedAt) <= Date.now()) {
      return rejectDynamicSkill(id, reason || 'Approval declined or expired.', undefined, skill);
    }
    return approveDynamicSkill(id, { expectedContentHash: skill.contentHash, expectedUpdatedAt: skill.updatedAt });
  }
  if (kind === 'companion') {
    const pending = (await defaultCompanionClient.getPendingApprovals()).find((entry) => entry.approvalId === id);
    if (!pending || companionItem(pending).key !== key) throw new ApprovalConflict('Windows approval is no longer pending.');
    const item = companionItem(pending);
    if (approved && item.risk === 'unavailable') throw new ApprovalConflict('Windows permission scope is unavailable.');
    return defaultCompanionClient.resolvePendingApproval(id, approved && item.expiresAt > Date.now());
  }
  throw new ApprovalConflict('Unknown approval request.');
}
