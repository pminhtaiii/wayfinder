import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// GHSA-2xrw-5p2q-h55j. Check the resolved graph even when registry audit data is unavailable.
const lock = readFileSync(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8');
const packages = lock.split(/^packages:\s*$/m)[1]?.split(/^snapshots:/m)[0];

test('the pnpm package inventory is readable', () => {
  assert.match(packages ?? '', /^  \S+@\d/m);
});

for (const [major, minMinor, minPatch] of [
  [3, 15, 3],
  [4, 3, 3],
]) {
  test(`js-yaml ${major}.x stays at or above ${major}.${minMinor}.${minPatch}`, () => {
    const entries = packages.matchAll(/^  ['"]?js-yaml@(\d+)\.(\d+)\.(\d+)([^:'"]*)/gm);
    for (const [entry, line, minor, patch, suffix] of entries) {
      if (Number(line) !== major) continue;
      const newer =
        Number(minor) > minMinor || (Number(minor) === minMinor && Number(patch) > minPatch);
      const atFloor =
        Number(minor) === minMinor && Number(patch) === minPatch && !suffix.startsWith('-');
      assert.ok(newer || atFloor, entry.trim());
    }
  });
}
