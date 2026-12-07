// Fallback for an active Gemini turn. Normal provider endpointing still wins.
export class LiveInputBoundary {
  private active = false;
  private lastFrameAt = 0;
  private quietMs = 0;
  private peak = 0;
  private candidateMs = 0;
  private noiseFloor = 0.004;

  start(now: number): void {
    this.active = true;
    this.lastFrameAt = now;
    this.quietMs = 0;
    this.peak = 0;
    this.candidateMs = 0;
  }

  end(): void {
    this.active = false;
    this.candidateMs = 0;
  }

  observe(pcm: Uint8Array, now: number, allowLocalStart = true): boolean {
    this.lastFrameAt = now;
    if (!this.active && !allowLocalStart) {
      this.candidateMs = 0;
      return false;
    }
    const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    let squareSum = 0;
    for (let i = 0; i < samples.byteLength; i += 2) squareSum += (samples.getInt16(i, true) / 32768) ** 2;
    const rms = Math.sqrt(squareSum / (samples.byteLength / 2));
    const frameMs = samples.byteLength / 32;
    if (!this.active) {
      // Gemini can omit ACTIVITY_START on the live microphone stream. Require
      // sustained energy above the learned noise floor before arming a flush.
      const speechThreshold = Math.max(0.015, this.noiseFloor * 2.8);
      if (rms > speechThreshold) this.candidateMs += frameMs;
      else {
        this.candidateMs = Math.max(0, this.candidateMs - frameMs / 2);
        this.noiseFloor = this.noiseFloor * 0.96 + Math.min(rms, 0.015) * 0.04;
      }
      if (this.candidateMs < 200) return false;
      this.start(now);
    }
    this.peak = Math.max(this.peak, rms);
    const threshold = Math.max(0.006, Math.min(0.018, Math.max(this.peak * 0.12, this.noiseFloor * 1.5)));
    this.quietMs = rms <= threshold ? this.quietMs + frameMs : 0;
    return this.quietMs >= 1600;
  }

  paused(now: number): boolean {
    return this.active && now - this.lastFrameAt >= 1250;
  }
}
