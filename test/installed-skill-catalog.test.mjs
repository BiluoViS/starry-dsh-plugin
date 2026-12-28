import assert from 'node:assert/strict';
import test from 'node:test';
import { serveSkillCatalog } from '../lib/dsh/skill-catalog.js';
import { FIXED_ROLE_UNAVAILABLE } from '../lib/dsh/native-fixed-role-store.js';
import { ROLE_RECORD } from '../lib/dsh/role.js';
import { selectionRecord } from './role-fixtures.mjs';

const fixed = { schema: 'starry.installed-role', schemaVersion: 1, pairingId: 'a'.repeat(64), editionId: 'b'.repeat(64), operationId: 'one', titleAtSelection: 'Harbor' };
const native = { name: 'lantern', description: 'Light', source: 'starry', provider: 'starry-role-1', path: '/private/role/SKILL.md', invocation: { modelInvocable: true, userInvocable: true } };
const request = () => new Request('http://localhost/api/starry.skills?session=mine&editionId=ignored&pairingId=ignored');
function fixture(record = fixed) {
  const state = { record, device: 0, cloud: 0 };
  const session = { snapshotEvents: () => state.record ? [{ type: ROLE_RECORD, data: state.record }] : [] };
  state.services = { findSession: () => session, configured: async () => { state.cloud++; throw new Error('unexpected cloud access'); },
    configuredDevice: async (role, id, signal) => {
      state.device++; assert.deepEqual(role, fixed); assert.equal(id, 'mine'); assert.ok(signal instanceof AbortSignal);
      return [{ name: 'lantern', description: 'Light', source: 'role', enabled: true, mounted: false, activation: 'always', skill_snapshot: { files: ['PRIVATE_BYTES'] } }];
    }, cli: async () => [{ name: 'shared-cli', description: 'CLI', source: 'cli', enabled: true, mounted: false }],
    host: async () => [{ ...native, content: 'PRIVATE_BYTES' }, { ...native, source: 'project-dsh', name: 'workspace', provider: 'filesystem', content: 'PRIVATE_BYTES' }],
  };
  return state;
}

test('installed catalog dispatches only the saved device reference, reports the actual native winner, and omits file bodies', async () => {
  const f = fixture();
  const res = await serveSkillCatalog(request(), f.services), data = await res.json();
  assert.equal(res.status, 200); assert.deepEqual(data.role, { editionId: fixed.editionId, title: 'Harbor' });
  assert.equal(f.device, 1); assert.equal(f.cloud, 0);
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE_BYTES|pairingId|operationId|snapshotId/);
  assert.deepEqual(data.skills.filter(s => s.name === 'lantern').map(s => [s.source, s.effective]), [['role', false], ['role', true]]);
  assert.ok(data.skills.some(s => s.name === 'workspace' && s.effective));
});

test('ordinary or retired cloud record does not initiate cloud resolution and cannot expose a stale native role mount', async () => {
  for (const record of [null, selectionRecord()]) {
    const f = fixture(record);
    delete f.services.configured;
    const res = await serveSkillCatalog(request(), f.services), data = await res.json();
    assert.equal(res.status, 200); assert.equal(data.role, null); assert.equal(f.device, 0);
    assert.deepEqual(data.skills.map(s => s.name), ['shared-cli', 'workspace']);
  }
});

test('a denied device lookup neither falls back to cloud nor returns stale native rows or raw diagnostics', async () => {
  const f = fixture();
  f.services.configuredDevice = async () => { throw new Error('PRIVATE_BYTES'); };
  const data = await (await serveSkillCatalog(request(), f.services)).json();
  assert.ok(data.warnings.length); assert.equal(f.cloud, 0); assert.doesNotMatch(JSON.stringify(data), /PRIVATE_BYTES|lantern/);
  delete f.services.configuredDevice;
  const unavailable = await (await serveSkillCatalog(request(), f.services)).json();
  assert.deepEqual(unavailable.skills.map(s => s.name), ['shared-cli', 'workspace']); assert.ok(unavailable.warnings.length);
});

test('late device results never outlive the session/edition/operation/pairing; corrupt device refs never fall back', async () => {
  for (const change of [s => { s.record = { ...fixed, operationId: 'next' }; }, s => { s.record = selectionRecord(); },
    s => { s.record = { ...fixed, editionId: 'c'.repeat(64) }; }, s => { s.record = { ...fixed, pairingId: 'c'.repeat(64) }; },
    s => { s.services.findSession = () => undefined; }]) {
    const f = fixture(); f.services.host = async () => { change(f); return []; };
    const result = await serveSkillCatalog(request(), f.services);
    assert.equal(result.status, 409); assert.doesNotMatch(await result.text(), /Harbor|lantern/);
  }
  const f = fixture({ ...fixed, grant: 'untrusted' });
  const invalid = await serveSkillCatalog(request(), f.services);
  assert.equal(invalid.status, 409); assert.equal(f.device, 0); assert.equal(f.cloud, 0);
});

test("catalog refuses a session that became known-unavailable during an ordinary inventory read",async()=>{
  const f=fixture();
  let selected;
  const services={...f.services,configured:undefined,readSelected:()=>selected,
    cli:async()=>{selected=FIXED_ROLE_UNAVAILABLE;return [];},host:async()=>[]};
  const result=await serveSkillCatalog(request(),services);
  assert.equal(result.status,409);
});
