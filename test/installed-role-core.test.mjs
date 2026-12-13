import test from 'node:test';
import { exerciseDesktopCutover, exerciseInstalledHooks, hasDesktopHooks } from './installed-role-hooks.test.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { WorkspaceEditionReader } from '../lib/dsh/workspace-edition-reader.js';
import { loadInstalledRole } from '../lib/dsh/installed-role.js';
import { InjectionCoreWorker } from '../lib/dsh/core-worker.js';
import { DeviceRoleRuntime, readInstalledRole } from '../lib/dsh/device-role-runtime.js';
import { registerWorkspacePairingAuthorization } from '../lib/dsh/device-pairing-flow.js';
import { startCoreFixture } from './core-fixture-server.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const id = n => `a1234567-0000-4000-8000-${String(n).padStart(12, '0')}`;
const components = { workspace: 'v1' }, componentsDigest = hash(JSON.stringify(components));
const registrationFixture = { clientId: id(51), credential: 'T'.repeat(43) };
function fixture() {
  const edition = hash('isolated installed role');
  const asset = (n, kind, fields) => ({
    locator: `edition:${edition}#${kind}/${id(n)}`, content: { id: id(n), ...fields },
  });
  const skillText = Buffer.from('---\nname: harbor-lantern\ndescription: Uses only fixed text.\n---\nFixed Skill instructions.\n');
  const role = {
    schema: 'starry.edition-role.v1', edition_id: edition,
    assets: [
      asset(1, 'character', { name: 'Ada', description: 'Fixed luminous captain' }),
      asset(2, 'worldbook', { name: 'Fixed harbor', entries: [
        { uid: 'fixed-lore', keys: ['harbor'], content: 'The harbor gate is violet.', enabled: true, use_probability: false, position: 0 },
      ] }),
    ],
    skills: [{ id: id(3), skill_id: id(3), character_id: id(1), required: true, skill_snapshot: {
      name: 'harbor-lantern', description: 'Fixed Skill',
      files: [{ path: 'SKILL.md', media_type: 'text/markdown', content: skillText.toString('base64') }],
    } }],
  };
  return { role, skillText, edition };
}

async function listen(t, fixtureResult, observeHost) {
  const { role, edition } = fixtureResult;
  const server = createServer(async (req, res) => {
    res.setHeader('x-starry-workspace-components', componentsDigest);
    if (req.url === '/api/workspace/v1/identity' && !req.headers.authorization) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ protocol: 'starry-workspace', version: 1, workspace_id: 'fixed', instance_id: 'host', components }));
      return;
    }
    if (req.url === '/api/workspace/v1/local-clients/renew') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), {
        client_id: registrationFixture.clientId, credential: registrationFixture.credential,
        workspace_id: 'fixed', instance_id: 'host',
      });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ protocol: 'starry-workspace', version: 1, workspace_id: 'fixed', instance_id: 'host', components,
        client_id: registrationFixture.clientId, grant: 'isolated-read-grant', scopes: ['editionRead'] }));
      return;
    }
    if (req.url === '/api/workspace/v1/local-clients/edition-reference') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { reference_key } = JSON.parse(Buffer.concat(chunks));
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), {
        client_id: registrationFixture.clientId, credential: registrationFixture.credential,
        workspace_id: 'fixed', instance_id: 'host', action: 'register', edition_id: edition, reference_key,
      });
      assert.equal(req.headers.authorization, undefined);
      assert.match(reference_key, /^session-[a-z0-9-]+:[a-f0-9]{48}$/);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ edition_id: edition, kind: 'external', reference_key, client_key: `dsh-local:${registrationFixture.clientId}` }));
      return;
    }
    assert.equal(req.headers.authorization, 'Bearer isolated-read-grant');
    if (req.url === '/api/workspace/v1/library/editions/authorization') {
      res.setHeader('content-type', 'application/json'); res.end('{"authorized":true}'); return;
    }
const editionPath = `/api/workspace/v1/library/editions/${edition}`;
    if (req.url === `${editionPath}/role` && role) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(role));
    } else if (req.url === editionPath && !role) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ edition_id: edition, status: 'missing' }));
    } else {
      res.writeHead(404); res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const host = { origin: `http://127.0.0.1:${server.address().port}`, workspaceId: 'fixed', instanceId: 'host', componentsDigest };
  observeHost?.(host);
  return new WorkspaceEditionReader(host, 'isolated-read-grant');
}

test('paired fixed character and worldbook resolve through the running service without an account', async t => {
  const input = fixture();
  const graph = await loadInstalledRole(await listen(t, input), input.edition);
  assert.ok(!('accountId' in graph.payload));
  assert.equal(graph.title, 'Ada');
  assert.equal(graph.skills.length, 1);
  assert.equal(graph.skills[0].required, true);
  assert.deepEqual(Buffer.from(graph.skills[0].skill_snapshot.files[0].content, 'base64'), input.skillText);
  const fixtureServer = await startCoreFixture(t);
  const worker = new InjectionCoreWorker({ endpoint: () => fixtureServer.endpoint, timeoutMs: 6_000 });
  t.after(() => worker.reset());
  const request = { model: 'test-model', probe: 'harbor', assetLocators: graph.assetLocators };
  const result = await worker.resolve(graph.payload, request);
  assert.match(result.card.systemText, /Fixed luminous captain/);
  assert.deepEqual(result.entries.map(entry => [entry.uid, entry.content]), [['fixed-lore', 'The harbor gate is violet.']]);
  await assert.rejects(worker.resolve(graph.payload, { ...request, assetLocators: graph.assetLocators.slice(0, 1) }));
  await assert.rejects(worker.resolve({ ...graph.payload, accountId: '1001' }, request));
});

test('production device hooks include fixed Skill and reject when its native service is absent', { skip: !hasDesktopHooks }, async t => {
  const input = fixture();
  let host;
  await listen(t, input, value => { host = value; });
  await exerciseInstalledHooks({ host, registration: registrationFixture, edition: input.edition, skillText: 'Fixed Skill instructions.' });
});

test('desktop hard cut keeps cloud history and pins a fixed installed version in the same native session', { skip: !hasDesktopHooks }, async t => {
  const input = fixture();
  let host;
  await listen(t, input, value => { host = value; });
  await exerciseDesktopCutover({ host, registration: registrationFixture, edition: input.edition });
});

test('compiled Worker resolves the cold real Dart Host edition produced by Go publication and CLI install', {
  skip: process.env.STARRY_DEVICE_WORKSPACE_TEST !== 'isolated-fixture-v1',
}, async t => {
  const env = process.env;
  const host = { origin: env.STARRY_DEVICE_TEST_ORIGIN, workspaceId: env.STARRY_DEVICE_TEST_WORKSPACE,
    instanceId: env.STARRY_DEVICE_TEST_INSTANCE, componentsDigest: env.STARRY_DEVICE_TEST_COMPONENTS,
    workspaceRoot: env.STARRY_DEVICE_TEST_ROOT ?? process.cwd() };
  const records = new Map();
  const credentials = { readRecord: async key => records.get(key), modifyRecord: async (key, mutate) => records.set(key, await mutate(records.get(key))),
    deleteRecord: async key => records.delete(key) };
  const locate = async () => host;
  const runtime = new DeviceRoleRuntime('isolated-dsh-profile', credentials, new InjectionCoreWorker(6_000), locate);
  t.after(() => runtime.dispose());
  // The fixture ticket and renewed registration only offer edition access.
  let flow;
  const unregister = registerWorkspacePairingAuthorization({ registerFlow: value => { flow = value; return () => { flow = undefined; }; } }, runtime);
  t.after(unregister);
  assert.equal(flow.key, runtime.credentialKey);
  const prompts = [];
  await assert.rejects(flow.run({ signal: new AbortController().signal, prompt: async value => {
    prompts.push(value.kind);
    return JSON.stringify({ ...host, origin: 'https://outside.example/' });
  } }), /literal loopback/);
  assert.deepEqual(prompts.splice(0), ['text']);
  await flow.run({ signal: new AbortController().signal, prompt: async value => {
    prompts.push(value.kind);
    return value.kind === 'secret' ? env.STARRY_DEVICE_PAIRING_TICKET : JSON.stringify(host);
  } });
  assert.deepEqual(prompts, ['text', 'secret']);
  const installed = await runtime.list();
  assert.deepEqual(installed.roles, [{ id: env.STARRY_DEVICE_TEST_EDITION, title: 'Delivery fixture captain' }]);
  const prepared = await runtime.prepare(env.STARRY_DEVICE_TEST_EDITION, 'cold-role-one');
  const reference = JSON.parse(JSON.stringify(prepared.role));
  assert.ok(!JSON.stringify(reference).includes(host.origin));
  assert.throws(() => readInstalledRole({ ...reference, grant: 'extra' }), /reference/);
  const { clientId, credential, grant: storedGrant } = records.get(runtime.credentialKey).payload;
  assert.equal(storedGrant, undefined);
  const registration = { clientId, credential };
  const grant = await WorkspaceEditionReader.renew(host, registration, new AbortController().signal);
  const refused = await fetch(`${host.origin}/api/workspace/v1/library/editions/install`, { method: 'POST', headers: {
    'x-starry-workspace-components': host.componentsDigest, authorization: `Bearer ${grant}`, 'content-type': 'application/json',
  }, body: '{}' });
  assert.equal(refused.status, 403);
  const reopened = new DeviceRoleRuntime('isolated-dsh-profile', credentials, new InjectionCoreWorker(6_000), locate);
  const otherProfile = new DeviceRoleRuntime('other-dsh-profile', credentials);
  t.after(() => { reopened.dispose(); otherProfile.dispose(); });
  await assert.rejects(otherProfile.beginStep(reference), /Pair a Workspace Host/);
  const step = await reopened.beginStep(reference);
  assert.equal(step.graph.title, 'Delivery fixture captain');
  const background = await reopened.readBackground(reference, new AbortController().signal);
  assert.ok(background);
  assert.equal(hash(background.bytes), background.hash);
  assert.deepEqual(Buffer.from(background.bytes).subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.match(Buffer.from(step.graph.skills[0].skill_snapshot.files[0].content, 'base64').toString(), /Use the violet lantern/);
  const result = await reopened.resolve(step, { model: 'test-model', probe: 'harbor' });
  assert.match(result.card.systemText, /Fixed luminous captain/);
  assert.ok(result.entries.some(entry => entry.content === 'The harbor gate is violet.'));
  if (hasDesktopHooks) {
    const referenceReader = new WorkspaceEditionReader(host, grant);
    const signal = new AbortController().signal;
    await assert.rejects(
      referenceReader.maintainReference(registration, 'register', env.STARRY_DEVICE_TEST_EDITION, 'owner-approval-fixture', signal),
      /尚未授权维护会话引用/,
    );
    assert.ok(env.STARRY_DEVICE_FIXTURE_OWNER_GRANT, 'fixture requires the owner to approve reference maintenance');
    const approval = await fetch(`${host.origin}/api/workspace/v1/local-clients/reference-authority`, {
      method: 'POST',
      headers: {
        'x-starry-workspace-components': host.componentsDigest,
        authorization: `Bearer ${env.STARRY_DEVICE_FIXTURE_OWNER_GRANT}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ client_id: clientId, enabled: true }),
    });
    assert.equal(approval.status, 200);
    assert.deepEqual(await approval.json(), { enabled: true });
    await exerciseInstalledHooks({ host, registration, edition: env.STARRY_DEVICE_TEST_EDITION, skillText: 'Use the violet lantern.' });
    await exerciseDesktopCutover({ host, registration, edition: env.STARRY_DEVICE_TEST_EDITION });
  }
  const prior = records.get(reopened.credentialKey);
  records.set(reopened.credentialKey, { ...prior, payload: { ...prior.payload, credential: 'R'.repeat(43) } });
  await assert.rejects(reopened.assertStep(step), /pairing changed/);
  records.set(reopened.credentialKey, { ...prior, payload: { ...prior.payload, host: { ...host, workspaceId: 'another-workspace' } } });
  await assert.rejects(reopened.beginStep(reference), /different paired workspace/);
  records.set(reopened.credentialKey, prior);
  await reopened.unpair();
  await assert.rejects(reopened.resolve(step, { model: 'test-model', probe: 'harbor' }), /pairing changed/);
  await assert.rejects(runtime.beginStep(reference), /Pair a Workspace Host/);
});

test('rejects missing, mismatched and malformed Host roles before execution', async t => {
  const input = fixture();
  const { role, edition } = input;
  const invalidProjection = /Invalid installed role projection/;
  for (const [invalid, expected] of [
    [undefined, /原资料库没有此固定版/],
    [{ ...role, edition_id: hash('another edition') }, invalidProjection],
    [{ ...role, accountId: 'not a device role' }, invalidProjection],
    [{ ...role, assets: role.assets.slice(1) }, invalidProjection],
    [{ ...role, assets: [...role.assets, role.assets[1]] }, invalidProjection],
    [{ ...role, skills: [{ ...role.skills[0], character_id: id(2) }] }, /Skill 绑定身份不一致/],
    [{ ...role, background: { sha256: hash('no bytes'), size: 0 } }, invalidProjection],
  ]) {
    const reader = await listen(t, { edition, role: invalid });
    await assert.rejects(loadInstalledRole(reader, edition), expected);
  }
});

test('worker resolves the durable restored edition from a cold AOT Host', {
  skip: !process.env.STARRY_DSH_AOT_TICKET_FILE,
}, async t => {
  const { connection: host, ticket } = JSON.parse(await readFile(process.env.STARRY_DSH_AOT_TICKET_FILE, 'utf8'));
  const edition = process.env.STARRY_DSH_AOT_EDITION;
  const { grant } = await WorkspaceEditionReader.pair(host, ticket);
  const reader = new WorkspaceEditionReader(host, grant);
  await reader.assertRead();
  const graph = await loadInstalledRole(reader, edition);
  assert.equal(graph.title, 'Offline A');
  const worker = new InjectionCoreWorker(6_000);
  t.after(() => worker.reset());
  const result = await worker.resolve(graph.payload, { model: 'test-model', probe: 'lore', assetLocators: graph.assetLocators });
  assert.match(result.card.systemText, /Exact A/);
  assert.ok(result.entries.some(entry => entry.content === 'Original lore A.'));
  assert.equal(JSON.stringify(await reader.role(edition)), JSON.stringify(await reader.role(edition)));
  const headers = { 'x-starry-workspace-components': host.componentsDigest, authorization: `Bearer ${grant}` };
  for (const path of ['library', 'sessions', 'library/editions/operations/restore-A']) {
    const response = await fetch(`${host.origin}/api/workspace/v1/${path}`, { headers });
    assert.equal(response.status, 403, path);
  }
});
