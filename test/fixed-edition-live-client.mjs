// Invoked by the isolated App Workspace fixed-edition fixture with a one-time
// ticket on stdin. No real profile, credential file or public service is used.
import assert from 'node:assert/strict';
import { DeviceRoleRuntime } from '../lib/dsh/device-role-runtime.js';
import { ConversationConfig } from '../lib/dsh/conversation-config.js';
import { ROLE_RECORD } from '../lib/dsh/role.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixedRuleVectors, rejectedFixedRules } from './fixed-compiler-rule-vectors.mjs';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { host, ticket, edition } = JSON.parse(Buffer.concat(chunks));
const records = new Map();
const credentials = {
  readRecord: async key => records.get(key),
  modifyRecord: async (key, update) => records.set(key, await update(records.get(key))),
};
const runtime = new DeviceRoleRuntime('isolated-cross-repo-fixture', credentials, async () => host);
try {
  await runtime.pair(host, ticket);
  const step = await runtime.prepare(edition, 'cross-repo-fixture');
  assert.equal(step.graph.title, 'Keeper');
  const result = await runtime.resolve(step, { probe: 'lighthouse' });
  assert.equal(result.entries.find(entry => entry.uid === 'beacon')?.content, 'The lighthouse burns violet.');
  const compile = await runtime.compile(step, {
    blocks: [{ kind: 'role', text: '{{char}}: {{description}}' }],
    user: 'Reader', description: '{{char}}', variables: { excluded: 'not needed' },
    chat: { input: 'not needed' }, rules: [], now: '2026-12-27T00:00:00.000Z',
  });
  assert.deepEqual(compile.texts, ['Keeper: A fixed sea keeper']);
  assert.equal(compile.description, 'Keeper');
  await assert.rejects(runtime.compile({ ...step }, {
    blocks: [{ kind: 'role', text: '{{char}}' }], user: 'Reader', description: '',
    variables: {}, chat: {}, rules: [], now: '2026-12-27T00:00:00.000Z',
  }), /Invalid installed role step/);
  const sharedRequest = (text, rule) => ({
    blocks: [{ kind: 'role', text: '{{char}}' }, { kind: 'custom', text }],
    user: 'Reader', description: '', variables: {}, chat: {},
    now: '2026-12-27T00:00:00.000Z', rules: [rule],
  });
  // Re-use the exact same vectors as the local editor test against the actual
  // native Rust compiler, including explicit invalid replacement semantics.
  for (const { id, text, pattern, flags, replacement, expected } of fixedRuleVectors) {
    const compiled = await runtime.compile(step, sharedRequest(text, { pattern, flags, replacement }));
    assert.equal(compiled.texts[1], expected, id);
  }
  for (const { id, ...rule } of rejectedFixedRules) {
    await assert.rejects(runtime.compile(step, sharedRequest('cat', rule)), undefined, id);
  }
  const oversized = { ...sharedRequest('cat', { pattern: 'z', flags: 'g', replacement: 'q' }),
    blocks: [{ kind: 'role', text: '{{char}}' }, ...Array.from({ length: 5 }, () => ({ kind: 'custom', text: 'a'.repeat(20_000) }))] };
  await assert.rejects(runtime.compile(step, oversized), /output exceeds limit/);
  const home = await mkdtemp(join(tmpdir(), 'starry-cross-repo-config-'));
  const store = new ConversationConfig(home, home);
  try {
    const resource = { ...step.graph.payload.assets[0].content, __snapshotVersion: edition };
    const session = { snapshotEvents: () => [{ type: ROLE_RECORD, data: step.role }], deriveMessages: () => [] };
    const state = store.runtime(step.role, 'fixture', session);
    const actual = await store.compile(state.config, state.defaults, resource,
      { ...state.environment, chat: { ...state.environment.chat, snapshot_version: edition } }, false,
      input => runtime.compile(step, input));
    assert.match(actual.systemText, /Keeper/);
    assert.match(actual.systemText, /A fixed sea keeper/);
    const view = store.view(step.role, 'fixture');
    const makePreview = () => new Request('https://dsh.example/api/starry.conversation-config?session=fixture', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'preview', selection: view.selection }),
    });
    const open = async () => ({ resource, compile: input => runtime.compile(step, input) });
    const read = async () => resource;
    assert.equal((await store.serve(makePreview(), () => session, read)).status, 503);
    const preview = await store.serve(makePreview(), () => session, read, undefined, undefined, open);
    assert.equal(preview.status, 200);
    assert.match((await preview.json()).systemText, /A fixed sea keeper/);
  } finally {
    store.dispose();
    await rm(home, { recursive: true, force: true });
  }
  process.stdout.write('Actual DSH fixed-edition resolve and compile passed.\n');
} finally {
  runtime.dispose();
}
