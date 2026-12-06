class MicCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(Math.round(sampleRate * 0.04));
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    let cursor = 0;
    while (cursor < input.length) {
      const length = Math.min(input.length - cursor, this.frame.length - this.offset);
      this.frame.set(input.subarray(cursor, cursor + length), this.offset);
      cursor += length;
      this.offset += length;
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame, [this.frame.buffer]);
        this.frame = new Float32Array(Math.round(sampleRate * 0.04));
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('ophion-mic-capture', MicCaptureProcessor);
