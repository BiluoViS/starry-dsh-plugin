import test from 'node:test';
import { exerciseDesktopCutover, exerciseInstalledHooks, hasDesktopHooks } from './installed-role-hooks.test.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { z } from 'zod';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { apply } from '../lib/dsh/index.js';
import { ROLE_RECORD } from '../lib/dsh/role.js';
import { WorkspaceEditionReader } from '../lib/dsh/workspace-edition-reader.js';
import { loadInstalledRole } from '../lib/dsh/installed-role.js';

import { DeviceRoleRuntime, readInstalledRole } from '../lib/dsh/device-role-runtime.js';
import { registerWorkspacePairingAuthorization } from '../lib/dsh/device-pairing-flow.js';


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

async function listen(t, fixtureResult, observeHost, resolveHook, compileHook, access = {}) {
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
      if (access.rejectRenew) { res.writeHead(401); res.end(); return; }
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
      if (access.rejectRead) { res.writeHead(401); res.end(); return; }
      res.setHeader('content-type', 'application/json'); res.end('{"authorized":true}'); return;
    }
    const editionPath = `/api/workspace/v1/library/editions/${edition}`;
    if (req.url === `${editionPath}/compile` && role) {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers['x-starry-workspace-components'], componentsDigest);
      assert.equal(req.headers['content-type'], 'application/json');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      assert.equal(Number(req.headers['content-length']), bytes.length);
      const body = JSON.parse(bytes);
      res.setHeader('content-type', 'application/json');
      if (compileHook) return compileHook(body, res);
      res.end(JSON.stringify({ ok: true, result: { description: '', warnings: [],
        texts: body.blocks.map(({ kind }) => kind === 'role' ? 'Fixed luminous captain' : '') } }));
    } else if (req.url === `${editionPath}/resolve` && role) {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers['x-starry-workspace-components'], componentsDigest);
      assert.equal(req.headers['content-type'], 'application/json');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      assert.equal(Number(req.headers['content-length']), bytes.length);
      const input = JSON.parse(bytes);
      if (resolveHook) {
        await resolveHook(input, res);
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (input.request.model === 'continuation-unavailable') {
        assert.deepEqual(input, { request: { model: 'continuation-unavailable' } });
        res.statusCode = 503;
        res.end('{"error":"native_unavailable"}');
        return;
      }
      res.end(JSON.stringify({ ok: true, result: {
        card: { name: 'Ada', systemText: 'Fixed luminous captain' },
        entries: [{ book: 'Fixed harbor', uid: 'fixed-lore', content: 'The harbor gate is violet.', insertionOrder: 0,
          ...(input.worldInfo ? { placement: { role: 'system', position: 'before' } } : {}) }],
      } }));
    } else if (req.url === `${editionPath}/role` && role) {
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

async function deviceFixture(t, resolveHook, compileHook, access) {
  const input = fixture();
  let host;
  await listen(t, input, value => { host = { ...value, workspaceRoot: process.cwd() }; }, resolveHook, compileHook, access);
  const records = new Map();
  const credentials = { readRecord: async key => records.get(key) };
  const runtime = new DeviceRoleRuntime('isolated-fixture', credentials, async () => host);
  records.set(runtime.credentialKey, { kind: 'grant', payload: { schemaVersion: 1, host, ...registrationFixture } });
  t.after(() => runtime.dispose());
  const prepared = await runtime.prepare(input.edition, 'paired-resolve');
  return { input, runtime, records, prepared };
}

test('fixed role resolves only at its paired Host without sending snapshot or binding overrides', async t => {
  const seen = [];
  const { input, runtime, prepared } = await deviceFixture(t, (body, res) => {
    seen.push(body);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, result: { card: { name: 'Ada', systemText: 'Fixed luminous captain' },
      entries: [{ book: 'harbor', uid: 'fixed-lore', content: 'Violet gate', insertionOrder: 0,
        placement: { role: 'system', position: 'before' } }] } }));
  });
  assert.equal(prepared.graph.title, 'Ada');
  assert.deepEqual(Buffer.from(prepared.graph.skills[0].skill_snapshot.files[0].content, 'base64'), input.skillText);
  const worldInfo = { history: ['船'], appendableDepth: 1, personaDescription: '' };
  const result = await runtime.resolve(prepared, { model: 'test-model', probe: '港',
    assetLocators: ['ignored'], workspacePath: 'ignored', snapshot: { ignored: true } }, worldInfo);
  assert.deepEqual(seen, [{ request: { model: 'test-model', probe: '港' }, worldInfo }]);
  assert.equal(result.entries[0].uid, 'fixed-lore');
  // JavaScript character count is below the cap; encoded UTF-8 exceeds it.
  await assert.rejects(runtime.resolve(prepared, { probe: '港'.repeat(12 << 20) }), /32 MiB limit/);
  assert.equal(seen.length, 1);
  assert.throws(() => { prepared.role.editionId = 'f'.repeat(64); }, TypeError);
});

test('empty continuation checks paired native readiness with model only and ignores returned lore', async t => {
  const seen = [];
  let ready = true;
  const { runtime, prepared } = await deviceFixture(t, (body, res) => {
    seen.push(body);
    res.setHeader('content-type', 'application/json');
    if (!ready) {
      res.statusCode = 503;
      res.end('{"error":"native_unavailable"}');
    } else {
      res.end('{"ok":true,"result":{"card":null,"entries":[{"book":"book","uid":"constant","content":"unused","insertionOrder":0}]}}');
    }
  });
  assert.equal(await runtime.assertContinuationReady(prepared, 'continuation-ready'), undefined);
  ready = false;
  await assert.rejects(runtime.assertContinuationReady(prepared, 'continuation-unavailable'), /native_unavailable/);
  assert.deepEqual(seen, [{ request: { model: 'continuation-ready' } }, { request: { model: 'continuation-unavailable' } }]);
});

test('paired Host failures, wrong identity, and malformed resolve output do not fall back', async t => {
  let status = 503, result = { error: "native_unavailable" }, componentMismatch = false;
  const { runtime, prepared } = await deviceFixture(t, (_body, res) => {
    res.statusCode = status;
    if (componentMismatch) res.setHeader('x-starry-workspace-components', 'f'.repeat(64));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(result ?? { ok: false, error: 'internal-sensitive-detail' }));
  });
  await assert.rejects(runtime.resolve(prepared, { probe: 'harbor' }), { message: 'native_unavailable' });
  result = { error: "edition_resolve_busy" };
  await assert.rejects(runtime.resolve(prepared, {}), { message: 'edition_resolve_busy' });
  status = 408;
  result = { error: "request_timeout" };
  await assert.rejects(runtime.resolve(prepared, {}), { message: 'request_timeout' });
  status = 503;
  await assert.rejects(runtime.resolve(prepared, {}), /invalid response/);
  result = { error: "internal-sensitive-detail" };
  await assert.rejects(runtime.resolve(prepared, {}), error =>
    /invalid response/.test(error.message) && !error.message.includes('internal-sensitive-detail'));
  status = 401;
  await assert.rejects(runtime.resolve(prepared, {}), /rejected the edition read grant/);
  status = 200;
  result = { ok: true, result: { card: null, entries: [] } };
  componentMismatch = true;
  await assert.rejects(runtime.resolve(prepared, {}), /invalid response/);
  componentMismatch = false;
  result = { ok: true, result: { card: null, entries: [{ uid: 'malformed' }] } };
  await assert.rejects(runtime.resolve(prepared, {}), /invalid output/);
});

test('fixed Host request aborts with the current step and rejects pairing changes after resolve', async t => {
  let onArrival;
  const { runtime, prepared, records } = await deviceFixture(t, (_body, res) => onArrival(res));
  const controller = new AbortController();
  const step = await runtime.beginStep(prepared.role, controller.signal);
  const arrived = new Promise(resolve => { onArrival = resolve; });
  const pending = runtime.resolve(step, {});
  const res = await arrived;
  const closed = once(res, 'close');
  controller.abort(new Error('turn cancelled'));
  await assert.rejects(pending, /turn cancelled/);
  await closed;
  onArrival = response => {
    const current = records.get(runtime.credentialKey);
    records.set(runtime.credentialKey, { ...current, payload: { ...current.payload, credential: 'X'.repeat(43) } });
    response.setHeader('content-type', 'application/json');
    response.end('{"ok":true,"result":{"card":null,"entries":[]}}');
  };
  await assert.rejects(runtime.resolve(prepared, {}), /pairing changed/);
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
  const runtime = new DeviceRoleRuntime('isolated-dsh-profile', credentials, locate);
  t.after(() => runtime.dispose());
  // The fixture ticket and renewed registration only offer edition access.
  let flow;
  const unregister = registerWorkspacePairingAuthorization({ registerFlow: value => { flow = value; return () => { flow = undefined; }; } }, runtime);
  t.after(unregister);
  assert.equal(flow.key, runtime.credentialKey);
  const prompts = [];
  await assert.rejects(flow.run({ signal: new AbortController().signal,
    commit: async () => assert.fail("cannot commit an invalid host"), prompt: async value => {
    prompts.push(value.kind);
    return JSON.stringify({ ...host, origin: 'https://outside.example/' });
  } }), /literal loopback/);
  assert.deepEqual(prompts.splice(0), ['text']);
  await flow.run({ signal: new AbortController().signal,
    commit: async record => { await credentials.modifyRecord(runtime.credentialKey, async () => record); }, prompt: async value => {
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
  const reopened = new DeviceRoleRuntime('isolated-dsh-profile', credentials, locate);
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
  const result = await reader.resolve(edition, { model: 'test-model', probe: 'lore' });
  assert.match(result.card.systemText, /Exact A/);
  assert.ok(result.entries.some(entry => entry.content === 'Original lore A.'));
  assert.equal(JSON.stringify(await reader.role(edition)), JSON.stringify(await reader.role(edition)));
  const headers = { 'x-starry-workspace-components': host.componentsDigest, authorization: `Bearer ${grant}` };
  for (const path of ['library', 'sessions', 'library/editions/operations/restore-A']) {
    const response = await fetch(`${host.origin}/api/workspace/v1/${path}`, { headers });
    assert.equal(response.status, 403, path);
  }
});

const compileRequest = text => ({
  blocks: [{ kind: 'custom', text, source: 'excluded' }], user: '旅人', description: '',
  variables: { T: '{{lastCharMessage}}', t: 'not referenced' },
  chat: { chat_id: 'not a wire field', message_count: 5, idle_duration: 3, input: 'private',
    last_message: '{{input}}', last_user_message: 'hello', last_char_message: 'unused', snapshot_version: 'forged' },
  now: '2026-05-09T00:00:00.000Z',
  rules: [{ pattern: 'a', flags: 'gimsu', replacement: 'b', name: 'private' }],
  history: ['excluded'], card: { name: 'ignored' }, credential: 'excluded',
});
const compileSuccess = { ok: true, result: { texts: ['compiled'], description: 'persona', warnings: [] } };

test('fixed compiler sends only referenced primitive fields, never expanded dependencies or overlays', async t => {
  const seen = [];
  const { runtime, prepared } = await deviceFixture(t, undefined, (body, res) => {
    seen.push(body);
    res.end(JSON.stringify(compileSuccess));
  });
  const plain = compileRequest('{{char.name}}');
  assert.deepEqual(await runtime.compile(prepared, plain), compileSuccess.result);
  assert.deepEqual(seen[0], { blocks: [{ kind: 'custom', text: '{{char.name}}' }], user: '旅人',
    description: '', variables: {}, chat: {}, now: plain.now, rules: [{ pattern: 'a', flags: 'gimsu', replacement: 'b' }] });
  const references = compileRequest('{{ lastMessage }}/{{MESSAGE_COUNT}}/{{snapshotVersion}}/{{getvar::T}}');
  references.description = '{{last_user_message}} {{idleDuration}}';
  await runtime.compile(prepared, references);
  assert.deepEqual(seen[1].chat, { last_message: '{{input}}', message_count: 5, snapshot_version: prepared.role.editionId,
    last_user_message: 'hello', idle_duration: 3 });
  assert.deepEqual(seen[1].variables, { T: '{{lastCharMessage}}' });
  for (const text of ['{{if::false::{{input}}::ok}}', '{{getvar::{{lastMessage}}}}', '{{chatId}}', '{{chat_id}}']) {
    await assert.rejects(runtime.compile(prepared, compileRequest(text)), /不传送/);
  }
  const malformed = compileRequest('{{input}}');
  malformed.chat.input = { text: 'not a scalar' };
  await assert.rejects(runtime.compile(prepared, malformed), /格式无效/);
  await assert.rejects(runtime.compile(prepared, compileRequest('港'.repeat(360000))), /1 MiB/);
  await assert.rejects(runtime.compile(prepared, { ...compileRequest('{{input}}'), chat: { input: '港'.repeat(45000) } }), /128 KiB/);
  await assert.rejects(runtime.compile({ ...prepared }, plain), /Invalid installed role step/);
  assert.equal(seen.length, 2);
  await runtime.compile(prepared, compileRequest('{{\uFEFFinput}} {{\uFEFFgetvar::t}} {{{\u0085lastMessage\u0085}}} {{GETVAR:: T }}'));
  assert.deepEqual(seen[2].chat, { last_message: '{{input}}' });
  assert.deepEqual(seen[2].variables, { T: '{{lastCharMessage}}' });
});

test('expired pairing that cannot renew never receives a compile body', async t => {
  const access = {};
  let bodies = 0;
  const { runtime, prepared } = await deviceFixture(t, undefined, (_body, res) => {
    bodies++;
    res.statusCode = 401;
    res.end();
  }, access);
  const request = compileRequest('{{input}}');
  access.rejectRead = access.rejectRenew = true;
  await assert.rejects(runtime.compile(prepared, request), /登记已失效/);
  assert.equal(bodies, 0);
  // Revocation between preflight authorization and compile cannot be retried.
  access.rejectRead = access.rejectRenew = false;
  await assert.rejects(runtime.compile(prepared, request), /rejected the edition read grant/);
  assert.equal(bodies, 1);
});

test('fixed compile rejects invalid output, native failure, stale pairing and cancellation', async t => {
  let respond;
  const { runtime, prepared, records } = await deviceFixture(t, undefined, (_body, res) => respond(res));
  const request = compileRequest('{{char.name}}');
  for (const [status, output, expected] of [
    [200, { ok: true, result: { ...compileSuccess.result, texts: [] } }, /格式无效/],
    [200, { ...compileSuccess, raw: 'excluded' }, /格式无效/],
    [400, { error: 'invalid_request' }, /语法/],
    [503, { error: 'native_unavailable' }, /Rust 编译组件不可用/],
    [503, { error: 'edition_resolve_busy' }, /服务忙/],
    [408, { error: 'request_timeout' }, /超时/],
    [503, { error: 'private text' }, /无法完成/],
  ]) {
    respond = res => { res.statusCode = status; res.end(JSON.stringify(output)); };
    await assert.rejects(runtime.compile(prepared, request), expected);
  }
  const controller = new AbortController();
  const step = await runtime.beginStep(prepared.role, controller.signal);
  const arrived = new Promise(resolve => { respond = resolve; });
  const pending = runtime.compile(step, request);
  const res = await arrived;
  const closed = once(res, 'close');
  controller.abort(new Error('turn cancelled'));
  await assert.rejects(pending, /turn cancelled/);
  await closed;
  respond = response => {
    const current = records.get(runtime.credentialKey);
    records.set(runtime.credentialKey, { ...current, payload: { ...current.payload, credential: 'X'.repeat(43) } });
    response.end(JSON.stringify(compileSuccess));
  };
  await assert.rejects(runtime.compile(prepared, request), /pairing changed/);
});

test('production pre-step rejects failed Rust compile without resolve or model dispatch, even after deselection', async t => {
  const home = await mkdtemp(join(tmpdir(), 'starry-compile-hook-'));
  const seams = new Map(), cleanup = [], logs = [];
  t.after(async () => {
    for (const dispose of cleanup.reverse()) dispose?.();
    await rm(home, { recursive: true, force: true });
  });
  const ctx = {
    on(event, listener) { seams.set(event, listener); return () => {}; },
    inject(names, callback) { if (names.every(name => this[name] !== undefined)) callback(this); },
    effect(fn) { cleanup.push(fn()); },
    logger: { info() {}, warn: value => logs.push(value), error: value => logs.push(value) },
    baseUrl: pathToFileURL(home).href, dshHomePath: () => home,
    credentials: { readRecord: async () => undefined, modifyRecord: assert.fail, deleteRecord: assert.fail },
    authorization: { registerFlow: () => () => {} }, loader: {},
  };
  const role = { schema: 'starry.installed-role', schemaVersion: 1, pairingId: 'a'.repeat(64),
    editionId: 'b'.repeat(64), operationId: 'test-compile', titleAtSelection: 'Ada' };
  const events = [{ type: ROLE_RECORD, data: role }];
  const agent = { id: 'test', session: { snapshotEvents: () => events, deriveMessages: () => [] } };
  const message = { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'private user text' }] };
  t.mock.method(DeviceRoleRuntime.prototype, 'beginStep', async () => ({ role, graph: { payload: fixture().role, skills: [] } }));
  let calls = 0;
  t.mock.method(DeviceRoleRuntime.prototype, 'compile', async (_step, input) => {
    if (++calls === 2) events.pop();
    if (calls === 3) {
      assert.deepEqual(Object.keys(input.chat), []);
      return { texts: input.blocks.map(block => block.kind === 'role' ? 'Rust-only captain' : ''), description: '', warnings: [] };
    }
    throw new Error('private user text');
  });
  t.mock.method(DeviceRoleRuntime.prototype, 'assertStep', async () => {});
  const resolve = t.mock.method(DeviceRoleRuntime.prototype, 'resolve', async () => ({ entries: [] }));
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const scope = { profileKey: digest(['starry-native-profile-v1', realpathSync(home)]),
    workspaceId: 'room', sessionId: agent.id, sessionAnchor: digest([agent.id, 1]) };
  const bucket = digest([scope.profileKey, agent.id]);
  agent.session.id = agent.id;
  agent.session.readonlyView = () => ({ header: { id: agent.id, createdAt: 1, cwd: home } });
  class DomainFacility {
    async open(spec) {
      return {
        table: name => ({ get: key => name === 'bindings' && key === bucket && events.length
          ? spec.tables.bindings.parse({ schema: 1, scope, revision: 1, selection: role,
              receipts: [{ revision: 1, operationId: role.operationId, fingerprint: digest(role) }] })
          : undefined }),
        close: async () => {},
      };
    }
  }
  const storageOwner={ options: { name: '@deepseek-ai/dsh-storage-domain' }, fiber: { state: 2 },
      moduleNamespace: { DomainFacility, defineDomain: spec => spec, domainTable: schema => schema },
      parent: { tree: { import: async name => { assert.equal(name, 'zod'); return { z }; } } } };
  Object.assign(ctx, {
    get: name => name === 'systemPrompt' ? { getSectionOrder(section) {
      assert.equal(section, 'DEPLOYMENT_PERSONA_SUFFIX');
      return 100;
    } } : undefined,
    [Symbol.for('cordis.root')]: { baseUrl: ctx.baseUrl },
    sessionController: {}, agents: {}, sessionQuery: {},
    sessions: { get: id => id === agent.id ? agent.session : undefined },
    workspaceRegistry: { list: () => [{ id: 'room', path: home, sessionIds: [agent.id] }], archivedSessionIds: [] },
    connection: { fetch: { register: () => () => {} } }, storageDomain: new DomainFacility(),
    loader: { entries: () => [storageOwner] },
  });
  apply(ctx, { endpointFile: join(home, 'no-endpoint.json'), injectRatio: 0.7, recallMaxCandidates: 0 });
  await new Promise(setImmediate);
  for (const turn of [1, 2]) {
    await seams.get('agent/inbox/claimed')({ agent, message, turn });
    const assembled = await seams.get('system-prompt/assemble')({}, { agent, signal: new AbortController().signal },
      async () => ({ variables: { model: 'test' }, sections: [] }));
    assert.deepEqual(assembled.sections, []);
    const decision = await seams.get('agent/pre-step')({ agent, messages: [message] }, async () => ({ kind: 'enter', messages: [message] }));
    assert.deepEqual(decision, { kind: 'reject' });
  }
  assert.equal(calls, 2);
  assert.equal(resolve.mock.callCount(), 0);
  events.push({ type: ROLE_RECORD, data: role });
  await seams.get('agent/inbox/claimed')({ agent, message, turn: 3 });
  const ready = await seams.get('system-prompt/assemble')({}, { agent, signal: new AbortController().signal },
    async () => ({ variables: { model: 'test' }, sections: [] }));
  assert.equal(ready.sections[0].text, 'Rust-only captain');
  assert.equal(ready.sections[0].order, 100);
  const decision = await seams.get('agent/pre-step')({ agent, messages: [message] }, async () => ({ kind: 'enter', messages: [message] }));
  assert.equal(decision.kind, 'enter');
  assert.equal(resolve.mock.callCount(), 1);
  // The same session ID is not authority for another live session object.
  const staleAgent={...agent,session:{...agent.session}};
  await seams.get('agent/inbox/claimed')({agent:staleAgent,message,turn:4});
  const stale=await seams.get('system-prompt/assemble')({}, {agent:staleAgent,signal:new AbortController().signal},
    async()=>({variables:{model:'test'},sections:[]}));
  assert.deepEqual(stale.sections,[]);
  assert.deepEqual(await seams.get('agent/pre-step')({agent:staleAgent,messages:[message]},async()=>({kind:'enter',messages:[message]})),{kind:'reject'});
  assert.equal(calls,3,'stale session cannot reach the fixed compiler');
  assert.equal(resolve.mock.callCount(),1);
  assert.doesNotMatch(logs.join('\n'), /private user text/);
});
