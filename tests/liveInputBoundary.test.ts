import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LiveInputBoundary } from '../server/liveInputBoundary.ts';

function pcm(amplitude: number): Buffer {
  const frame = Buffer.alloc(1280);
  for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(amplitude, i);
  return frame;
}

const silence = pcm(0);
const noise = pcm(155);
const softSpeech = pcm(440);
const speech = pcm(3500);

test('quiet speech starts one turn and receives the buffered onset', () => {
  const input = new LiveInputBoundary();
  for (let i = 0; i < 15; i += 1) assert.deepEqual(input.observe(noise, i * 40), { audio: [] });
  assert.equal(input.observe(softSpeech, 600).start, undefined);
  assert.equal(input.observe(softSpeech, 640).start, undefined);
  const opened = input.observe(softSpeech, 680);
  assert.equal(opened.start, true);
  assert.ok(opened.audio.length > 3);
  assert.equal(opened.audio.at(-1), softSpeech);
});

test('short pauses stay in the utterance and sustained quiet ends it once', () => {
  const input = new LiveInputBoundary();
  for (let i = 0; i < 3; i += 1) input.observe(speech, i * 40);
  for (let i = 0; i < 20; i += 1) assert.equal(input.observe(silence, 120 + i * 40).end, undefined);
  for (let i = 0; i < 3; i += 1) assert.equal(input.observe(speech, 920 + i * 40).end, undefined);
  for (let i = 0; i < 34; i += 1) assert.equal(input.observe(noise, 1040 + i * 40).end, undefined);
  assert.equal(input.observe(noise, 2400).end, true);
  assert.deepEqual(input.observe(noise, 2440), { audio: [] });
  assert.equal(input.paused(5000), false);
});

test('active capture gaps finish only an open turn and allow the next one', () => {
  const input = new LiveInputBoundary();
  assert.equal(input.paused(2000), false);
  for (let i = 0; i < 3; i += 1) input.observe(speech, 2000 + i * 40);
  assert.equal(input.paused(3329), false);
  assert.equal(input.paused(3330), true);
  input.end();
  assert.equal(input.paused(5000), false);
  for (let i = 0; i < 2; i += 1) assert.equal(input.observe(speech, 5000 + i * 40).start, undefined);
  assert.equal(input.observe(speech, 5080).start, true);
});

test('weak echo stays quiet and sustained near-end speech can interrupt', () => {
  const input = new LiveInputBoundary();
  for (let i = 0; i < 15; i += 1) assert.equal(input.observe(noise, i * 40, true).start, undefined);
  for (let i = 0; i < 3; i += 1) assert.equal(input.observe(speech, 600 + i * 40, true).start, undefined);
  assert.equal(input.observe(speech, 720, true).start, true);
});

test('a hot physical input can finish over room noise and short impulses', () => {
  const input = new LiveInputBoundary();
  const loudSpeech = pcm(4600);
  const room = pcm(390);
  for (let i = 0; i < 10; i += 1) input.observe(loudSpeech, i * 40);
  let ends = 0;
  for (let i = 0; i < 42; i += 1) {
    if (input.observe(i === 9 || i === 22 ? loudSpeech : room, (i + 10) * 40).end) ends += 1;
  }
  assert.equal(ends, 1);
});
