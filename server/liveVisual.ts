import type { FunctionResponsePart } from '@google/genai';

/** A single approved Live call may hand its media back to that call in memory. */
export const pendingLiveVisuals = new Map<string, {
  signal: AbortSignal;
  part?: FunctionResponsePart;
  context?: string;
  capturedAt?: unknown;
}>();
