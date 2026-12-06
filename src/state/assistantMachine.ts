import { AssistantState, OrbGeometryMode } from '../types/assistant';

export interface OrbStateProfile {
  label: string;
  descriptor: string;
  targetShape: Exclude<OrbGeometryMode, 'auto'>;
  rotationSpeed: number;
  ringSpeed: number;
  turbulence: number;
  pulseAmplitude: number;
  pulseFrequency: number;
  dispersion: number;
  luminance: number;
  accentTintHex: number;
  ringScale: number;
}

export const STATE_PROFILES: Record<AssistantState, OrbStateProfile> = {
  [AssistantState.STANDBY]: {
    label: 'STANDBY',
    descriptor: 'Awaiting voice or command input',
    targetShape: 'sphere',
    rotationSpeed: 0.14,
    ringSpeed: 0.18,
    turbulence: 0.18,
    pulseAmplitude: 0.035,
    pulseFrequency: 1.1,
    dispersion: 0.0,
    luminance: 0.86,
    accentTintHex: 0xdbe4f0,
    ringScale: 1.0,
  },
  [AssistantState.LISTENING]: {
    label: 'LISTENING',
    descriptor: 'Capturing live audio stream',
    targetShape: 'sphere',
    rotationSpeed: 0.28,
    ringSpeed: 0.55,
    turbulence: 0.34,
    pulseAmplitude: 0.09,
    pulseFrequency: 2.8,
    dispersion: -0.04,
    luminance: 1.0,
    accentTintHex: 0xffffff,
    ringScale: 0.94,
  },
  [AssistantState.THINKING]: {
    label: 'THINKING',
    descriptor: 'Processing context and reasoning',
    targetShape: 'lattice',
    rotationSpeed: 0.58,
    ringSpeed: 1.05,
    turbulence: 0.72,
    pulseAmplitude: 0.06,
    pulseFrequency: 3.4,
    dispersion: 0.03,
    luminance: 0.96,
    accentTintHex: 0xc8d4e3,
    ringScale: 1.06,
  },
  [AssistantState.EXECUTING]: {
    label: 'EXECUTING',
    descriptor: 'Running structured operation',
    targetShape: 'geodesic',
    rotationSpeed: 0.75,
    ringSpeed: 1.35,
    turbulence: 0.28,
    pulseAmplitude: 0.05,
    pulseFrequency: 4.0,
    dispersion: 0.08,
    luminance: 1.0,
    accentTintHex: 0xf1f5f9,
    ringScale: 1.12,
  },
  [AssistantState.SPEAKING]: {
    label: 'SPEAKING',
    descriptor: 'Transmitting vocal response',
    targetShape: 'torus',
    rotationSpeed: 0.32,
    ringSpeed: 0.64,
    turbulence: 0.42,
    pulseAmplitude: 0.14,
    pulseFrequency: 3.8,
    dispersion: 0.02,
    luminance: 1.0,
    accentTintHex: 0xffffff,
    ringScale: 1.04,
  },
  [AssistantState.ERROR]: {
    label: 'ERROR',
    descriptor: 'Operation interrupted or unconfigured',
    targetShape: 'geodesic',
    rotationSpeed: 0.12,
    ringSpeed: -0.45,
    turbulence: 0.92,
    pulseAmplitude: 0.11,
    pulseFrequency: 6.5,
    dispersion: 0.14,
    luminance: 0.9,
    accentTintHex: 0xfca5a5,
    ringScale: 1.08,
  },
};

const VALID_TRANSITIONS: Record<AssistantState, ReadonlySet<AssistantState>> = {
  [AssistantState.STANDBY]: new Set([
    AssistantState.STANDBY,
    AssistantState.LISTENING,
    AssistantState.THINKING,
    AssistantState.EXECUTING,
    AssistantState.SPEAKING,
    AssistantState.ERROR,
  ]),
  [AssistantState.LISTENING]: new Set([
    AssistantState.STANDBY,
    AssistantState.THINKING,
    AssistantState.EXECUTING,
    AssistantState.SPEAKING,
    AssistantState.ERROR,
  ]),
  [AssistantState.THINKING]: new Set([
    AssistantState.STANDBY,
    AssistantState.LISTENING,
    AssistantState.EXECUTING,
    AssistantState.SPEAKING,
    AssistantState.ERROR,
  ]),
  [AssistantState.EXECUTING]: new Set([
    AssistantState.STANDBY,
    AssistantState.THINKING,
    AssistantState.SPEAKING,
    AssistantState.ERROR,
  ]),
  [AssistantState.SPEAKING]: new Set([
    AssistantState.STANDBY,
    AssistantState.LISTENING,
    AssistantState.THINKING,
    AssistantState.ERROR,
  ]),
  [AssistantState.ERROR]: new Set([
    AssistantState.STANDBY,
    AssistantState.LISTENING,
    AssistantState.THINKING,
    AssistantState.EXECUTING,
    AssistantState.SPEAKING,
  ]),
};

export function canTransition(
  from: AssistantState,
  to: AssistantState,
  force = false,
): boolean {
  if (force) return true;
  return VALID_TRANSITIONS[from].has(to);
}

export function resolveEffectiveShape(
  state: AssistantState,
  override: OrbGeometryMode,
): Exclude<OrbGeometryMode, 'auto'> {
  if (override !== 'auto') {
    return override;
  }
  return STATE_PROFILES[state].targetShape;
}
