import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { DeviceRoleRuntime } from '../lib/dsh/device-role-runtime.js';
import { normalizeEditionHost, WorkspaceEditionReader } from '../lib/dsh/workspace-edition-reader.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const edition = hash('fixed edition');
const role = { schema: 'starry.edition-role.v1', edition_id: edition, assets: [], skills: [] };
const blob = Buffer.from('fixed edition payload');
const h = hash(blob);
const grant = 'paired-test-grant';
const nextGrant = 'renewed-test-grant';
const registration = { clientId: '00000000-0000-7000-8000-000000000001', credential: 's'.repeat(43) };
const components = { workspace: '1', nested: { z: '2', a: '1' } };
const componentsDigest = hash('{"nested":{"a":"1","z":"2"},"workspace":"1"}');

async function fixture(t) {
  const calls = [];
  const switches = { changeInstance: false, redirect: false, corrupt: false, broad: false, tooLarge: false,
    acceptedGrant: grant, authorizeStatus: 200, revoked: false, wrongClient: false, page: undefined,
    referenceStatus: 200, wrongReference: false, projectionStatus: 200, inspected: undefined };
  const server = createServer(async (req, res) => {
    calls.push([req.url, req.headers.authorization]);
    res.setHeader('x-starry-workspace-components', componentsDigest);
    if (req.url === '/api/workspace/v1/identity') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ protocol: 'starry-workspace', version: 1, components, workspace_id: 'W', instance_id: switches.changeInstance ? 'other' : 'I' }));
    } else if (switches.redirect) {
      res.writeHead(302, { location: '/credential-sink' }); res.end();
    } else if (['/api/workspace/v1/local-clients/pair', '/api/workspace/v1/local-clients/renew'].includes(req.url)) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.method, 'POST');
      const pairing = req.url.endsWith('/pair');
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { workspace_id: 'W', instance_id: 'I',
        ...(pairing ? { ticket: 'test-one-time', scope: 'editionRead' } :
          { client_id: registration.clientId, credential: registration.credential }),
      });
      res.setHeader('content-type', 'application/json');
      if (!pairing && switches.revoked) { res.writeHead(401); res.end('{}'); return; }
      res.end(JSON.stringify({ protocol: 'starry-workspace', version: 1, workspace_id: 'W', instance_id: 'I', components,
        client_id: switches.wrongClient ? registration.clientId.replace(/1$/, '2') : registration.clientId,
        ...(pairing ? { credential: registration.credential } : {}),
        grant: switches.acceptedGrant, scopes: switches.broad ? ['editionRead', 'write'] : ['editionRead'] }));
    } else if (req.url === '/api/workspace/v1/local-clients/edition-install') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers.origin, undefined);
      assert.equal(req.method, 'POST');
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { workspace_id: 'W', instance_id: 'I',
        client_id: registration.clientId, credential: registration.credential, account_id: '1001',
        edition_id: edition, request_key: 'c'.repeat(64) });
      switches.installed?.();
      res.writeHead(switches.installStatus ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(switches.receipt ?? { edition_id: edition, status: 'ready' }));
    } else if (req.url === '/api/workspace/v1/local-clients/edition-reference') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers.origin, undefined);
      assert.equal(req.method, 'POST');
      const body = JSON.parse(Buffer.concat(chunks));
      const { action } = body;
      assert.ok(action === 'register' || action === 'release');
      assert.deepEqual(body, { workspace_id: 'W', instance_id: 'I', client_id: registration.clientId,
        credential: registration.credential, action, edition_id: edition, reference_key: 'session-1:operation-pin' });
      const response = action === 'release' ? { released: true } : { kind: 'external',
        client_key: `dsh-local:${registration.clientId}`, reference_key: switches.wrongReference ? 'other' : body.reference_key };
      res.writeHead(switches.referenceStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...response, edition_id: edition }));
    } else if (req.headers.authorization !== `Bearer ${switches.acceptedGrant}`) {
      res.writeHead(401); res.end();
    } else if (req.url === '/api/workspace/v1/library/editions/authorization') {
      res.writeHead(switches.authorizeStatus, { 'content-type': 'application/json' });
      res.end('{"authorized":true}');
    } else if (req.url.startsWith('/api/workspace/v1/library/editions?')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(switches.page));
    } else if (req.url.endsWith('/role')) {
      res.writeHead(switches.tooLarge ? 413 : switches.projectionStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(role));
    } else if (req.url === `/api/workspace/v1/library/editions/${edition}`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(switches.inspected ?? {}));
    } else {
      res.setHeader('content-type', 'application/octet-stream');
      res.end(switches.corrupt ? Buffer.from('x'.repeat(blob.length)) : blob);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = { origin: `http://127.0.0.1:${server.address().port}`, workspaceId: 'W', instanceId: 'I', componentsDigest };
  return { config, reader: new WorkspaceEditionReader(config, grant), switches, calls };
}

test('read pairing refuses an unverified instance before sending the ticket and rejects a broad grant', async t => {
  const { config, switches, calls } = await fixture(t);
  switches.changeInstance = true;
  await assert.rejects(WorkspaceEditionReader.pair(config, 'test-one-time'), /identity does not match/);
  assert.deepEqual(calls, [['/api/workspace/v1/identity', undefined]]);
  switches.changeInstance = false;
  switches.broad = true;
  await assert.rejects(WorkspaceEditionReader.pair(config, 'test-one-time'), /read-only/);
  switches.broad = false;
  assert.deepEqual(await WorkspaceEditionReader.pair(config, 'test-one-time'), { ...registration, grant });
  assert.ok(calls.every(([, authorization]) => authorization === undefined));
});

test('reference writes stay on the native registration path and require an exact Host receipt', async t => {
  const { reader, switches, calls } = await fixture(t);
  const signal = new AbortController().signal;
  const register = () => reader.maintainReference(registration, 'register', edition, 'session-1:operation-pin', signal);
  switches.changeInstance = true;
  await assert.rejects(register(), /identity does not match/);
  assert.deepEqual(calls, [['/api/workspace/v1/identity', undefined]]);
  switches.changeInstance = false;
  switches.referenceStatus = 403;
  await assert.rejects(register(), error => error.message.includes(registration.clientId) &&
    error.message.includes('授权维护') && !error.message.includes(registration.credential));
  switches.referenceStatus = 200;
  switches.wrongReference = true;
  await assert.rejects(register(), /未确认本机会话引用/);
  switches.wrongReference = false;
  await register();
  await reader.maintainReference(registration, 'release', edition, 'session-1:operation-pin', signal);
  assert.ok(calls.every(([, authorization]) => authorization === undefined));
});

test('paired installation checks exact status, authority, receipt, independent reread and registration', async t => {
  const { config, switches, calls } = await fixture(t);
  let entry;
  const runtime = new DeviceRoleRuntime('profile', {
    readRecord: async () => entry, modifyRecord: async (_, update) => { entry = await update(entry); },
  }, async () => config);
  t.after(() => runtime.dispose());
  const signal = new AbortController().signal;
  const { pairingId } = await runtime.pair({ ...config, workspaceRoot: process.cwd() }, 'test-one-time');
  const target = await runtime.installTarget(signal);
  assert.deepEqual(target, { pairingId, clientId: registration.clientId });
  const run = () => runtime.ensureCharacter({ pairingId, editionId: edition }, target.clientId, '1001', 'c'.repeat(64), signal);
  const writes = () => calls.filter(([url]) => url.endsWith('/edition-install')).length;
  const ready = { edition_id: edition, status: 'ready' };
  switches.inspected = ready;
  await run();
  for (const bad of [{ ...ready, edition_id: h }, { ...ready, status: 'damaged' }, {}]) {
    switches.inspected = bad;
    await assert.rejects(run());
  }
  assert.equal(writes(), 0);
  switches.inspected = { ...ready, status: 'missing' };
  switches.installStatus = 403;
  await assert.rejects(run(), /授权/);
  switches.installStatus = 200;
  for (const bad of [{ ...ready, edition_id: h }, { ...ready, status: 'pending' }]) {
    switches.receipt = bad;
    await assert.rejects(run(), /未确认目标/);
  }
  switches.receipt = ready;
  await assert.rejects(run(), /回读/);
  switches.inspected = { ...ready, status: 'pending' };
  switches.installed = () => { switches.inspected = ready; };
  await run();
  assert.equal(writes(), 5);
  await run();
  assert.equal(writes(), 5);
  switches.inspected = { ...ready, status: 'missing' };
  switches.installed = () => { entry.payload.clientId = registration.clientId.replace(/1$/, '2'); };
  await assert.rejects(run(), /pairing changed/);
});

test('cold runtime resumes registration and refreshes expired grants without replacing the profile credential', async t => {
  const { config, switches, calls } = await fixture(t);
  const entries = new Map();
  const credentials = {
    readRecord: async key => entries.get(key),
    modifyRecord: async (key, update) => entries.set(key, await update(entries.get(key))),
    deleteRecord: async key => entries.delete(key),
  };
  const binding = { ...config, workspaceRoot: process.cwd() };
  let located = config;
  const locate = async () => located;
  const first = new DeviceRoleRuntime('dsh-profile', credentials, locate);
  const { pairingId } = await first.pair(binding, 'test-one-time');
  const stored = entries.get(first.credentialKey);
  assert.deepEqual(stored.payload, { schemaVersion: 1, host: binding, ...registration });
  first.dispose();
  const cold = new DeviceRoleRuntime('dsh-profile', credentials, locate);
  t.after(() => cold.dispose());
  const renewals = () => calls.filter(([url]) => url.endsWith('/local-clients/renew')).length;
  switches.page = { items: [], next_cursor: '' };
  assert.equal((await cold.list()).pairingId, pairingId);
  assert.equal(renewals(), 1);
  switches.acceptedGrant = nextGrant;
  for (const page of await Promise.all([cold.list(), cold.list(), cold.list()])) {
    assert.equal(page.pairingId, pairingId);
  }
  assert.equal(renewals(), 2);
  assert.equal(entries.get(cold.credentialKey), stored);
  switches.authorizeStatus = 403;
  await assert.rejects(cold.list(), /invalid response/);
  switches.authorizeStatus = 200;
  switches.changeInstance = true;
  await assert.rejects(cold.list(), /identity does not match/);
  assert.equal(renewals(), 2);
  switches.changeInstance = false;
  switches.acceptedGrant = grant;
  switches.wrongClient = true;
  await assert.rejects(cold.list(), /different registration/);
  switches.wrongClient = false;
  switches.revoked = true;
  await assert.rejects(cold.list(), /登记已失效.*重新配对/);
  const replacement = await fixture(t);
  replacement.switches.page = { items: [], next_cursor: '' };
  switches.changeInstance = true;
  located = replacement.config;
  assert.equal((await cold.list()).pairingId, pairingId);
  assert.ok(replacement.calls.some(([url]) => url.endsWith('/local-clients/renew')));
  assert.equal(entries.get(cold.credentialKey), stored);
});

test('role pages distinguish last checks, preserve cursors and refuse false runtime rows', async t => {
  const { reader, switches } = await fixture(t);
  const row = (digit, last_check = 'ready') => ({ edition_id: digit.repeat(64), committed: true,
    last_check, resource_type: 'character', title: `Indexed ${digit}` });
  switches.page = { items: [row('1'), row('2', 'damaged'), row('3', 'unknown')], next_cursor: '3'.repeat(64) };
  assert.deepEqual(await reader.roles(), { roles: [{ id: '1'.repeat(64), title: 'Indexed 1' }], next: '3'.repeat(64) });
  for (const items of [
    [{ edition_id: edition, status: 'ready', title: 'Old false claim' }],
    [row('2'), row('1')],
    [row('1'), row('1')],
    [{ ...row('1'), committed: false }],
    [{ ...row('1'), status: 'ready' }],
    [{ ...row('1'), resource_type: 'skill' }],
  ]) {
    switches.page = { items, next_cursor: '' };
    await assert.rejects(reader.roles(), /Invalid installed role/);
  }
  switches.page = { items: [row('1')], next_cursor: '2'.repeat(64) };
  await assert.rejects(reader.roles(), /cursor/);
});

test('paired edition reads use the same verified Host and check exact digest and byte length', async t => {
  const { reader, switches, calls } = await fixture(t);
  assert.deepEqual(await reader.role(edition), role);
  assert.deepEqual(await reader.blob(edition, h, blob.length), blob);
  assert.deepEqual(calls.map(([, authorization]) => authorization), [undefined, `Bearer ${grant}`, undefined, `Bearer ${grant}`]);
  assert.equal(calls[3][0], `/api/workspace/v1/library/editions/${edition}/blobs/${h}`);
  switches.corrupt = true;
  await assert.rejects(reader.blob(edition, h, blob.length), /failed verification/);
  await assert.rejects(reader.blob(edition, h, blob.length - 1), /byte bound|invalid response/);
  switches.tooLarge = true;
  await assert.rejects(reader.role(edition), /exceeds the DSH role byte limit/);
});

test('diagnoses fixed-version failure only from a matching status at the paired Host', async t => {
  const { reader, switches, calls } = await fixture(t);
  switches.projectionStatus = 400;
  for (const [status, message] of [
    ['missing', /原资料库没有此固定版/],
    ['pending', /尚未完成此版本的安装/],
    ['damaged', /backup-repair/],
    ['ready', /无法组装为角色/],
  ]) {
    switches.inspected = { edition_id: edition, status };
    const before = calls.length;
    await assert.rejects(reader.role(edition), message);
    assert.deepEqual(calls.slice(before).map(([path, auth]) => [path.split('/').at(-1), auth]), [
      ['identity', undefined], ['role', `Bearer ${grant}`],
      ['identity', undefined], [edition, `Bearer ${grant}`],
    ]);
  }
  switches.inspected = { edition_id: hash('another edition'), status: 'damaged' };
  await assert.rejects(reader.role(edition), /无法组装为角色/);
  switches.tooLarge = true;
  const before = calls.length;
  await assert.rejects(reader.role(edition), /32 MiB/);
  assert.equal(calls.length - before, 2);
});

test('refuses another Host, redirects and URL aliases without leaking the grant', async t => {
  const { config, reader, switches, calls } = await fixture(t);
  for (const origin of ['http://192.0.2.1:2345', 'http://localhost:2345', 'http://2130706433:2345', 'http://127.0.0.1:2345/@other', 'http://user@127.0.0.1:2345']) {
    assert.throws(() => new WorkspaceEditionReader({ ...config, origin }, grant), /loopback/);
  }
  switches.changeInstance = true;
  await assert.rejects(reader.role(edition), /identity does not match/);
  assert.deepEqual(calls, [['/api/workspace/v1/identity', undefined]]);
  switches.changeInstance = false;
  switches.redirect = true;
  await assert.rejects(reader.role(edition), /invalid response/);
  assert.equal(calls.length, 3);
  assert.ok(!calls.some(([url]) => url === '/credential-sink'));
  await assert.rejects(reader.role(edition + '/../../attachments'), /Invalid edition digest/);
});

test('accepts underscore workspace and stable V1 host identifiers while rejecting invalid characters', async t => {
  const contractDigest = 'd'.repeat(64);
  const wsId = 'ws_custom_1';
  const instId = 'inst_v1_01';
  const nodeId = 'node_custom_1';
  const authorityId = 'auth_custom_1';
  const streamId = 'stream_custom_1';
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/workspace/v1/identity') {
      res.end(JSON.stringify({
        protocol_version: 1,
        contract_digest: contractDigest,
        workspace_id: wsId,
        instance_id: instId,
        node_id: nodeId,
        authority_id: authorityId,
        stream_id: streamId,
      }));
      return;
    }
    if (req.url === '/api/workspace/v1/local-clients/pair' || req.url === '/api/workspace/v1/local-clients/renew') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      assert.equal(body.workspace_id, wsId);
      assert.equal(body.instance_id, instId);
      res.end(JSON.stringify({
        protocol_version: 1,
        contract_digest: contractDigest,
        workspace_id: wsId,
        instance_id: instId,
        client_id: registration.clientId,
        ...(req.url.endsWith('/pair') ? { credential: registration.credential } : {}),
        grant,
        scopes: ['editionRead'],
      }));
      return;
    }
    if (req.url === '/api/workspace/v1/library/editions/authorization') {
      res.end('{"authorized":true}');
      return;
    }
    if (req.url.startsWith('/api/workspace/v1/library/editions?')) {
      res.end(JSON.stringify({ items: [], next_cursor: '' }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const base = {
    origin: `http://127.0.0.1:${server.address().port}`,
    workspaceId: wsId,
    instanceId: instId,
    componentsDigest: contractDigest,
    protocolVersion: 1,
    contractDigest,
  };
  const captured = await WorkspaceEditionReader.captureStableIdentity(base);
  assert.equal(captured.workspaceId, wsId);
  assert.equal(captured.instanceId, instId);
  assert.equal(captured.nodeId, nodeId);
  assert.equal(captured.authorityId, authorityId);
  assert.equal(captured.streamId, streamId);

  const paired = await WorkspaceEditionReader.pair(captured, 'one-time-underscore');
  assert.deepEqual(paired, { ...registration, grant });
  const renewed = await WorkspaceEditionReader.renew(captured, registration, new AbortController().signal);
  assert.equal(renewed, grant);

  const entries = new Map();
  const credentials = {
    readRecord: async key => entries.get(key),
    modifyRecord: async (key, update) => entries.set(key, await update(entries.get(key))),
    deleteRecord: async key => entries.delete(key),
  };
  const binding = { ...captured, workspaceRoot: process.cwd() };
  const runtime = new DeviceRoleRuntime('dsh-profile-underscore', credentials, async () => captured);
  t.after(() => runtime.dispose());
  const { pairingId } = await runtime.pair(binding, 'one-time-underscore');
  assert.equal((await runtime.list()).pairingId, pairingId);

  for (const bad of ['_leading_underscore', 'ws/slash', 'ws space', 'ws..dot', 'a'.repeat(129)]) {
    assert.throws(() => normalizeEditionHost({ ...base, workspaceId: bad }), /loopback Workspace Host identity/);
    assert.throws(() => normalizeEditionHost({ ...base, nodeId: bad }), /Invalid Workspace Host nodeId/);
    assert.throws(() => normalizeEditionHost({ ...base, authorityId: bad }), /Invalid Workspace Host authorityId/);
    assert.throws(() => normalizeEditionHost({ ...base, streamId: bad }), /Invalid Workspace Host streamId/);
  }
});
