const BYTES_PER_MS = 32; // Mono PCM16 at 16 kHz.
const PREFIX_MS = 320;
const END_QUIET_MS = 1400;
const CAPTURE_GAP_MS = 1250;

export type LiveInputFrame = {
  start?: boolean;
  audio: Uint8Array[];
  end?: boolean;
};

/** Detect user activity independently of the provider and retain its leading audio. */
export class LiveInputBoundary {
  private active = false;
  private lastFrameAt = 0;
  private quietMs = 0;
  private candidateMs = 0;
  private voiceMs = 0;
  private speechLevel = 0;
  private noiseFloor = 0.004;
  private prefix: Uint8Array[] = [];
  private prefixBytes = 0;

  end(): void {
    this.active = false;
    this.quietMs = 0;
    this.candidateMs = 0;
    this.voiceMs = 0;
    this.speechLevel = 0;
    this.prefix = [];
    this.prefixBytes = 0;
  }

  observe(pcm: Uint8Array, now: number, playbackActive = false): LiveInputFrame {
    this.lastFrameAt = now;
    const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    let squareSum = 0;
    for (let i = 0; i < samples.byteLength; i += 2) squareSum += (samples.getInt16(i, true) / 32768) ** 2;
    const rms = Math.sqrt(squareSum / (samples.byteLength / 2));
    const frameMs = samples.byteLength / BYTES_PER_MS;
    if (!this.active) {
      this.prefix.push(pcm);
      this.prefixBytes += pcm.length;
      while (this.prefix.length > 1 && this.prefixBytes - this.prefix[0].length >= PREFIX_MS * BYTES_PER_MS) {
        this.prefixBytes -= this.prefix.shift()!.length;
      }
      // Echo-cancelled capture remains open for barge-in. Require a stronger onset while audio plays.
      const threshold = playbackActive ? Math.max(0.013, this.noiseFloor * 2.6) : Math.max(0.007, this.noiseFloor * 1.9);
      if (rms >= threshold) this.candidateMs += frameMs;
      else {
        this.candidateMs = Math.max(0, this.candidateMs - frameMs);
        if (!playbackActive) this.noiseFloor = this.noiseFloor * 0.96 + Math.min(rms, 0.009) * 0.04;
      }
      if (this.candidateMs < (playbackActive ? 160 : 120)) return { audio: [] };
      this.active = true;
      this.quietMs = 0;
      this.speechLevel = rms;
      const audio = this.prefix;
      this.prefix = [];
      this.prefixBytes = 0;
      return { start: true, audio };
    }

    // The capture gain changes with real devices. A brief bump must not erase a quiet tail.
    this.speechLevel = Math.max(rms, this.speechLevel * 0.995);
    const quiet = Math.max(0.004, this.noiseFloor * 1.55, Math.min(0.026, this.speechLevel * 0.15));
    if (rms <= quiet) {
      this.quietMs += frameMs;
      this.voiceMs = 0;
    } else {
      this.voiceMs += frameMs;
      if (this.voiceMs >= 120) this.quietMs = 0;
    }
    if (this.quietMs < END_QUIET_MS) return { audio: [pcm] };
    this.end();
    return { audio: [pcm], end: true };
  }

  paused(now: number): boolean {
    return this.active && now - this.lastFrameAt >= CAPTURE_GAP_MS;
  }
}
