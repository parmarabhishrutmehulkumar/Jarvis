import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalKey } from '../server/agent/approval.ts';
import { approveAgentRun } from '../server/agent/orchestrator.ts';
import type { AgentExecutionRun } from '../server/agent/types.ts';
import { defaultCompanionClient } from '../server/companion/client.ts';
import { setCompanionConnectionFlag } from '../server/companion/state.ts';
import { executeLiveVoiceToolCalls } from '../server/gemini.ts';
import { pendingLiveVisuals } from '../server/liveVisual.ts';
import { getAgentRun } from '../server/storage.ts';

test('the approved Live call receives its image as a part without persisting the bytes', async (t) => {
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'fixture-key';
  setCompanionConnectionFlag(true);
  t.after(() => {
    setCompanionConnectionFlag(false);
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  });
  const fixture = 'bm90IGEgcGVyc2lzdGVkIHNjcmVlbnNob3Q=';
  const capture = t.mock.method(defaultCompanionClient, 'captureVisualObservation', async () => ({
    ok: true as const, summary: 'Captured fixture', data: { capturedAt: 'fixture' },
    image: { mimeType: 'image/png', data: fixture }, context: '{}',
  }));
  let publish!: (run: AgentExecutionRun) => void;
  const published = new Promise<AgentExecutionRun>((resolve) => { publish = resolve; });
  const replies: { id?: string; parts?: unknown[] }[] = [];
  const execution = executeLiveVoiceToolCalls({
    functionCalls: [{ id: 'image-call', name: 'analyze_screen_multimodal', args: { question: 'What color is the fixture?' } }],
    sessionId: 'live-screen-fixture',
    approvalSignal: () => new AbortController().signal,
    notifyClient: (message) => { if (message.type === 'approvalRequired') publish(message.run as AgentExecutionRun); },
    sendToolResponse: (result) => { replies.push(...result.functionResponses); },
  });
  const pending = await published;
  assert.equal(capture.mock.callCount(), 0);
  await approveAgentRun(pending.id, undefined, approvalKey(pending.pendingApproval));
  await execution;
  const reply = replies[0];
  assert.equal(reply.id, 'image-call');
  assert.match(JSON.stringify(reply.parts), new RegExp(fixture));
  assert.equal(JSON.stringify(await getAgentRun(pending.id)).includes(fixture), false);
  assert.equal(pendingLiveVisuals.has(pending.id), false);
});
