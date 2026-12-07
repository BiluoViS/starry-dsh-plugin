import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { serveRoleBackground } from '../lib/dsh/role-background.js';
import { ROLE_RECORD } from '../lib/dsh/role.js';
import { BACKGROUND_MAX_BYTES } from '../lib/dsh/background-cache.js';

const role = { schema: 'starry.installed-role', schemaVersion: 1, pairingId: 'a'.repeat(64),
  editionId: 'b'.repeat(64), operationId: 'fixed-role', titleAtSelection: 'Fixture' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR1sAAAAASUVORK5CYII=', 'base64');
const image = { hash: sha(png), bytes: png };
function setup() {
  const state = { selected: role, cloudCalls: 0 };
  state.session = { snapshotEvents: () => [{ type: ROLE_RECORD, data: state.selected }] };
  const forbidden = () => { state.cloudCalls++; throw new Error('cloud path used'); };
  state.get = (read, options = {}, cacheOnly = false) => serveRoleBackground(
    new Request('http://localhost/api/starry.role-background?session=s&editionId=ignored&hash=ignored' + (cacheOnly ? '&cache=1' : ''), options),
    () => state.session, undefined, forbidden, forbidden, forbidden, read);
  return state;
}

test('device requests ignore guest selectors and cloud/cache; conditional responses validate bytes first', async () => {
  const s = setup();
  let calls = 0;
  const read = async (target, signal) => { calls++; assert.deepEqual(target, role); assert.ok(signal instanceof AbortSignal); return image; };
  for (const cacheOnly of [false, true]) {
    const result = await s.get(read, {}, cacheOnly);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('content-type'), 'image/png');
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), png);
    const etag = result.headers.get('etag');
    assert.equal(etag, `"${image.hash}"`);
    const options = { headers: { 'if-none-match': etag } };
    assert.equal((await s.get(read, options, cacheOnly)).status, 304);
    assert.equal((await s.get(async () => ({ hash: image.hash, bytes: Buffer.from('wrong') }), options, cacheOnly)).status, 502);
  }
  assert.equal(calls, 4);
  assert.equal(s.cloudCalls, 0);
});

test('device miss, missing runtime, oversized bytes, unrecognized image and invalid records fail closed', async () => {
  const s = setup();
  assert.equal((await s.get(undefined)).status, 503);
  assert.equal((await s.get(async () => null)).status, 204);
  const html = Buffer.from('<html>not an image</html>');
  for (const result of [{ bytes: png, hash: 'X' }, { bytes: Buffer.alloc(0), hash: image.hash },
    { bytes: html, hash: sha(html) }, { bytes: Buffer.alloc(BACKGROUND_MAX_BYTES + 1), hash: image.hash }]) {
    const reply = await s.get(async () => result);
    assert.equal(reply.status, 502); assert.equal(await reply.text(), '');
  }
  s.selected = { ...role, grant: 'illegal' };
  let reads = 0;
  assert.equal((await s.get(async () => { reads++; return image; })).status, 502);
  assert.equal(reads, 0); assert.equal(s.cloudCalls, 0);
});

test('late device read cannot deliver even a 304 after unpair, reselect, disappearance or replacement', async () => {
  for (const change of [s => { s.selected = { ...role, editionId: 'c'.repeat(64) }; },
    s => { s.selected = { ...role, pairingId: 'c'.repeat(64) }; }, s => { s.selected = { ...role, operationId: 'different' }; },
    s => { s.selected = undefined; }, s => { s.session = { ...s.session }; }]) {
    const s = setup();
    const result = await s.get(async () => { change(s); return image; }, { headers: { 'if-none-match': `"${image.hash}"` } });
    assert.equal(result.status, 404); assert.equal(await result.text(), ''); assert.equal(s.cloudCalls, 0);
  }
  const s = setup(), c = new AbortController();
  const aborted = await s.get(async () => { c.abort(); return image; }, { signal: c.signal });
  assert.equal(aborted.status, 502); assert.equal(await aborted.text(), ''); assert.equal(s.cloudCalls, 0);
});
