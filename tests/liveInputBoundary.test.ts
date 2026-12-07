import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LiveInputBoundary } from '../server/liveInputBoundary.ts';

const silence = Buffer.alloc(1280);
const speech = Buffer.alloc(1280);
for (let i = 0; i < speech.length; i += 2) speech.writeInt16LE(3500, i);

test('sustained quiet only ends an active turn and does not split short speech pauses', () => {
  const input = new LiveInputBoundary();
  assert.equal(input.observe(silence, 0), false);
  input.start(40);
  input.observe(speech, 80);
  for (let i = 0; i < 35; i += 1) assert.equal(input.observe(silence, 120 + i * 40), false);
  assert.equal(input.observe(speech, 1520), false);
  for (let i = 0; i < 39; i += 1) assert.equal(input.observe(silence, 1560 + i * 40), false);
  assert.equal(input.observe(silence, 3120), true);
  input.end();
  assert.equal(input.observe(silence, 3160), false);
  assert.equal(input.paused(6000), false);
});

test('an active PCM stream pause is detected without leaking state into the next turn', () => {
  const input = new LiveInputBoundary();
  input.start(100);
  input.observe(speech, 200);
  assert.equal(input.paused(1440), false);
  assert.equal(input.paused(1450), true);
  input.end();
  input.start(1500);
  assert.equal(input.paused(1510), false);
});

test('local speech can arm one flush even when Gemini never reports activity', () => {
  const input = new LiveInputBoundary();
  assert.equal(input.observe(speech, 0), false);
  for (let i = 0; i < 50; i += 1) assert.equal(input.observe(silence, 40 + i * 40), false);
  for (let i = 0; i < 7; i += 1) assert.equal(input.observe(speech, 2040 + i * 40), false);
  for (let i = 0; i < 39; i += 1) assert.equal(input.observe(silence, 2320 + i * 40), false);
  assert.equal(input.observe(silence, 3880), true);
  input.end();
  assert.equal(input.observe(silence, 3920), false);
});
