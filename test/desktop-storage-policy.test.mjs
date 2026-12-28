import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import * as policy from '../scripts/desktop-storage-policy.mjs';
import { verifyPluginFiles } from '../scripts/verify-stock-host.mjs';

test('desktop policy checker has only read and verify operations', () => {
  assert.deepEqual(Object.keys(policy).sort(), ['readDesktopMain', 'verifyDesktopStorage']);
});

test('unknown and ambiguous host managers are rejected without guessing', async () => {
  const manager = 'var DesktopBrowserGuests = class {};\n//#endregion\n';
  for (const source of ['different host', manager + manager]) {
    await assert.rejects(policy.verifyDesktopStorage(source), /boundary/);
  }
});

test('distribution rejects guest partition overrides and historical patch helpers', () => {
  for (const text of ['persist:starry-site-', 'desktopStoragePatch', 'patchDesktopBrowserStorage', 'desktop-storage-policy']) {
    assert.throws(() => verifyPluginFiles([{ path: 'client/index.js' }], () => text), /storage override/);
  }
});

const archive = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar';
test('installed desktop allows separate page and consent leases in the same approved partition', {
  skip: !existsSync(archive),
}, async () => {
  await policy.verifyDesktopStorage(policy.readDesktopMain(archive));
});
