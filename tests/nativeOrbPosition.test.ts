import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

test('the native orb centers in monitor coordinates and retains valid saved settings', () => {
  const main = new URL('../desktop/main.cjs', import.meta.url);
  const require = createRequire(main);
  const primary = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const secondary = { bounds: { x: -1280, y: -100, width: 1280, height: 900 }, workArea: { x: -1280, y: -100, width: 1280, height: 860 }, scaleFactor: 1.5 };
  let saved: unknown;
  const context = {
    __dirname: fileURLToPath(new URL('.', main)),
    require: (id: string) => {
      if (id === 'electron') return {
        app: { setName() {}, setPath() {}, commandLine: { appendSwitch() {} }, requestSingleInstanceLock: () => false, quit() {}, getPath: () => '' },
        screen: { getCursorScreenPoint: () => ({ x: -200, y: 100 }), getDisplayNearestPoint: () => secondary,
          getAllDisplays: () => [primary, secondary], getDisplayMatching: () => primary },
      };
      if (id === 'node:fs') return { mkdirSync() {}, readFileSync: () => JSON.stringify(saved) };
      if (id === './approvalWindow.cjs') return {};
      return require(id);
    },
  };
  const getBounds = runInNewContext(`${readFileSync(main, 'utf8')}\ngetOrbBounds`, context) as () => object;
  assert.deepEqual({ ...getBounds() }, { x: -880, y: 110, width: 480, height: 480 });
  saved = { version: 3, x: 1044, y: 370, size: 320 };
  assert.deepEqual({ ...getBounds() }, { x: -880, y: 110, width: 480, height: 480 });
  saved = { version: 3, x: 100, y: 200, size: 410 };
  assert.deepEqual({ ...getBounds() }, { x: -880, y: 110, width: 480, height: 480 });
  saved = { version: 4, x: 100, y: 200, size: 410 };
  assert.deepEqual({ ...getBounds() }, { x: 100, y: 200, width: 410, height: 410 });
  saved = { version: 4, x: 9000, y: 9000, size: 500 };
  assert.deepEqual({ ...getBounds() }, { x: -890, y: 100, width: 500, height: 500 });
});
