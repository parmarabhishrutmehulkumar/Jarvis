import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { defaultCapabilityRegistry } from '../server/agent/registry.ts';
import {
  claimDueReminders, commandOverview, parseInstantCommand, recordCompletedTextUsage,
  runInstantCommand, saveRoutine, scheduleReminder, textBudgetReached,
} from '../server/commands/center.ts';
import { commandCenterRouter } from '../server/commands/routes.ts';
import { updateCommandCenter } from '../server/storage.ts';

test('local command parsing preserves payloads and leaves filesystem and compound actions to their owning routes', () => {
  assert.deepEqual(parseInstantCommand('Remind me in 20 minutes to Call Neha'), {
    kind: 'schedule', text: 'Call Neha', delayMs: 1_200_000, timer: false,
  });
  assert.equal(parseInstantCommand('set a timer for 30s')?.kind, 'schedule');
  assert.equal(parseInstantCommand('वॉल्यूम ४० कर दो')?.kind, 'steps');
  assert.equal(parseInstantCommand('set volume to 105%'), null);
  assert.equal(parseInstantCommand('open Documents/report.pdf'), null);
  assert.equal(parseInstantCommand('set volume to 40 and open Clock'), null);
});

test('reminders persist and concurrent claims deliver each due record once', async () => {
  const now = Date.now();
  const item = await scheduleReminder('Fixture', 5000, false, now);
  assert((await commandOverview()).reminders.some((entry) => entry.id === item.id));
  assert.deepEqual(await claimDueReminders(now + 4999), []);
  const claims = await Promise.all([claimDueReminders(now + 5000), claimDueReminders(now + 5000)]);
  assert.deepEqual(claims.flat().map((entry) => entry.id), [item.id]);
  assert.deepEqual(await claimDueReminders(now + 10000), []);
  await assert.rejects(() => scheduleReminder('Invalid', Infinity), /between five seconds/);
});

test('a routine stops at existing registry approval and its editor rejects other action classes', async () => {
  const actions: string[] = [];
  defaultCapabilityRegistry.register({
    name: 'win_volume', description: 'Volume fixture', category: 'windows_companion',
    inputSchema: { type: 'object', properties: { action: { type: 'string', description: 'Action' } } },
    requiredPermissions: [], riskLevel: 'low', availability: 'available', timeoutMs: 2000, mutating: true,
    cloudExposureSafe: true, outputDescription: 'Fixture',
    handler: async () => { actions.push('volume'); return { ok: true, summary: 'Muted', data: { verified: true } }; },
    verifyResult: async () => ({ verified: true, evidence: 'Fixture' }),
  });
  defaultCapabilityRegistry.register({
    name: 'win_launch_app', description: 'Launch fixture', category: 'windows_companion',
    inputSchema: { type: 'object', properties: { appName: { type: 'string', description: 'App name' } } },
    requiredPermissions: [], riskLevel: 'high', availability: 'available', timeoutMs: 2000, mutating: true,
    cloudExposureSafe: true, outputDescription: 'Fixture',
    handler: async () => { actions.push('launch'); return { ok: true, summary: 'Launched', data: {} }; },
  });
  await assert.rejects(() => saveRoutine('Blocked', [{ type: 'app', app: 'PowerShell' }]), /allowed exact/);
  await assert.rejects(() => saveRoutine('Blocked', [{ type: 'win_manage_file' }]), /Use volume/);
  const routine = await saveRoutine('Fixture focus', [{ type: 'mute' }, { type: 'app', app: 'Clock' }]);
  const result = await runInstantCommand(`run routine ${routine.name}`, {
    sessionId: 'fixture-command', signal: new AbortController().signal, enabled: () => true,
  });
  assert.equal(result?.run?.state, 'AWAITING_APPROVAL');
  assert.deepEqual(actions, ['volume']);
  assert.match(result.message, /1 of 2 steps verified/);
});

test('only configured rates contribute to the daily completed-text estimate', async (t) => {
  const previous = process.env.OPHION_PRICING_JSON;
  t.after(() => {
    if (previous === undefined) delete process.env.OPHION_PRICING_JSON;
    else process.env.OPHION_PRICING_JSON = previous;
  });
  process.env.OPHION_PRICING_JSON = JSON.stringify({ fixture: { input: 1, output: 4 } });
  await updateCommandCenter((state) => { state.dailyCapUsd = 0.02; });
  await recordCompletedTextUsage('unknown', 10000, 10000);
  assert.equal(await textBudgetReached(), false);
  await recordCompletedTextUsage('fixture', 10000, 5000);
  assert.equal(await textBudgetReached(), true);
  const { usage } = await commandOverview();
  assert.equal(usage[0].estimatedUsd, 0.03);
  assert.equal(usage[0].unpriced, 1);
});

test('Command Center handles bad input and rejects cross-origin state changes', async (t) => {
  const app = express();
  app.use(express.json());
  app.use('/commands', commandCenterRouter({ trusted: () => true, enabled: () => true }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const post = (headers: Record<string, string>, body: object) => fetch(`${origin}/commands/reminders`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await post({ Origin: 'http://untrusted.example' }, { text: 'blocked', delayMs: 5000 })).status, 403);
  assert.equal((await post({ Origin: origin }, { text: 'invalid', delayMs: 1 })).status, 400);
  assert.equal((await post({ Origin: origin }, { text: 'valid', delayMs: 5000 })).status, 201);
});
