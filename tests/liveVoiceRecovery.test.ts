import { LiveServerMessage, type LiveConnectParameters } from '@google/genai';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { WebSocket } from 'ws';
import { handleLiveVoiceSocket } from '../server/gemini.ts';

class BrowserSocket extends EventEmitter {
  readyState = 1;
  replies: Record<string, unknown>[] = [];

  send(payload: string) {
    this.replies.push(JSON.parse(payload));
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

async function openVoiceBridge() {
  const browser = new BrowserSocket();
  const retries: { text?: string }[] = [];
  let receive!: (message: LiveServerMessage) => void;
  const provider = {
    live: {
      async connect(options: LiveConnectParameters) {
        receive = options.callbacks.onmessage;
        return {
          sendRealtimeInput: (input: { text?: string }) => retries.push(input),
          sendToolResponse() {},
          close() {},
        };
      },
    },
  };
  await handleLiveVoiceSocket(browser as unknown as WebSocket, { sessionId: 'voice-recovery-test' }, provider);
  return {
    browser,
    submit: () => browser.emit('message', JSON.stringify({ text: 'Fixture question' })),
    receive: (message: Omit<LiveServerMessage, 'text' | 'data'>) => receive(Object.assign(new LiveServerMessage(), message)),
    retries,
  };
}

test('retries an empty heard turn once before returning the audible reply', async (t) => {
  const { browser, receive, retries, submit } = await openVoiceBridge();
  t.after(() => browser.close());
  submit();
  receive({ serverContent: {
    modelTurn: { parts: [{ inlineData: { data: 'AAA=', mimeType: 'audio/pcm;rate=24000' } }] },
    turnComplete: true,
  } });
  assert.deepEqual(retries, [{ text: 'Fixture question' }, { text: 'Fixture question' }]);
  assert.deepEqual(browser.replies.map((reply) => reply.type), ['ready']);

  receive({ serverContent: {
    modelTurn: { parts: [{ inlineData: { data: 'AAD/fxA=', mimeType: 'audio/pcm;rate=24000' } }] },
  } });
  receive({ serverContent: {
    modelTurn: { parts: [{ inlineData: { data: 'AAD/fxAA', mimeType: 'audio/pcm;rate=24000' } }] },
    outputTranscription: { text: 'Fixture answer' },
    turnComplete: true,
  } });
  assert.deepEqual(browser.replies.map((reply) => reply.type), ['ready', 'outputTranscript', 'audio', 'turnComplete']);
  assert.equal(browser.replies.at(-1)?.turn, 1);
});

test('reports a second empty reply and stops without repeating the prompt again', async (t) => {
  const { browser, receive, retries, submit } = await openVoiceBridge();
  t.after(() => browser.close());
  submit();
  receive({ serverContent: { turnComplete: true } });
  receive({ serverContent: { turnComplete: true } });
  assert.equal(retries.length, 2);
  assert.equal(browser.replies.at(-1)?.code, 'LIVE_EMPTY_REPLY');
  assert.equal(browser.readyState, 3);
});

test('delivers Gemini’s transcript and reports that it supplied no speech', async (t) => {
  const { browser, receive, retries, submit } = await openVoiceBridge();
  t.after(() => browser.close());
  submit();
  receive({ serverContent: { outputTranscription: { text: 'Fixture answer' }, turnComplete: true } });
  assert.equal(retries.length, 1);
  assert.equal(browser.replies.at(-2)?.text, 'Fixture answer');
  assert.equal(browser.replies.at(-1)?.textOnly, true);
});

test('keeps the reply deadline alive when audio starts but the turn never completes', async (t) => {
  const { browser, receive, submit } = await openVoiceBridge();
  t.after(() => browser.close());
  const realSetTimeout = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  t.mock.method(globalThis, 'setTimeout', (handler: () => void, milliseconds: number) => {
    if (milliseconds === 18_000) {
      expire = handler;
      deadline = realSetTimeout(handler, milliseconds);
      return deadline;
    }
    return realSetTimeout(handler, milliseconds);
  });
  submit();
  assert.ok(deadline);
  const refresh = t.mock.method(deadline, 'refresh');
  receive({ serverContent: {
    modelTurn: { parts: [{ inlineData: { data: 'AAD/fxAA', mimeType: 'audio/pcm;rate=24000' } }] },
  } });
  assert.equal(refresh.mock.callCount(), 1);
  expire?.();
  assert.equal(browser.replies.at(-1)?.code, 'LIVE_RESPONSE_TIMEOUT');
  assert.match(String(browser.replies.at(-1)?.message), /before finishing/);
});
