import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRoutineWindowsCommand, requestsWindowsControl, windowsTargetingError } from '../server/agent/windowsIntent.ts';
import { executeLiveVoiceToolCalls } from '../server/gemini.ts';
import { executeServerTool } from '../server/tools.ts';
import { diagnoseFailure } from '../server/recovery/classifier.ts';

test('routine Windows routing distinguishes installed app names, file commands and multi-step requests', () => {
  assert.deepEqual(parseRoutineWindowsCommand('Open WhatsApp')?.args, { appName: 'WhatsApp', exact: true });
  assert.equal(parseRoutineWindowsCommand('Open report.pdf'), undefined);
  assert.equal(parseRoutineWindowsCommand('Open Paint and then type hello'), undefined);
  assert.deepEqual(parseRoutineWindowsCommand('Find file report.pdf on R:\\')?.args, { query: 'report.pdf', path: 'R:\\' });
  assert.equal(parseRoutineWindowsCommand('Set volume to 23%')?.args.level, 23);
  assert.equal(parseRoutineWindowsCommand('Summarize the local PDF "C:\\Reports\\Q1.pdf"')?.toolName, 'win_read_document');
});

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

test('Windows diagnostics distinguish focus, target, provider support, and verified integrity mismatches', () => {
  const failure = {
    component: 'windows_companion' as const,
    capabilityOrService: 'win_ui_shortcut',
    message: 'Windows GUI request failed',
  };
  assert.equal(diagnoseFailure({ ...failure, errorCode: 'FOREGROUND_DENIED' }).category, 'capability_unavailable');
  assert.equal(diagnoseFailure({ ...failure, errorCode: 'WINDOW_TARGET_CHANGED' }).category, 'validation_error');
  assert.equal(diagnoseFailure({ ...failure, errorCode: 'UIA_PATTERN_UNSUPPORTED', statusCode: 501 }).category, 'capability_unavailable');
  assert.equal(diagnoseFailure({ ...failure, errorCode: 'WINDOWS_INPUT_REJECTED' }).retryable, false);
  assert.equal(diagnoseFailure({ ...failure, errorCode: 'WINDOWS_INTEGRITY_MISMATCH' }).category, 'auth_or_permission');
});

test('clipboard reads and writes require distinct user intent', () => {
  assert.equal(windowsTargetingError('win_clipboard_read', 'Explain what I just copied'), undefined);
  assert.ok(windowsTargetingError('win_clipboard_write', 'Explain what I just copied'));
  assert.equal(windowsTargetingError('win_clipboard_write', 'Summarize this and copy the result'), undefined);
  assert.ok(windowsTargetingError('win_clipboard_read', 'Tell me a joke'));
});
