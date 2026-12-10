import crypto from 'node:crypto';
import { getCommandCenter, getSettings, updateCommandCenter } from '../storage.ts';
import { runAgenticObjective } from '../agent/orchestrator.ts';
import { defaultCapabilityRegistry } from '../agent/registry.ts';
import { parseFileSelection, parseRoutineWindowsCommand } from '../agent/windowsIntent.ts';
import { recentFileSelection } from '../context/filesystemEvidence.ts';
import { isExplicitlyPrivateText } from '../context/privacy.ts';
import { validateToolArguments } from '../agent/permissions.ts';
import { defaultCompanionClient } from '../companion/client.ts';
import type { CommandReminder, CommandRoutine, CommandStep } from './types.ts';

export class CommandInputError extends Error {}

const dayMs = 86_400_000;
const normalizeName = (text: string) => text.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const appNamePattern = /^[\p{L}\p{N}][\p{L}\p{N} .&+_-]{0,68}$/u;
const blockedApps = /\b(?:cmd|powershell|pwsh|terminal|regedit|mshta|wscript|cscript|rundll32|bash|wsl)\b/i;
const step = (toolName: string, args: CommandStep['args'], title: string): CommandStep => ({ toolName, args, title });

const builtIn: CommandRoutine = {
  id: 'focus-mode', name: 'Focus mode', steps: [
    step('win_volume', { action: 'mute' }, 'Mute speakers'),
    step('win_launch_app', { appName: 'Clock', exact: true }, 'Open Clock'),
  ],
};

type ParsedCommand =
  | { kind: 'steps'; steps: CommandStep[] }
  | { kind: 'schedule'; text: string; delayMs: number; timer: boolean }
  | { kind: 'list' }
  | { kind: 'routine'; name: string };

export function parseInstantCommand(input: string): ParsedCommand | null {
  const text = input.trim().replace(/^please\s+/iu, '').replace(/[?!।]$/u, '');
  if (!text || text.length > 520 || /[\r\n]/.test(text)) return null;
  const numeric = text.replace(/[०-९૦-૯]/gu, (digit) => String(digit.charCodeAt(0) - (digit <= '९' ? 0x966 : 0xae6)));
  const units = { s: 1000, second: 1000, m: 60_000, minute: 60_000, h: 3_600_000, hour: 3_600_000 };
  const reminder = /^remind me (?:in|after) (\d+(?:\.\d+)?)\s*(seconds?|minutes?|hours?|s|m|h) (?:to |about )?(.+)$/i.exec(numeric);
  const timer = /^(?:set (?:a )?)?timer (?:for )?(\d+(?:\.\d+)?)\s*(seconds?|minutes?|hours?|s|m|h)$/i.exec(numeric);
  if (reminder || timer) {
    const match = (reminder ?? timer)!;
    const unit = match[2].toLowerCase().replace(/(.)s$/, '$1') as keyof typeof units;
    return { kind: 'schedule', delayMs: Number(match[1]) * units[unit],
      text: reminder ? text.slice(match.index + match[0].length - match[3].length) : `${match[1]} ${match[2]} timer`, timer: !!timer };
  }
  if (/^(?:show|list) (?:my )?reminders$/i.test(text)) return { kind: 'list' };
  const routine = /^run (?:routine )?(.{1,64})$/i.exec(text);
  if (routine) return { kind: 'routine', name: routine[1] };
  if (/^(?:start )?focus mode$/i.test(text)) return { kind: 'routine', name: builtIn.name };
  if (/^(?:what(?:'s| is) the time|what time is it|current time|today's date|what(?:'s| is) (?:the|today's) date|time kya hai|समय क्या है)\.?$/iu.test(text)) {
    return { kind: 'steps', steps: [step('get_current_datetime', {}, 'Read local date and time')] };
  }
  const level = /^(?:(?:get|check|show)(?: the)? (?:volume|brightness)|(?:what(?:'s| is) the) (?:volume|brightness))\.?$/i.exec(numeric);
  if (level) {
    const control = /brightness/i.test(numeric) ? 'brightness' : 'volume';
    return { kind: 'steps', steps: [step(`win_${control}`, { action: 'get' }, `Read Windows ${control}`)] };
  }
  const set = /^(?:set|adjust|change) (?:the )?(?:screen )?(volume|brightness) to (\d{1,3})\s*(?:%|percent)?\.?$/i.exec(numeric)
    ?? /^(volume|brightness|वॉल्यूम|ब्राइटनेस) (?:ko )?(\d{1,3})\s*(?:%|percent)?\s*(?:kar do|karo|कर दो|करो)$/iu.exec(numeric);
  if (set && Number(set[2]) <= 100) {
    const control = /volume|वॉल्यूम/iu.test(set[1]) ? 'volume' : 'brightness';
    return { kind: 'steps', steps: [step(`win_${control}`, { action: 'set', level: Number(set[2]) }, `Set Windows ${control}`)] };
  }
  const memo = /^(?:take a note|make a note|note down|add (?:a )?task|create (?:a )?task)[:,]? (.+)$/i.exec(text);
  if (memo) {
    return { kind: 'steps', steps: [/^(?:add|create)/i.test(text)
      ? step('create_task', { title: memo[1] }, 'Add task')
      : step('create_note', { title: memo[1].slice(0, 100), content: memo[1] }, 'Save note')] };
  }
  const math = /^(?:calculate|compute)\s+([\d\s()+*/.%^\-]{2,120})$/i.exec(numeric);
  if (math && /[+*/%^\-]/.test(math[1])) return { kind: 'steps', steps: [step('calculate_expression', { expression: math[1] }, 'Calculate')] };
  return null;
}

function routineSteps(input: unknown): CommandStep[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 6) throw new CommandInputError('Choose one to six routine steps.');
  return input.map((entry) => {
    if (!entry || typeof entry !== 'object') throw new CommandInputError('Invalid routine step.');
    const { type, level, app } = entry as Record<string, unknown>;
    if (type === 'mute' || type === 'unmute') return step('win_volume', { action: type }, `${type === 'mute' ? 'Mute' : 'Unmute'} speakers`);
    if ((type === 'volume' || type === 'brightness') && typeof level === 'number' && Number.isInteger(level) && level >= 0 && level <= 100) {
      return step(`win_${type}`, { action: 'set', level }, `Set ${type} to ${level}%`);
    }
    if (type === 'app' && typeof app === 'string' && appNamePattern.test(app.trim()) && !blockedApps.test(app)) {
      return step('win_launch_app', { appName: app.trim(), exact: true }, `Open ${app.trim()}`);
    }
    throw new CommandInputError('Use volume, brightness, mute, unmute, or an allowed exact application name.');
  });
}

export async function saveRoutine(name: unknown, input: unknown, id?: string) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 64 || /[\x00-\x1f]/.test(name)) {
    throw new CommandInputError('Enter a routine name up to 64 characters.');
  }
  const steps = routineSteps(input);
  return updateCommandCenter((state) => {
    const existing = id ? state.routines.findIndex((item) => item.id === id) : -1;
    if (id && existing < 0) throw new CommandInputError('Routine not found.');
    if (!id && state.routines.length >= 50) throw new CommandInputError('Remove a routine before adding another.');
    if ([builtIn, ...state.routines].some((item) => item.id !== id && normalizeName(item.name) === normalizeName(name))) {
      throw new CommandInputError('A routine with that name already exists.');
    }
    const routine = { id: id ?? crypto.randomUUID(), name: name.trim(), steps };
    if (existing < 0) state.routines.push(routine);
    else state.routines[existing] = routine;
    return routine;
  });
}

export async function scheduleReminder(text: unknown, delayMs: unknown, timer = false, now = Date.now()): Promise<CommandReminder> {
  if (typeof text !== 'string' || !text.trim() || text.length > 240 || typeof delayMs !== 'number' ||
      !Number.isFinite(delayMs) || delayMs < 5000 || delayMs > 7 * dayMs) {
    throw new CommandInputError('Enter a label and a delay between five seconds and seven days.');
  }
  return updateCommandCenter((state) => {
    if (state.reminders.length >= 200) throw new CommandInputError('Dismiss a reminder before scheduling another.');
    const item: CommandReminder = { id: crypto.randomUUID(), text: text.trim(), dueAt: now + Math.round(delayMs),
      kind: timer ? 'timer' : 'reminder' };
    state.reminders.push(item);
    return item;
  });
}

export async function claimDueReminders(now = Date.now()): Promise<CommandReminder[]> {
  if (!(await getCommandCenter()).reminders.some((item) => !item.notifiedAt && item.dueAt <= now)) return [];
  return updateCommandCenter((state) => {
    const due = state.reminders.filter((item) => !item.notifiedAt && item.dueAt <= now);
    for (const item of due) item.notifiedAt = now;
    return due;
  });
}

export async function commandOverview() {
  const state = await getCommandCenter();
  return { ...state, routines: [builtIn, ...state.routines], today: localDay() };
}

export async function runInstantCommand(text: string, options: {
  sessionId: string;
  signal: AbortSignal;
  enabled: () => boolean;
  callbacks?: Parameters<typeof runAgenticObjective>[0]['callbacks'];
}) {
  if (isExplicitlyPrivateText(text)) return null;
  const selection = recentFileSelection(options.sessionId);
  const parsed = parseInstantCommand(text);
  const entry = parseFileSelection(text, selection?.collection, selection?.activeReference) ?? parseRoutineWindowsCommand(text);
  const command = parsed ?? (entry ? { kind: 'steps' as const, steps: [entry] } : null);
  if (!command) return null;
  if (options.signal.aborted || !options.enabled()) throw new CommandInputError('OPHION is disabled or the request was cancelled.');
  if (command.kind === 'schedule') {
    const reminder = await scheduleReminder(command.text, command.delayMs, command.timer);
    return { message: `${reminder.kind === 'timer' ? 'Timer' : 'Reminder'} set for ${new Date(reminder.dueAt).toLocaleString()}.` };
  }
  if (command.kind === 'list') {
    const reminders = (await getCommandCenter()).reminders.sort((a, b) => a.dueAt - b.dueAt);
    return { message: reminders.length ? reminders.slice(0, 10).map((item) =>
      `${item.dueAt <= Date.now() ? 'Due' : new Date(item.dueAt).toLocaleString()} · ${item.text}`).join('\n') : 'No reminders or timers.' };
  }
  let steps: CommandStep[];
  if (command.kind === 'routine') {
    const match = (await commandOverview()).routines.find((item) => normalizeName(item.name) === normalizeName(command.name));
    if (!match) return null;
    // Rebuild persisted routine arguments through the same allowlist used by the editor.
    steps = routineSteps(match.steps.map(({ toolName, args }) => toolName === 'win_launch_app'
      ? { type: 'app', app: args.appName } : toolName === 'win_volume' && ['mute', 'unmute'].includes(String(args.action))
        ? { type: args.action } : { type: { win_volume: 'volume', win_brightness: 'brightness' }[toolName], level: args.level }));
  } else steps = command.steps;
  const windowsSteps = steps.filter(({ toolName }) => toolName.startsWith('win_'));
  if (windowsSteps.length && defaultCompanionClient.isConfigured() && !defaultCompanionClient.isConnected()) {
    await defaultCompanionClient.reconnect();
  }
  for (const action of steps) {
    const capability = defaultCapabilityRegistry.get(action.toolName);
    if (!capability) {
      if (action.toolName.startsWith('win_')) {
        const status = defaultCompanionClient.getStatus();
        throw new CommandInputError(status.connected
          ? `The connected Windows companion does not advertise ${action.toolName}.`
          : status.lastError || 'The local Windows companion is not configured or has not finished connecting.');
      }
      throw new CommandInputError(`The current runtime does not provide ${action.toolName}.`);
    }
    const validation = validateToolArguments(capability.inputSchema, action.args);
    if (!validation.valid) throw new CommandInputError('The command arguments are outside the supported range.');
  }
  const settings = await getSettings();
  if (options.signal.aborted || !options.enabled()) throw new CommandInputError('OPHION is disabled or the request was cancelled.');
  const result = await runAgenticObjective({
    sessionId: options.sessionId, objective: text, localSteps: steps, history: [], memories: [], tasks: [],
    includeMemoryContext: false, autoExtractMemory: false, semanticSearchEnabled: false, memoryRetentionDays: 0,
    primaryProvider: settings.aiProvider, geminiModel: settings.geminiModel, groqModel: settings.groqModel,
    enableFallback: false, clientSignal: options.signal, callbacks: options.callbacks,
  });
  const run = result.run;
  const output = run?.plan[0]?.outputData;
  const formattedTime = steps.length === 1 && steps[0].toolName === 'get_current_datetime' &&
    typeof output?.localFormatted === 'string' ? output.localFormatted : undefined;
  const message = formattedTime ?? run?.finalSummary ?? run?.pendingApproval?.reason ?? run?.error ?? 'Command cancelled.';
  const completed = run?.plan.filter((entry) => entry.status === 'verified').length ?? 0;
  return { message: run?.state !== 'COMPLETED' && completed ? `${completed} of ${steps.length} steps verified. ${message}` : message, run };
}

function localDay() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export async function textBudgetReached() {
  const state = await getCommandCenter();
  return state.dailyCapUsd > 0 && (state.usage.find((row) => row.day === localDay())?.estimatedUsd ?? 0) >= state.dailyCapUsd;
}

export async function recordCompletedTextUsage(model: string, input: number, output: number) {
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0 || input + output <= 0) return;
  let price: unknown;
  try {
    const configured = JSON.parse(process.env.OPHION_PRICING_JSON || '{}');
    if (configured && Object.hasOwn(configured, model)) price = configured[model];
  } catch { /* Missing or invalid prices are tracked as unpriced. */ }
  const rates = price as { input?: unknown; output?: unknown } | undefined;
  const priced = typeof rates?.input === 'number' && typeof rates?.output === 'number' &&
    Number.isFinite(rates.input) && Number.isFinite(rates.output) && rates.input >= 0 && rates.output >= 0;
  const cost = priced ? (input * (rates.input as number) + output * (rates.output as number)) / 1_000_000 : 0;
  if (!Number.isFinite(cost)) return;
  const day = localDay();
  await updateCommandCenter((state) => {
    let row = state.usage.find((item) => item.day === day);
    if (!row) {
      row = { day, estimatedUsd: 0, requests: 0, tokens: 0, unpriced: 0 };
      state.usage.unshift(row);
      state.usage = state.usage.slice(0, 90);
    }
    row.requests++;
    row.tokens += input + output;
    row.unpriced += priced ? 0 : 1;
    row.estimatedUsd += cost;
  });
}
