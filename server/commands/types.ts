export interface CommandStep {
  toolName: string;
  args: Record<string, unknown>;
  title: string;
}

export interface CommandRoutine {
  id: string;
  name: string;
  steps: CommandStep[];
}

export interface CommandReminder {
  id: string;
  text: string;
  dueAt: number;
  kind: 'reminder' | 'timer';
  notifiedAt?: number;
}

export interface CommandUsageDay {
  day: string;
  estimatedUsd: number;
  requests: number;
  tokens: number;
  unpriced: number;
}

export interface CommandCenterState {
  routines: CommandRoutine[];
  reminders: CommandReminder[];
  usage: CommandUsageDay[];
  dailyCapUsd: number;
}
