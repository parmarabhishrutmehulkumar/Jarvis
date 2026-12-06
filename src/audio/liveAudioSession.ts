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

export class GaplessPcmPlayer {
  private ctx: AudioContext | null = null;
  private nextStartTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private onLevel: (level: number) => void;
  private onPlaybackIdle?: () => void;

  constructor(onLevel: (level: number) => void, onPlaybackIdle?: () => void) {
    this.onLevel = onLevel;
    this.onPlaybackIdle = onPlaybackIdle;
  }

  public async enqueueBase64Pcm(base64: string): Promise<void> {
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioContext({ sampleRate: 24000 });
      this.nextStartTime = this.ctx.currentTime;
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    const { samples, rms } = base64Pcm16ToFloat32(base64);
    if (samples.length === 0) return;

    const audioBuffer = this.ctx.createBuffer(1, samples.length, 24000);
    audioBuffer.getChannelData(0).set(samples);

    const source = this.ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.ctx.destination);

    const startAt = Math.max(this.ctx.currentTime + 0.015, this.nextStartTime);
    this.nextStartTime = startAt + audioBuffer.duration;
    this.activeSources.add(source);

    this.onLevel(Math.min(1, rms * 3.2));

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0) {
        this.onLevel(0);
        this.onPlaybackIdle?.();
      }
    };

    source.start(startAt);
  }

  public stopAll(): void {
    for (const src of this.activeSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already stopped
      }
    }
    this.activeSources.clear();
    if (this.ctx && this.ctx.state !== 'closed') {
      this.nextStartTime = this.ctx.currentTime;
    }
    this.onLevel(0);
  }

  public async dispose(): Promise<void> {
    this.stopAll();
    if (this.ctx && this.ctx.state !== 'closed') {
      await this.ctx.close().catch(() => undefined);
    }
    this.ctx = null;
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