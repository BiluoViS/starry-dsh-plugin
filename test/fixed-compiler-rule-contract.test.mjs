import assert from 'node:assert/strict';
import test from 'node:test';
import { InjectionCoreWorker } from '../lib/dsh/core-worker.js';
import { ConversationConfig, defaultRolePreset } from '../lib/dsh/conversation-config.js';
import { ROLE_RECORD } from '../lib/dsh/role.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixedRuleVectors, rejectedFixedRules } from './fixed-compiler-rule-vectors.mjs';

test('local rule trials must match the fixed Rust string replacement contract', async t => {
  const worker = new InjectionCoreWorker({ endpoint: () => null, timeoutMs: 2_000 });
  t.after(() => worker.reset());
  for (const { id, text, pattern, flags, replacement, expected } of fixedRuleVectors) {
    const result = await worker.prompt({ texts: [text], rule: { pattern, flags, replacement } });
    assert.deepEqual(result.texts, [expected], id);
  }
  for (const { id, ...rule } of rejectedFixedRules) {
    await assert.rejects(worker.prompt({ texts: ['cat'], rule }), /reject|failed|invalid/i, id);
  }
});

test('local editor text results enforce the aggregate 96000 UTF-16 limit', async t => {
  const worker = new InjectionCoreWorker({ endpoint: () => null, timeoutMs: 2_000 });
  t.after(() => worker.reset());
  const atLimit = Array(4).fill('a'.repeat(24_000));
  const overLimit = [...atLimit, 'b'];
  const rule = { pattern: 'z', flags: 'g', replacement: 'q' };
  assert.deepEqual((await worker.prompt({ texts: atLimit, rule })).texts, atLimit);
  await assert.rejects(worker.prompt({ texts: overLimit, rule }), /reject|limit|failed/i);
  assert.deepEqual((await worker.prompt({ texts: atLimit })).texts, atLimit);
  await assert.rejects(worker.prompt({ texts: overLimit }), /limit/i);
});

test('disposing a pending rule trial rejects it and the editor can recover', async t => {
  const worker = new InjectionCoreWorker({ endpoint: () => null, timeoutMs: 2_000 });
  t.after(() => worker.reset());
  const request = { texts: ['cat'], rule: { pattern: 'cat', flags: 'g', replacement: 'dog' } };
  const pending = worker.prompt(request);
  worker.reset();
  await assert.rejects(pending, /worker stopped|failed/);
  assert.deepEqual((await worker.prompt(request)).texts, ['dog']);
});


// The actual configuration object and route both use the preset contract,
// including no-g and malformed replacement behavior. App asset rules are separate.
test('saved configuration and editor trial reject unsupported fixed templates', async t => {
  const home = await mkdtemp(join(tmpdir(), 'starry-fixed-rule-config-'));
  const store = new ConversationConfig(home, home);
  t.after(async () => { store.dispose(); await rm(home, { recursive: true, force: true }); });
  const role = { schema: 'starry.installed-role', schemaVersion: 1, pairingId: 'a'.repeat(64),
    editionId: 'b'.repeat(64), titleAtSelection: 'Ada', operationId: 'rule-contract' };
  const session = { snapshotEvents: () => [{ type: ROLE_RECORD, data: role }], deriveMessages: () => [] };
  const view = store.view(role, 'fixture');
  const request = body => new Request('https://dsh.example/api/starry.conversation-config?session=fixture', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ selection: view.selection, ...body }),
  });
  const reader = async () => ({ name: 'Ada', description: 'Fixed' });
  const valid = { name: 'test rule', enabled: true, pattern: '(cat)', flags: '', replacement: '{{match}}:$0:$1' };
  const run = body => store.serve(request(body), () => session, reader);
  const trial = await run({ action: 'test', rule: valid, sample: 'cat cat' });
  assert.equal(trial.status, 200);
  assert.deepEqual(await trial.json(), { text: 'cat:$0:cat cat' });
  const invalid = { ...valid, replacement: '$<word>' };
  assert.equal((await run({ action: 'test', rule: invalid, sample: 'cat cat' })).status, 400);
  const config = { ...view.applied, rules: [invalid] };
  assert.equal((await run({ action: 'apply', revision: view.sessionRevision, value: config })).status, 400);
  assert.deepEqual(store.view(role, 'fixture').applied, view.applied);
  assert.equal((await run({ action: 'test', rule: { ...valid, flags: 'g', replacement: 'x'.repeat(2_000) },
    sample: 'cat'.repeat(20) })).status, 413);
});

test('actual configuration rejects oversize macro and post-rule complete results, not partial success', async t => {
  const home = await mkdtemp(join(tmpdir(), 'starry-fixed-rule-budget-'));
  const store = new ConversationConfig(home, home);
  t.after(async () => { store.dispose(); await rm(home, { recursive: true, force: true }); });
  const role = { schema: 'starry.installed-role', schemaVersion: 1, pairingId: 'a'.repeat(64),
    editionId: 'b'.repeat(64), operationId: 'budget-contract', titleAtSelection: 'Ada' };
  const base = store.view(role, 'fixture').applied;
  const roleBlock = defaultRolePreset().blocks.find(block => block.kind === 'role');
  const blocks = (count, length) => [roleBlock, ...Array.from({ length: count }, (_, index) =>
    ({ kind: 'custom', name: 'block ' + index, enabled: true, text: 'a'.repeat(length) }))];
  const config = (count, length, rules = []) => ({
    ...base, preset: { schemaVersion: 1, name: 'budget', blocks: blocks(count, length) }, rules,
  });
  const fields = { name: 'Ada', description: 'Fixed', personality: '' };
  await assert.rejects(store.compile(config(17, 6_000), [], fields), /output exceeds limit/);
  await assert.rejects(store.compile(config(16, 3_000, [
    { name: 'grow', enabled: true, pattern: 'a', flags: 'g', replacement: 'aa' },
  ]), [], fields), /output exceeds limit/);
});
