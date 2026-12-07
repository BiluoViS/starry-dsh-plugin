import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WorkspaceEditionReader } from '../lib/dsh/workspace-edition-reader.js';
import { loadInstalledRole } from '../lib/dsh/installed-role.js';
import { InjectionCoreWorker } from '../lib/dsh/core-worker.js';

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

test('paired fixed character and worldbook resolve in compiled Dart worker without an account', async t => {
  const input = fixture();
  const graph = await loadInstalledRole(await listen(t, input), input.edition);
  assert.ok(!('accountId' in graph.payload));
  assert.equal(graph.title, 'Ada');
  assert.equal(graph.skills.length, 1);
  assert.equal(graph.skills[0].required, true);
  assert.deepEqual(Buffer.from(graph.skills[0].skill_snapshot.files[0].content, 'base64'), input.skillText);
  const worker = new InjectionCoreWorker(6_000);
  t.after(() => worker.reset());
  const request = { model: 'test-model', probe: 'harbor', assetLocators: graph.assetLocators };
  const result = await worker.resolve(graph.payload, request);
  assert.match(result.card.systemText, /Fixed luminous captain/);
  assert.deepEqual(result.entries.map(entry => [entry.uid, entry.content]), [['fixed-lore', 'The harbor gate is violet.']]);
  await assert.rejects(worker.resolve(graph.payload, { ...request, assetLocators: graph.assetLocators.slice(0, 1) }));
  await assert.rejects(worker.resolve({ ...graph.payload, accountId: '1001' }, request));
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
