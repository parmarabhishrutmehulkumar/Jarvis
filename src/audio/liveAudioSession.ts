export function float32ToPcm16Base64(float32: Float32Array): {
  base64: string;
  rms: number;
} {
  const buffer = new ArrayBuffer(float32.length * 2);
  const view = new DataView(buffer);
  let sumSq = 0;

  for (let i = 0; i < float32.length; i++) {
    const clamped = Math.max(-1, Math.min(1, float32[i]));
    sumSq += clamped * clamped;
    const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    view.setInt16(i * 2, int16, true);
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }

  return {
    base64: btoa(binary),
    rms: Math.sqrt(sumSq / Math.max(1, float32.length)),
  };
}

export function base64Pcm16ToFloat32(base64: string): {
  samples: Float32Array;
  rms: number;
} {
  const binary = atob(base64);
  const byteLength = binary.length;
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  const view = new DataView(bytes.buffer);
  const sampleCount = Math.floor(byteLength / 2);
  const samples = new Float32Array(sampleCount);
  let sumSq = 0;

  for (let i = 0; i < sampleCount; i++) {
    const int16 = view.getInt16(i * 2, true);
    const f = int16 / 32768;
    samples[i] = f;
    sumSq += f * f;
  }

  return {
    samples,
    rms: Math.sqrt(sumSq / Math.max(1, sampleCount)),
  };
}

export type AudioTrace = (event: string, fields?: Record<string, string | number | boolean>) => void;

export const AUDIO_TRACE_PREFIX = '[ophion-audio] ';

export function createAudioTrace(surface: 'electron' | 'dashboard') {
  let enabled = false;
  const trace: AudioTrace = (event, fields = {}) => {
    if (!enabled) return;
    console.debug(AUDIO_TRACE_PREFIX + JSON.stringify({
      timestamp: new Date().toISOString(),
      monotonicMs: Math.round(performance.now()),
      surface,
      event,
      ...fields,
    }));
  };
  return { trace, enable: () => { enabled = true; } };
}

const START_LEAD_SECONDS = 0.12;
const SCHEDULE_MARGIN_SECONDS = 0.005;

export class GaplessPcmPlayer {
  private ctx: AudioContext | null = null;
  private nextStartTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private pending: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private turn = 0;
  private finishRequested = false;
  private completed = false;
  private cancelledThrough = 0;
  private sequence = 0;
  private disposed = false;

  constructor(
    private readonly onLevel: (level: number) => void,
    private readonly onPlaybackIdle?: () => void,
    private readonly trace?: AudioTrace,
  ) {}

  public enqueueBase64Pcm(base64: string, turn = 1, sequence?: number, sampleRate = 24000): Promise<void> {
    if (this.disposed || turn <= this.cancelledThrough || turn < this.turn) return Promise.resolve();
    if (turn !== this.turn) {
      this.turn = turn;
      this.finishRequested = false;
      this.completed = false;
      this.sequence = 0;
    }
    if (this.finishRequested || (sequence !== undefined && sequence <= this.sequence)) {
      this.trace?.('chunk_discarded', { turn, sequence: sequence ?? 0 });
      return Promise.resolve();
    }
    if (sequence !== undefined && this.sequence && sequence !== this.sequence + 1) {
      this.trace?.('sequence_gap', { turn, expected: this.sequence + 1, actual: sequence });
    }
    this.sequence = sequence ?? this.sequence + 1;
    const generation = this.generation;
    const operation = this.pending.then(async () => {
      if (generation !== this.generation || this.disposed) return;
      const ctx = this.ctx ??= new AudioContext();
      if (ctx.state === 'suspended') await ctx.resume();
      if (generation !== this.generation || this.disposed) return;

      const { samples, rms } = base64Pcm16ToFloat32(base64);
      if (!samples.length) return;
      const buffer = ctx.createBuffer(1, samples.length, sampleRate);
      buffer.getChannelData(0).set(samples);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);

      const now = ctx.currentTime;
      const queueDepthMs = Math.round(Math.max(0, this.nextStartTime - now) * 1000);
      const hasSchedule = this.nextStartTime > 0;
      const missedDeadline = hasSchedule && this.nextStartTime < now + SCHEDULE_MARGIN_SECONDS;
      if (missedDeadline) this.trace?.('underrun', {
        turn, lateMs: Math.round((now - this.nextStartTime) * 1000), queuedSources: this.activeSources.size,
      });
      const startAt = !hasSchedule || missedDeadline ? now + START_LEAD_SECONDS : this.nextStartTime;
      this.nextStartTime = startAt + buffer.duration;
      this.activeSources.add(source);
      this.trace?.('chunk_scheduled', {
        turn, sequence: sequence ?? 0, queueDepthMs, frames: samples.length, sampleRate,
        outputSampleRate: ctx.sampleRate, leadMs: Math.round((startAt - now) * 1000),
      });
      this.onLevel(Math.min(1, rms * 3.2));

      source.onended = () => {
        source.disconnect();
        if (generation !== this.generation || !this.activeSources.delete(source)) return;
        if (!this.activeSources.size) {
          this.onLevel(0);
          this.markDrained();
        }
      };
      source.start(startAt);
    });
    this.pending = operation.catch(() => {});
    return operation;
  }

  public finishTurn(turn: number): boolean {
    if (turn !== this.turn || turn <= this.cancelledThrough || this.finishRequested) return false;
    this.finishRequested = true;
    const generation = this.generation;
    void this.pending.then(() => {
      if (generation === this.generation && turn === this.turn) {
        this.completed = true;
        this.markDrained();
      }
    });
    return true;
  }

  public isPlaying(): boolean {
    return this.turn !== 0;
  }

  private markDrained(): void {
    if (!this.completed || this.activeSources.size || !this.turn) return;
    this.trace?.('turn_drained', { turn: this.turn });
    this.cancelledThrough = Math.max(this.cancelledThrough, this.turn);
    this.turn = 0;
    this.finishRequested = false;
    this.completed = false;
    this.nextStartTime = 0;
    this.onPlaybackIdle?.();
  }

  public stopTurn(turn: number): boolean {
    this.cancelledThrough = Math.max(this.cancelledThrough, turn);
    if (this.turn > turn) return false;
    const stopped = this.turn !== 0;
    this.stopAll();
    return stopped;
  }

  public stopAll(): void {
    this.generation++;
    this.pending = Promise.resolve();
    this.turn = 0;
    this.finishRequested = false;
    this.completed = false;
    this.nextStartTime = 0;
    for (const source of this.activeSources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    this.activeSources.clear();
    this.onLevel(0);
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    this.stopAll();
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== 'closed') await ctx.close().catch(() => undefined);
  }
}

export function speakWithBrowserSynthesis(
  text: string,
  callbacks?: {
    onStart?: () => void;
    onEnd?: () => void;
    onError?: () => void;
  },
): boolean {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return false;
  }

  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 1.02;
  utterance.pitch = 0.96;

  utterance.onstart = () => callbacks?.onStart?.();
  utterance.onend = () => callbacks?.onEnd?.();
  utterance.onerror = () => callbacks?.onError?.();

  window.speechSynthesis.speak(utterance);
  return true;
}

export function cancelBrowserSynthesis(): void {
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}

export function playActivationChime(): void {
  if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return;
  try {
    const ctx = new AudioContext();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(587.33, now); // D5
    osc.frequency.exponentialRampToValueAtTime(880, now + 0.09); // A5
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.17);
    osc.onended = () => {
      void ctx.close().catch(() => undefined);
    };
  } catch {
    // Ignore autoplay / audio context restrictions cleanly
  }
}

export function playStandbyChime(): void {
  if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return;
  try {
    const ctx = new AudioContext();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(659.25, now); // E5
    osc.frequency.exponentialRampToValueAtTime(440, now + 0.12); // A4
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.06, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.19);
    osc.onended = () => {
      void ctx.close().catch(() => undefined);
    };
  } catch {
    // Ignore autoplay restrictions cleanly
  }
}
