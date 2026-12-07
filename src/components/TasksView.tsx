import React, { useMemo, useState } from 'react';
import {
  Check,
  Circle,
  Clock,
  Download,
  FileText,
  Play,
  Plus,
  RotateCcw,
  ShieldAlert,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { useAssistant } from '../context/AssistantContext';
import { AgentTaskState, TaskItem, TaskStatus } from '../types/assistant';

type WorkspaceTab = 'queue' | 'runs' | 'notes' | 'artifacts' | 'companion';
type FilterMode = 'all' | TaskStatus;

const NEXT_STATUS: Record<TaskStatus, TaskStatus> = {
  pending: 'in_progress',
  in_progress: 'completed',
  completed: 'pending',
};

const STATUS_LABEL: Record<TaskStatus, string> = {
  pending: 'Pending',
  in_progress: 'In Progress',
  completed: 'Completed',
};

const RUN_STATE_STYLE: Record<AgentTaskState, string> = {
  PENDING: 'text-zinc-400 border-white/15',
  PLANNING: 'text-zinc-200 border-white/25',
  AWAITING_APPROVAL: 'text-white border-white/50 bg-white/10',
  EXECUTING: 'text-white border-white/30',
  VERIFYING: 'text-zinc-200 border-white/25',
  REPLANNING: 'text-zinc-200 border-white/30',
  PARTIALLY_COMPLETED: 'text-zinc-100 border-white/40 bg-white/8',
  COMPLETED: 'text-white border-white/20',
  FAILED: 'text-red-300 border-red-400/35',
  CANCELLED: 'text-zinc-500 border-white/10',
};

export function TasksView() {
  const {
    tasks,
    addTask,
    setTaskStatus,
    removeTask,
    agentRuns,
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
    companionStatus,
    companionAudit,
    companionApprovals,
    companionUndoHistory,
    resolveCompanionApproval,
    refreshCompanion,
  } = useAssistant();

  const [tab, setTab] = useState<WorkspaceTab>('queue');
  const [title, setTitle] = useState('');
  const [notesInput, setNotesInput] = useState('');
  const [priority, setPriority] = useState<TaskItem['priority']>('normal');
  const [filter, setFilter] = useState<FilterMode>('all');
  const [saving, setSaving] = useState(false);

  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [noteSaving, setNoteSaving] = useState(false);

  const pendingApprovalsCount = useMemo(
    () =>
      agentRuns.filter((r) => r.state === 'AWAITING_APPROVAL').length +
      companionApprovals.length,
    [agentRuns, companionApprovals],
  );

  const filtered = useMemo(() => {
    if (filter === 'all') return tasks;
    return tasks.filter((t) => t.status === filter);
  }, [tasks, filter]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || saving) return;
    setSaving(true);
    try {
      await addTask({
        title: title.trim(),
        notes: notesInput.trim(),
        priority,
      });
      setTitle('');
      setNotesInput('');
    } finally {
      setSaving(false);
    }
  };

  const handleCreateNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteTitle.trim() || !noteBody.trim() || noteSaving) return;
    setNoteSaving(true);
    try {
      await addNote({ title: noteTitle.trim(), content: noteBody.trim() });
      setNoteTitle('');
      setNoteBody('');
    } finally {
      setNoteSaving(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await uploadWorkspaceFile(file);
  };

  return (
    <section className="max-w-4xl mx-auto px-6 py-10">
      <header className="pb-6 border-b border-white/10 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-medium tracking-tight text-white">
            Tasks & Autonomous Execution
          </h1>
          <p className="text-sm text-zinc-400 mt-1">
            Persistent directives, agentic execution plans, user approvals, notes, and workspace artifacts.
          </p>
        </div>
        <div className="text-xs font-mono text-zinc-400 tabular-nums shrink-0">
          {tasks.filter((t) => t.status !== 'completed').length} open · {agentRuns.length} runs
        </div>
      </header>

      {/* Pending approval surface (visible regardless of sub-tab) */}
      {pendingApprovalsCount > 0 && (
        <div className="mt-6 space-y-3">
          {agentRuns
            .filter((r) => r.state === 'AWAITING_APPROVAL' && r.pendingApproval)
            .map((run) => (
              <div
                key={run.id}
                className="p-4 rounded-xl bg-zinc-950 border border-white/30 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="flex items-start gap-3 min-w-0">
                  <ShieldAlert className="w-4 h-4 text-white shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="text-xs font-mono uppercase tracking-wider text-white">
                      Approval Required · {run.pendingApproval!.toolName} ({run.pendingApproval!.riskLevel} risk)
                    </div>
                    <p className="text-sm text-zinc-300 mt-1">{run.objective}</p>
                    <p className="text-xs text-zinc-400 mt-0.5">
                      {run.pendingApproval!.reason}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => void approveAgentRun(run.id)}
                    className="px-3.5 py-2 rounded-lg bg-white text-black text-xs font-medium hover:bg-zinc-200 transition-colors cursor-pointer"
                  >
                    Approve & Run
                  </button>
                  <button
                    type="button"
                    onClick={() => void rejectAgentRun(run.id)}
                    className="px-3.5 py-2 rounded-lg border border-white/20 text-xs text-zinc-300 hover:text-white hover:border-white/40 transition-colors cursor-pointer"
                  >
                    Reject
                  </button>
                </div>
              </div>
            ))}
          {companionApprovals.map((appr) => (
            <div
              key={appr.approvalId}
              className="p-4 rounded-xl bg-zinc-950 border border-white/30 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
            >
              <div className="flex items-start gap-3 min-w-0">
                <ShieldAlert className="w-4 h-4 text-white shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="text-xs font-mono uppercase tracking-wider text-white">
                    Windows Companion Approval · {appr.toolName}
                  </div>
                  <p className="text-xs text-zinc-400 mt-1">{appr.reason}</p>
                  <p className="text-[11px] font-mono text-zinc-500 mt-1 truncate">
                    Args: {JSON.stringify(appr.args)}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void resolveCompanionApproval(appr.approvalId, true)}
                  className="px-3.5 py-2 rounded-lg bg-white text-black text-xs font-medium hover:bg-zinc-200 transition-colors cursor-pointer"
                >
                  Approve & Execute
                </button>
                <button
                  type="button"
                  onClick={() => void resolveCompanionApproval(appr.approvalId, false)}
                  className="px-3.5 py-2 rounded-lg border border-white/20 text-xs text-zinc-300 hover:text-white hover:border-white/40 transition-colors cursor-pointer"
                >
                  Reject
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Workspace sub-tabs */}
      <div className="mt-6 flex items-center gap-1 p-1 rounded-lg bg-zinc-950 border border-white/10 w-fit overflow-x-auto max-w-full">
        {(
          [
            { id: 'queue', label: `Task Queue (${tasks.length})` },
            {
              id: 'runs',
              label:
                pendingApprovalsCount > 0
                  ? `Agent Runs (${agentRuns.length} · ${pendingApprovalsCount} pending)`
                  : `Agent Runs (${agentRuns.length})`,
            },
            { id: 'notes', label: `Notes (${notes.length})` },
            {
              id: 'artifacts',
              label: `Docs & Files (${documents.length + uploadedFiles.length})`,
            },
            {
              id: 'companion',
              label: `Companion Logs (${companionAudit.length})`,
            },
          ] as Array<{ id: WorkspaceTab; label: string }>
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
              tab === item.id
                ? 'bg-white text-black'
                : 'text-zinc-400 hover:text-white'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'queue' && (
        <>
          <form
            onSubmit={handleCreate}
            className="mt-8 pb-8 border-b border-white/10 space-y-4"
          >
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="md:col-span-2">
                <label
                  htmlFor="task-title"
                  className="block text-xs text-zinc-400 mb-1.5"
                >
                  Directive Title
                </label>
                <input
                  id="task-title"
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Review quarterly research brief"
                  className="w-full h-10 px-3.5 rounded-lg bg-zinc-950 border border-white/14 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/40"
                />
              </div>
              <div>
                <label
                  htmlFor="task-priority"
                  className="block text-xs text-zinc-400 mb-1.5"
                >
                  Priority
                </label>
                <select
                  id="task-priority"
                  value={priority}
                  onChange={(e) =>
                    setPriority(e.target.value as TaskItem['priority'])
                  }
                  className="w-full h-10 px-3 rounded-lg bg-zinc-950 border border-white/14 text-sm text-white focus:outline-none focus:border-white/40"
                >
                  <option value="low">Low</option>
                  <option value="normal">Normal</option>
                  <option value="high">High</option>
                </select>
              </div>
            </div>

            <div>
              <label
                htmlFor="task-notes"
                className="block text-xs text-zinc-400 mb-1.5"
              >
                Notes
              </label>
              <input
                id="task-notes"
                type="text"
                value={notesInput}
                onChange={(e) => setNotesInput(e.target.value)}
                placeholder="Optional context or constraints"
                className="w-full h-10 px-3.5 rounded-lg bg-zinc-950 border border-white/14 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/40"
              />
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={!title.trim() || saving}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-white text-black text-xs font-medium hover:bg-zinc-200 disabled:bg-zinc-800 disabled:text-zinc-500 transition-colors cursor-pointer disabled:cursor-not-allowed"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Task</span>
              </button>
            </div>
          </form>

          <div className="mt-6 flex items-center justify-between gap-4">
            <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-zinc-950 border border-white/10">
              {(['all', 'pending', 'in_progress', 'completed'] as FilterMode[]).map(
                (mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setFilter(mode)}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                      filter === mode
                        ? 'bg-white text-black'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {mode === 'all' ? 'All' : STATUS_LABEL[mode]}
                  </button>
                ),
              )}
            </div>
          </div>

          <div className="mt-6">
            {filtered.length === 0 ? (
              <div className="py-12 text-center border border-dashed border-white/10 rounded-xl">
                <p className="text-sm text-zinc-400">
                  {tasks.length === 0
                    ? 'No tasks queued.'
                    : 'No tasks in this view.'}
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-white/10">
                {filtered.map((task) => {
                  const nextStatus = NEXT_STATUS[task.status];
                  return (
                    <li
                      key={task.id}
                      className="py-4 flex items-start justify-between gap-4"
                    >
                      <div className="flex items-start gap-3.5 min-w-0">
                        <button
                          type="button"
                          onClick={() => void setTaskStatus(task.id, nextStatus)}
                          aria-label={`Advance status for ${task.title}`}
                          className="mt-0.5 w-6 h-6 rounded-md border border-white/20 flex items-center justify-center text-zinc-300 hover:border-white hover:text-white transition-colors shrink-0 cursor-pointer"
                        >
                          {task.status === 'completed' ? (
                            <Check className="w-3.5 h-3.5 text-white" />
                          ) : task.status === 'in_progress' ? (
                            <Clock className="w-3.5 h-3.5 text-zinc-200" />
                          ) : (
                            <Circle className="w-3 h-3 text-zinc-500" />
                          )}
                        </button>

                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-xs text-zinc-500 mb-1">
                            <span>{STATUS_LABEL[task.status]}</span>
                            <span aria-hidden="true">·</span>
                            <span className="capitalize">{task.priority} priority</span>
                          </div>
                          <h3
                            className={`text-sm font-medium ${
                              task.status === 'completed'
                                ? 'line-through text-zinc-500'
                                : 'text-white'
                            }`}
                          >
                            {task.title}
                          </h3>
                          {task.notes && (
                            <p className="text-sm text-zinc-400 mt-1">
                              {task.notes}
                            </p>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => void removeTask(task.id)}
                        aria-label={`Delete ${task.title}`}
                        className="p-2 rounded-lg text-zinc-500 hover:text-white hover:bg-white/8 transition-colors shrink-0 cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      )}

      {tab === 'runs' && (
        <div className="mt-8 space-y-4">
          {agentRuns.length === 0 ? (
            <div className="py-12 text-center border border-dashed border-white/10 rounded-xl">
              <p className="text-sm text-zinc-400">
                No autonomous execution runs yet. Ask OPHION to create a multi-step plan, calculate, research, or generate a document.
              </p>
            </div>
          ) : (
            agentRuns.map((run) => {
              const isActive =
                run.state === 'PENDING' ||
                run.state === 'PLANNING' ||
                run.state === 'EXECUTING' ||
                run.state === 'VERIFYING' ||
                run.state === 'REPLANNING';
              const hasRollbackable = run.plan.some(
                (s) => s.status === 'verified' && !s.rolledBack,
              );
              const isResumable =
                (run.state === 'PARTIALLY_COMPLETED' ||
                  run.state === 'FAILED' ||
                  run.state === 'CANCELLED') &&
                run.plan.some(
                  (s) =>
                    s.status !== 'verified' &&
                    s.status !== 'skipped' &&
                    s.status !== 'rolled_back',
                );

              return (
                <div
                  key={run.id}
                  className="p-5 rounded-xl bg-zinc-950 border border-white/12 space-y-4"
                >
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
                        <span
                          className={`px-2 py-0.5 rounded border ${RUN_STATE_STYLE[run.state]}`}
                        >
                          {run.state}
                        </span>
                        <span className="text-zinc-500">
                          {run.primaryProvider}/{run.model}
                        </span>
                        {run.replansUsed > 0 && (
                          <span className="text-zinc-400">
                            · {run.replansUsed} replan(s)
                          </span>
                        )}
                        {run.capabilityGap && (
                          <span className="text-zinc-300">
                            · gap: {run.capabilityGap.category}
                          </span>
                        )}
                        {run.proposedSkillId && (
                          <span className="text-zinc-300">
                            · staged: {run.proposedSkillId}
                          </span>
                        )}
                        {run.resumedFromSkillId && (
                          <span className="text-white">
                            · resumed: {run.resumedFromSkillId}
                          </span>
                        )}
                      </div>
                      <h3 className="text-sm font-medium text-white mt-2">
                        {run.objective}
                      </h3>
                      {run.capabilityGap && (
                        <div className="text-[11px] font-mono text-zinc-400 mt-1">
                          Capability Gap [{run.capabilityGap.recommendedAction}]:{' '}
                          {run.capabilityGap.summary}
                        </div>
                      )}
                      {run.currentTarget && (
                        <div className="text-[11px] font-mono text-zinc-400 mt-1">
                          Target: {run.currentTarget}
                        </div>
                      )}
                      {run.lastObservationSummary && (
                        <div className="text-[11px] font-mono text-zinc-500 mt-0.5 truncate max-w-2xl">
                          Observation: {run.lastObservationSummary}
                        </div>
                      )}
                      {run.windowsProgress && (
                        <div className="text-[11px] font-mono text-zinc-400 mt-1 break-all">
                          {run.windowsProgress.mode === 'notepad' ? 'Live in Notepad' : 'Progress saved to disk'} · {run.windowsProgress.path}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {isActive && (
                        <button
                          type="button"
                          onClick={() => void cancelAgentRun(run.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-white/20 text-xs text-zinc-300 hover:text-white cursor-pointer"
                        >
                          <Square className="w-3 h-3" />
                          <span>Cancel</span>
                        </button>
                      )}
                      {run.state === 'COMPLETED' && hasRollbackable && (
                        <button
                          type="button"
                          onClick={() => void rollbackAgentRun(run.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-white/15 text-xs text-zinc-400 hover:text-white cursor-pointer"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Rollback</span>
                        </button>
                      )}
                      {isResumable && (
                        <button
                          type="button"
                          onClick={() => void resumeAgentRun(run.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white text-black text-xs font-medium hover:bg-zinc-200 cursor-pointer"
                        >
                          <Play className="w-3 h-3" />
                          <span>Resume Checkpoint</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {run.plan.length > 0 && (
                    <ol className="space-y-2 border-t border-white/10 pt-3">
                      {run.plan.map((step) => (
                        <li
                          key={step.stepId}
                          className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-xs"
                        >
                          <div className="min-w-0">
                            <span className="font-mono text-zinc-500 mr-2">
                              {step.index + 1}.
                            </span>
                            <span className="text-zinc-200 font-medium">
                              {step.title}
                            </span>
                            <span className="font-mono text-zinc-500 ml-2">
                              [{step.toolName}]
                            </span>
                            {step.verificationEvidence && (
                              <p className="text-[11px] text-zinc-400 ml-5 mt-0.5">
                                {step.verificationEvidence}
                              </p>
                            )}
                            {step.error && (
                              <p className="text-[11px] text-red-300 ml-5 mt-0.5">
                                {step.error}
                              </p>
                            )}
                          </div>
                          <span className="font-mono text-[11px] text-zinc-400 shrink-0 uppercase">
                            {step.status}
                          </span>
                        </li>
                      ))}
                    </ol>
                  )}

                  {run.artifacts.some((a) => a.downloadUrl) && (
                    <div className="flex flex-wrap gap-2 pt-2 border-t border-white/10">
                      {run.artifacts
                        .filter((a) => a.downloadUrl)
                        .map((art) => (
                          <a
                            key={art.id}
                            href={art.downloadUrl}
                            download={art.label}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-white/20 text-xs text-white hover:bg-white/10 transition-colors"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>{art.label}</span>
                          </a>
                        ))}
                    </div>
                  )}

                  {run.partialCompletion && (
                    <div className="p-3 rounded-lg bg-black/70 border border-white/15 text-xs space-y-1">
                      <div className="font-mono text-[11px] text-white">
                        Partial Completion: {run.partialCompletion.completedStepCount}/
                        {run.partialCompletion.totalStepCount} verified · Checkpoint{' '}
                        {run.partialCompletion.resumableCheckpointId || run.checkpointId}
                      </div>
                      <div className="text-[11px] font-mono text-zinc-400">
                        Verified: {run.partialCompletion.succeededSteps.join(', ') || 'none'}
                      </div>
                      <div className="text-[11px] font-mono text-red-300">
                        Incomplete: {run.partialCompletion.failedSteps.join(', ') || 'none'}
                      </div>
                    </div>
                  )}

                  {run.diagnosis && (
                    <div className="p-3 rounded-lg bg-black/70 border border-white/12 text-xs space-y-1">
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                        <span className="text-zinc-200">
                          Diagnosis [{run.diagnosis.category}]
                        </span>
                        <span className="text-zinc-500">
                          · {run.diagnosis.component} · {run.diagnosis.errorCode}
                        </span>
                      </div>
                      <p className="text-zinc-400">{run.diagnosis.summary}</p>
                    </div>
                  )}

                  {run.recoveryActions && run.recoveryActions.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {run.recoveryActions.map((act) => (
                        <span
                          key={act.id}
                          title={act.detail}
                          className="px-2 py-0.5 rounded border border-white/12 bg-black text-[10px] font-mono text-zinc-300"
                        >
                          {act.strategy}: {act.target}
                        </span>
                      ))}
                    </div>
                  )}

                  {run.finalSummary && (
                    <p className="text-xs text-zinc-300 leading-relaxed pt-2 border-t border-white/10 whitespace-pre-wrap">
                      {run.finalSummary}
                    </p>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {tab === 'notes' && (
        <div className="mt-8 space-y-6">
          <form
            onSubmit={handleCreateNote}
            className="pb-6 border-b border-white/10 space-y-3"
          >
            <input
              type="text"
              value={noteTitle}
              onChange={(e) => setNoteTitle(e.target.value)}
              placeholder="Note title"
              className="w-full h-10 px-3.5 rounded-lg bg-zinc-950 border border-white/14 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/40"
            />
            <textarea
              value={noteBody}
              onChange={(e) => setNoteBody(e.target.value)}
              placeholder="Note content..."
              rows={3}
              className="w-full p-3.5 rounded-lg bg-zinc-950 border border-white/14 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/40"
            />
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={!noteTitle.trim() || !noteBody.trim() || noteSaving}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-white text-black text-xs font-medium hover:bg-zinc-200 disabled:bg-zinc-800 disabled:text-zinc-500 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Save Note</span>
              </button>
            </div>
          </form>

          {notes.length === 0 ? (
            <div className="py-10 text-center border border-dashed border-white/10 rounded-xl text-sm text-zinc-400">
              No workspace notes stored yet.
            </div>
          ) : (
            <ul className="divide-y divide-white/10">
              {notes.map((note) => (
                <li
                  key={note.id}
                  className="py-4 flex items-start justify-between gap-4"
                >
                  <div className="min-w-0">
                    <h3 className="text-sm font-medium text-white">{note.title}</h3>
                    <p className="text-sm text-zinc-400 mt-1 whitespace-pre-wrap">
                      {note.content}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void removeNote(note.id)}
                    aria-label={`Delete note ${note.title}`}
                    className="p-2 rounded-lg text-zinc-500 hover:text-white hover:bg-white/8 shrink-0 cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === 'artifacts' && (
        <div className="mt-8 space-y-8">
          <div>
            <div className="flex items-center justify-between gap-4 mb-3">
              <h2 className="text-sm font-medium text-white">
                Generated Downloadable Documents ({documents.length})
              </h2>
            </div>
            {documents.length === 0 ? (
              <p className="text-xs text-zinc-500">
                No documents generated yet. Ask OPHION to create a report, brief, CSV, or markdown document.
              </p>
            ) : (
              <ul className="divide-y divide-white/10 border border-white/10 rounded-xl px-4">
                {documents.map((doc) => (
                  <li
                    key={doc.id}
                    className="py-3.5 flex items-center justify-between gap-4"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <FileText className="w-4 h-4 text-zinc-400 shrink-0" />
                      <div className="min-w-0">
                        <div className="text-sm text-white truncate">
                          {doc.filename}
                        </div>
                        <div className="text-xs font-mono text-zinc-500">
                          {doc.format.toUpperCase()} · {doc.sizeBytes} bytes
                        </div>
                      </div>
                    </div>
                    <a
                      href={doc.downloadUrl}
                      download={doc.filename}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-white/20 text-xs text-white hover:bg-white/10 shrink-0"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Download</span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between gap-4 mb-3">
              <h2 className="text-sm font-medium text-white">
                Uploaded Workspace Files ({uploadedFiles.length})
              </h2>
              <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-white/20 text-xs text-white hover:bg-white/10 cursor-pointer">
                <Upload className="w-3.5 h-3.5" />
                <span>Upload File</span>
                <input
                  type="file"
                  accept=".txt,.md,.markdown,.json,.csv,.tsv,.log,.yaml,.yml,.xml,.ts,.tsx,.js,.jsx,.py"
                  onChange={handleFileUpload}
                  className="hidden"
                />
              </label>
            </div>
            {uploadedFiles.length === 0 ? (
              <p className="text-xs text-zinc-500">
                No workspace files uploaded. Upload txt, md, json, csv, log, or code files for isolated inspection.
              </p>
            ) : (
              <ul className="divide-y divide-white/10 border border-white/10 rounded-xl px-4">
                {uploadedFiles.map((file) => (
                  <li
                    key={file.id}
                    className="py-3.5 flex items-center justify-between gap-4"
                  >
                    <div className="min-w-0">
                      <div className="text-sm text-white truncate">
                        {file.filename}
                      </div>
                      <div className="text-xs font-mono text-zinc-500">
                        {file.sizeBytes} bytes
                        {file.promptInjectionSignals.length > 0 &&
                          ` · injection patterns isolated (${file.promptInjectionSignals.join(', ')})`}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void removeUploadedFile(file.id)}
                      aria-label={`Remove ${file.filename}`}
                      className="p-2 rounded-lg text-zinc-500 hover:text-white hover:bg-white/8 cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {tab === 'companion' && (
        <div className="mt-8 space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="text-xs font-mono text-zinc-400">
              {companionStatus?.connected
                ? `Connected to ${companionStatus.machineName ?? 'Windows Companion'} · ${companionAudit.length} audit entries`
                : companionStatus?.lastError || 'Windows Companion is currently disconnected.'}
            </div>
            <button
              type="button"
              onClick={() => void refreshCompanion()}
              className="px-3 py-1.5 rounded-lg border border-white/15 text-xs text-zinc-300 hover:text-white cursor-pointer"
            >
              Refresh Logs
            </button>
          </div>

          {companionAudit.length === 0 ? (
            <div className="py-12 text-center border border-dashed border-white/10 rounded-xl">
              <p className="text-sm text-zinc-400">
                {companionStatus?.connected
                  ? 'No Windows Companion actions recorded yet.'
                  : 'Connect the local Windows Companion on Windows 11 to view verified SQLite audit logs.'}
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-white/10 border border-white/10 rounded-xl px-4 bg-zinc-950/60">
              {companionAudit.map((entry) => (
                <li
                  key={entry.id}
                  className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                      <span className="text-white">{entry.toolName}</span>
                      <span
                        className={
                          entry.verified
                            ? 'text-zinc-200'
                            : entry.errorCode
                              ? 'text-red-300'
                              : 'text-zinc-400'
                        }
                      >
                        · {entry.status}
                        {entry.verified ? ' (verified)' : ''}
                      </span>
                      <span className="text-zinc-500 tabular-nums">
                        · {entry.durationMs} ms
                      </span>
                    </div>
                    <p className="text-xs text-zinc-400 mt-1">{entry.summary}</p>
                    {entry.errorCode && (
                      <p className="text-[11px] font-mono text-red-300 mt-0.5">
                        {entry.errorCode}
                        {entry.errorMessage ? `: ${entry.errorMessage}` : ''}
                      </p>
                    )}
                  </div>
                  <span className="text-[11px] font-mono text-zinc-500 tabular-nums shrink-0">
                    {new Date(entry.createdAt).toLocaleTimeString()}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {companionUndoHistory.length > 0 && (
            <div className="pt-4 border-t border-white/10 space-y-2">
              <div className="text-xs font-medium text-zinc-300">
                Undoable Local File Actions ({companionUndoHistory.length})
              </div>
              <ul className="divide-y divide-white/10 border border-white/10 rounded-xl px-4 bg-zinc-950/60">
                {companionUndoHistory.slice(0, 12).map((u) => (
                  <li
                    key={u.id}
                    className="py-2.5 flex items-center justify-between gap-4 text-xs"
                  >
                    <div className="min-w-0 font-mono">
                      <span className="text-white">{u.actionType}</span>
                      <span className="text-zinc-400 ml-2 truncate">{u.targetPath}</span>
                    </div>
                    <span
                      className={`text-[11px] font-mono shrink-0 ${
                        u.reverted ? 'text-zinc-500' : 'text-zinc-300'
                      }`}
                    >
                      {u.reverted ? 'reverted' : 'undoable'}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
