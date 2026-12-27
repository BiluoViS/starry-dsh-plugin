// Invoked by the isolated App Workspace fixed-edition fixture with a one-time
// ticket on stdin. No real profile, credential file or public service is used.
import assert from 'node:assert/strict';
import { DeviceRoleRuntime } from '../lib/dsh/device-role-runtime.js';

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
  process.stdout.write('Actual DSH fixed-edition resolve and compile passed.\n');
} finally {
  runtime.dispose();
}
