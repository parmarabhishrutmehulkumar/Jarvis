import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RuntimeEnvironmentObserver, recordSessionObservation, recordVerifiedToolObservation } from '../server/context/adapters.ts';
import { assembleEngineeredContext } from '../server/context/retrieval.ts';
import { getSessionSnapshot } from '../server/context/sessionStore.ts';

test('a follow-up selects recent verified references and omits stale or private observations', async () => {
  const sessionId = 'showcase-reference-fixture';
  const stale = recordSessionObservation(sessionId, { source: 'workspace', label: 'Stale fixture', summary: 'A stale file path' });
  stale.observedAt = new Date(Date.now() - 8 * 60_000).toISOString();
  recordVerifiedToolObservation(sessionId, 'win_open_path', { path: 'C:\\Fixture\\CurrentReport.txt' });
  recordSessionObservation(sessionId, { source: 'workspace', label: 'Private fixture', summary: 'hidden fixture', sensitivity: 'private' });
  const observations = await new RuntimeEnvironmentObserver(sessionId).capture();
  const result = assembleEngineeredContext({ prompt: 'Open that file', workingMemory: await getSessionSnapshot(sessionId),
    memories: [], observations, tasks: [], tools: [], includeMemoryContext: false });
  assert.match(result.systemInstruction, /CurrentReport\.txt/);
  assert.doesNotMatch(result.systemInstruction, /stale file path|hidden fixture/);
  assert.equal((await new RuntimeEnvironmentObserver('wrong-session').capture()).some((obs) => obs.summary.includes('CurrentReport')), false);
});
