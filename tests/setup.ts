import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Node test files run in separate processes and each receives its own store.
const directory = mkdtempSync(join(tmpdir(), 'ophion-node-test-'));
process.env.PROJECT_X_DATA_DIR = directory;
process.once('exit', () => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
