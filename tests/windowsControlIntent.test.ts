import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestsWindowsControl, windowsTargetingError } from '../server/agent/windowsIntent.ts';
import { executeLiveVoiceToolCalls } from '../server/gemini.ts';
import { executeServerTool } from '../server/tools.ts';

test('window and tab navigation cannot fall back to typing or isolated browser tabs', async () => {
  for (const prompt of ['Switch to the other Brave tab', 'Switch to the Type tab']) {
    assert.equal(requestsWindowsControl(prompt), true);
    for (const tool of ['win_ui_type', 'win_ui_shortcut', 'win_browser_tabs']) {
      assert.ok(windowsTargetingError(tool, prompt));
    }
    assert.equal(windowsTargetingError('win_user_browser_tabs', prompt), undefined);
    const outcome = await executeServerTool('win_ui_type', { text: 'other tab' }, { userRequest: prompt });
    assert.equal(outcome.data.errorCode, 'WINDOWS_TARGETING_REQUIRED');
  }
  assert.equal(windowsTargetingError('win_ui_type', 'Type hello in the named field'), undefined);
  assert.equal(windowsTargetingError('win_browser_tabs', 'Switch to the other Playwright tab'), undefined);
  assert.equal(requestsWindowsControl('Set the volume to 25'), true);
});

test('Gemini Live rejects a mistargeted type call before dispatching or requesting approval', async () => {
  const responses: Record<string, unknown>[] = [];
  await executeLiveVoiceToolCalls({
    sessionId: 'windows-targeting-regression',
    userRequest: 'Switch to the reference tab in Brave',
    functionCalls: [{ id: 'wrong', name: 'win_ui_type', args: { text: 'reference' } }],
    notifyClient: () => assert.fail('Unsafe tool call must not reach dispatch'),
    sendToolResponse: ({ functionResponses }) => responses.push(...functionResponses.map(({ response }) => response)),
  });
  assert.equal(responses[0]?.errorCode, 'WINDOWS_TARGET_REQUIRED');
  assert.equal(responses[0]?.verified, false);
});
