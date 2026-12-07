import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groundedWebEvidence } from '../server/agent/webEvidence.ts';

test('web evidence retains provider-attributed claims and refuses fabricated or unsafe sources', () => {
  const result = groundedWebEvidence({
    groundingChunks: [
      { web: { title: 'Public source', uri: 'https://example.com/report' } },
      { web: { title: 'Unsafe', uri: 'javascript:alert(1)' } },
      { web: { title: 'Uncited', uri: 'https://example.org/' } },
    ],
    groundingSupports: [
      { groundingChunkIndices: [0], segment: { text: 'The report was published.' } },
      { groundingChunkIndices: [1, 8], segment: { text: 'An unsupported statement.' } },
    ],
  });
  assert.equal(result.findings, 'The report was published. [1]');
  assert.deepEqual(result.sources.map((source) => source.url), ['https://example.com/report']);
  assert.deepEqual(groundedWebEvidence(undefined), { sources: [], findings: '' });
});
