import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { GaplessPcmPlayer } from '../src/audio/liveAudioSession.ts';

const frame = Buffer.alloc(1920).toString('base64');
const originalAudioContext = globalThis.AudioContext;

class TestSource {
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  startedAt = 0;
  stopped = false;

  connect() {}
  disconnect() {}
  start(at: number) { this.startedAt = at; }
  stop() { this.stopped = true; }
}

function installAudioContext(initialState = 'running') {
  let context!: TestContext;
  class TestContext {
    state = initialState;
    currentTime = 0;
    sampleRate = 48000;
    destination = {};
    sources: TestSource[] = [];
    continueResume?: () => void;

    constructor() { context = this; }
    resume() {
      return new Promise<void>((resolve) => {
        this.continueResume = () => { this.state = 'running'; resolve(); };
      });
    }
    createBuffer(_channels: number, samples: number, rate: number) {
      return { duration: samples / rate, getChannelData: () => new Float32Array(samples) };
    }
    createBufferSource() {
      const source = new TestSource();
      this.sources.push(source);
      return source;
    }
  }
  globalThis.AudioContext = TestContext as unknown as typeof AudioContext;
  return () => context;
}

afterEach(() => { globalThis.AudioContext = originalAudioContext; });

test('buffers initial jitter while keeping ordered PCM chunks contiguous', async () => {
  const audio = installAudioContext();
  const player = new GaplessPcmPlayer(() => {});
  await player.enqueueBase64Pcm(frame, 1, 1, 24000);
  audio().currentTime = 0.105;
  await player.enqueueBase64Pcm(frame, 1, 2, 24000);
  await player.enqueueBase64Pcm(frame, 1, 2, 24000);
  const [first, second] = audio().sources;
  assert.equal(audio().sources.length, 2);
  assert.equal(first.startedAt, 0.12);
  assert.equal(second.startedAt, first.startedAt + first.buffer!.duration);
});

test('an underrun does not end the turn and completion waits for playback to drain', async () => {
  const audio = installAudioContext();
  let idle = 0;
  const events: string[] = [];
  const player = new GaplessPcmPlayer(() => {}, () => { idle++; }, (event) => events.push(event));
  await player.enqueueBase64Pcm(frame, 1, 1);
  audio().sources[0].onended?.();
  assert.equal(idle, 0);
  audio().currentTime = 0.21;
  await player.enqueueBase64Pcm(frame, 1, 2);
  assert.ok(events.includes('underrun'));
  assert.ok(player.finishTurn(1));
  await Promise.resolve();
  assert.equal(idle, 0);
  audio().sources[1].onended?.();
  assert.equal(idle, 1);
  await player.enqueueBase64Pcm(frame, 1, 3);
  assert.equal(audio().sources.length, 2);
});

test('barge-in cancels pending audio and a stale interruption cannot stop the next turn', async () => {
  const audio = installAudioContext('suspended');
  const player = new GaplessPcmPlayer(() => {});
  const pending = player.enqueueBase64Pcm(frame, 1, 1);
  await Promise.resolve();
  assert.equal(player.stopTurn(1), true);
  audio().continueResume?.();
  await pending;
  assert.equal(audio().sources.length, 0);
  await player.enqueueBase64Pcm(frame, 2, 1);
  assert.equal(player.stopTurn(1), false);
  assert.equal(audio().sources[0].stopped, false);
  assert.equal(player.stopTurn(2), true);
  assert.equal(audio().sources[0].stopped, true);
});
