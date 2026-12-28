import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { setTimeout } from "node:timers/promises";
import { join } from "node:path";
import test from "node:test";
import { RoleOperations } from "../lib/dsh/role-operations.js";
import { RolePreviewChanged } from "../lib/dsh/role-commands.js";
import { ROLE_RECORD } from "../lib/dsh/role.js";
import { selectionRecord } from "./role-fixtures.mjs";
import { nativeFixedRoleStore, FIXED_ROLE_UNAVAILABLE } from "../lib/dsh/native-fixed-role-store.js";
import { fixture as storageFixture } from "./fixed-role-store-fixture.mjs";

async function fixture(t, useOwner = false, warn = error => assert.fail(String(error))) {
  const home = await mkdtemp(join(tmpdir(), "starry-role-op-"));
  const agents = new Map(), created = [], archived = [];
  const workspace = { id: "workspace-1", path: await import("node:fs/promises").then(fs => fs.realpath(home)),
    sessionIds: [], async attachSession(id) { this.sessionIds.push(id); } };
  const workspaces = [workspace];
  const old = selectionRecord(), nextId = "b".repeat(64);
  const parameters = { version: 2, title: "Ada", ...Object.fromEntries(
    ["accountId", "backendId"].map(key => [key, old.identity[key]])), assetLocators: old.assetLocators, expectedVersions: {} };
  let flushFailure = false;
  let client = "f280d678-2aa1-42e8-93d4-74d39a687255";
  let referenceAuthorized = true;
  let lostAction;
  const receipts = [], pins = new Set();
  let skillFailure = false;
  let unavailable = [];
  const book = "30000000-0000-4000-8000-000000000001";
  const bookLocator = old.assetLocators[0].split("#")[0] + "#worldbook/" + book;
  const host = {
    workspaceRegistry: {
      get: id => workspaces.find(item => item.id === id),
      list: () => workspaces,
      async create(path, _title) {
        const existing = workspaces.find(item => item.path === path);
        if (existing) return { id: existing.id };
        const createdWorkspace = { id: `workspace-${workspaces.length + 1}`, path, sessionIds: [],
          async attachSession(id) { this.sessionIds.push(id); } };
        workspaces.push(createdWorkspace);
        return { id: createdWorkspace.id };
      },
      archivedSessionIds: archived,
      archiveSession: async id => { if (!archived.includes(id)) archived.push(id); },
      unarchiveSession: async id => { if (archived.includes(id)) archived.splice(archived.indexOf(id), 1); } },
    agents: { get: id => agents.get(id) },
    sessions: { get: id => agents.get(id)?.session, async flush() {
      receipts.push("flush");
      if (flushFailure) throw new Error("disk busy");
      return true;
    } },
    sessionQuery: { async observeSession(id, options) {
      assert.equal(options.projectionMode, "none");
      const agent = agents.get(id);
      if (!agent) throw Object.assign(new Error("absent"), { code: "SESSION_QUERY_SESSION_NOT_FOUND" });
      return { header: agent.session.readonlyView().header, events: agent.events.slice(), [Symbol.dispose]() {} };
    } },
    sessionController: {
      async create({ sessionId, workspaceId }) {
        const target = workspaces.find(item => item.id === workspaceId);
        assert.ok(target, "session must belong to a registered workspace");
        const events = [];
        created.push(sessionId);
        const header = { id: sessionId, cwd: target.path, createdAt: created.length, origin: "user" };
        agents.set(sessionId, { id: sessionId, status: "idle", cwd: target.path, events, session: { id: sessionId, snapshotEvents: () => events, readonlyView: () => ({ header: { ...header, cwd: agents.get(sessionId)?.cwd ?? header.cwd } }) } });
        await target.attachSession(sessionId);
        return { sessionId };
      },
      async rename({ sessionId, title }) { agents.get(sessionId).title = title; },
      async resolveAgent(id) { return { agent: agents.get(id) }; },
    },
  };
  const roleAdapter = {
    async prepare(selection, operationId, signal) {
      signal.throwIfAborted();
      const id = selection.snapshotId ?? old.snapshot.id;
      return selectionRecord({ operationId, id, characterVersion: id === nextId ? "6" : "5" });
    },
    async applySelection(agent, role, signal, guard, expectedUnavailable) {
      signal.throwIfAborted();
      guard();
      if (expectedUnavailable && JSON.stringify(expectedUnavailable) !== JSON.stringify(unavailable)) {
        throw new RolePreviewChanged("可用的 Skill 已变化，请重新准备并确认");
      }
      agent.events.push({ type: ROLE_RECORD, data: role });
    },
    async preflightSelection() {
      if (skillFailure) throw new Error("缺少必要 Skill 工具");
      return unavailable;
    },
    runtime: () => ({ configuredGraph: async role => {
      const next = role.snapshot.id === nextId;
      return { payload: { assets: [{ locator: old.assetLocators[0], content: { name: "Ada" } },
        { locator: bookLocator, content: { name: "旧城" } }] }, versions: { [bookLocator]: next ? "12" : "9" },
      bindings: [{ worldbook_id: book, enabled: !next, sort_order: 0 }],
      skills: [{ id: "skill-binding", skill_id: "skill", skill_snapshot: { display_name: "寻路" },
        enabled: true, activation: next ? "on_demand" : "always", required: false, sort_order: 0, purpose: "" }] };
    } }),
  };
  const installed = { pairingId: '9'.repeat(64), editionId: 'a'.repeat(64) };
  let editionDamaged = false;
  let onCheck;
  const device = {
    list: async () => ({ roles: [{ id: installed.editionId, title: 'Fixed Device Role' }], next: '', pairingId: installed.pairingId, clientId: client }),
    installTarget: async () => ({ pairingId: installed.pairingId, clientId: client }),
    async ensureCharacter(target, expected, accountId, requestKey, signal) {
      signal.throwIfAborted();
      assert.equal(expected, client);
      assert.equal(accountId, '1001');
      assert.equal(requestKey, 'c'.repeat(64));
      if (target.editionId !== installed.editionId) throw new Error('installation denied');
      receipts.push('checked');
    },
    async check(role, signal) {
      signal.throwIfAborted();
      assert.equal(role.pairingId, installed.pairingId);
      assert.equal(role.editionId, installed.editionId);
      if (editionDamaged) throw new Error("原资料库固定版损坏，请使用归档修复");
      await onCheck?.();
    },
    async prepare(input, operationId, signal) {
      signal.throwIfAborted();
      if (input.pairingId !== installed.pairingId) throw new Error('different device');
      return { schema: 'starry.installed-role', schemaVersion: 1, ...input, titleAtSelection: 'Fixed Device Role', operationId };
    },
    async confirm(role, signal) {
      signal.throwIfAborted();
      assert.equal(role.pairingId, installed.pairingId);
    },
    async referenceOwner() { return client; },
    async maintainReference(role, expected, key, action, signal) {
      signal.throwIfAborted();
      if (expected !== client) throw new Error("registration has changed");
      if (!referenceAuthorized) throw new Error("reference authority disabled");
      const pin = `${client}/${role.editionId}/${key}`;
      receipts.push([action, pin]);
      if (action === "register") pins.add(pin);
      else pins.delete(pin);
      if (lostAction === action) { lostAction = undefined; throw new Error("reference response lost"); }
    },
    async commit(agent, role, signal, guard) {
      signal.throwIfAborted();
      guard();
      assert([...pins].some(pin => pin.startsWith(`${client}/${role.editionId}/${agent.id}:`)));
      receipts.push("append");
      agent.events.push({ type: ROLE_RECORD, data: role });
    },
  };
  const stored=useOwner?await storageFixture():undefined;
  const life=new AbortController();
  const native=stored?nativeFixedRoleStore(workspace.path,host,stored.store,life.signal):undefined;
  if(native) {
    device.owned={read:(id,header,op)=>op?native.intended(id,op,header):native.read(id,undefined,header),reserve:native.reserve,summary:native.summary};
    device.commit=async(agent,role,signal,guard,parked)=>{
      assert([...pins].some(pin=>pin.startsWith(client+"/"+role.editionId+"/"+agent.id+":")));
      receipts.push("native");
      await native.commit(role,agent.id,{beginStep:async exact=>exact,assertStep:async()=>{}},signal,guard,()=>{},parked?agent.id:undefined);
    };
  }
  let operations;
  const restart = (cloud = true) => {
    operations?.dispose();
    operations = new RoleOperations(home, "isolated-profile", host, cloud ? () => roleAdapter : undefined, warn,
      async () => join(home, "documents"), () => ["预设「自定义」"], device);
  };
  restart();
  t.after(async () => { operations.dispose(); life.abort(); await stored?.store.close(); await rm(home, { recursive: true, force: true }); });
  const post = async body => {
    const reply = await operations.serve(new Request("http://localhost/api/starry.role-operations", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { http: reply.status, ...await reply.json() };
  };
  const settled = async requestId => {
    for (let attempt = 0; attempt < 250; attempt++) {
      const reply = await post({ requestId, action: "status" });
      if (!["preparing", "authorizing"].includes(reply.status)) return reply;
      await setTimeout(2);
    }
    assert.fail("owner operation did not settle");
  };
  const start = requestId => post({ action: "start", kind: "new", role: parameters, workspaceId: workspace.id, requestId });
  const journalPath = id => join(home, "starry", createHash("sha256").update(JSON.stringify("isolated-profile")).digest("hex"), "role-operations", id + ".json");
  return { post, start, settled, restart, native, stored, journalPath, recover: () => operations.recover(), agents, created, archived, installed, nextId, parameters, workspaces,
    receipts, pins, replaceRegistration: () => { client = "fa04982e-b251-4356-b1e5-1f3d838cb131"; },
    referenceAuthorized: value => { referenceAuthorized = value; }, loseResponse: action => { lostAction = action; },
    unavailable: value => { unavailable = value; },
    editionDamaged: value => { editionDamaged = value; },
    onCheck: callback => { onCheck = callback; },
    flushFailure: value => { flushFailure = value; }, skillFailure: value => { skillFailure = value; } };
}

test("owner device action lists exact versions and writes only the durable reference before unparking", async t => {
  const suite = await fixture(t);
  const listed = await suite.post({ action: 'installed-list' });
  assert.deepEqual(listed.roles, [{ id: suite.installed.editionId, title: 'Fixed Device Role' }]);
  const intent = { action: 'start', kind: 'new', requestId: 'device-one', workspaceId: 'workspace-1', installed: suite.installed };
  const smuggled = await suite.post({ ...intent, installed: { ...suite.installed, origin: 'http://127.0.0.1:80/' } });
  assert.equal(smuggled.http, 409);
  await suite.post({ ...intent, requestId: 'device-other', installed: { ...suite.installed, pairingId: 'f'.repeat(64) } });
  assert.match((await suite.settled('device-other')).message, /different device/);
  assert.equal(suite.created.length, 0);
  suite.flushFailure(true);
  await suite.post(intent);
  assert.match((await suite.settled('device-one')).message, /disk busy/);
  assert.deepEqual(suite.archived, suite.created);
  suite.restart();
  suite.flushFailure(false);
  await suite.recover();
  const committed = await suite.settled('device-one');
  assert.equal(committed.status, 'committed');
  assert.equal(suite.created.length, 1);
  assert.deepEqual(suite.archived, []);
  assert.deepEqual(suite.agents.get(committed.sessionId).events, [{ type: ROLE_RECORD,
    data: { schema: 'starry.installed-role', schemaVersion: 1, ...suite.installed,
      titleAtSelection: 'Fixed Device Role', operationId: 'device-one' } }]);
  assert.equal((await suite.post({ ...intent, installed: { ...suite.installed, editionId: 'b'.repeat(64) } })).http, 409);
});

test("install-and-open opens only a checked paired edition in its dedicated role workspace", async t => {
  const suite = await fixture(t);
  suite.restart(false);
  const input = { action: 'install-and-open', requestId: 'open-device', accountId: '1001',
    editionId: suite.installed.editionId, requestKey: 'c'.repeat(64) };
  assert.ok((await suite.post({ action: 'installed-list' })).clientId);
  for (const bad of [{ editionId: 'bad' }, { requestId: undefined }, { requestKey: 'xyz' }, { accountId: 1001 },
    { accountId: 'abc' }, { workspaceId: 'workspace-1' }, { clientId: 'fake' }, { credential: 'fake' }]) {
    assert.equal((await suite.post({ ...input, ...bad })).http, 400);
  }
  await suite.post({ ...input, requestId: 'open-missing', editionId: 'b'.repeat(64) });
  assert.match((await suite.settled('open-missing')).message, /installation denied/);
  assert.equal(suite.created.length, 0);
  const opened = await suite.post(input);
  await suite.post(input);
  assert.equal(opened.http, 200);
  const committed = await suite.settled("open-device");
  assert.equal(committed.status, "committed");
  assert.equal(typeof committed.sessionId, "string");
  assert.equal(suite.created.length, 1);
  const agent = suite.agents.get(committed.sessionId);
  assert.equal(agent.events.at(-1).data.operationId, "open-device");
  assert.match(agent.cwd.replaceAll("\\", "/"), /\/documents\/Starry\/角色工作区\/[a-f0-9]{64}$/);
  assert.equal(suite.receipts.filter(item => item === 'checked').length, 1);
  for (const different of [{ accountId: '1002' }, { requestKey: 'f'.repeat(64) }, { editionId: 'b'.repeat(64) }]) {
    assert.equal((await suite.post({ ...input, ...different })).http, 409);
  }
  await suite.post({ ...input, requestId: 'open-again' });
  const again = await suite.settled("open-again");
  assert.equal(again.status, "committed");
  assert.equal(again.sessionId, committed.sessionId);
  assert.equal(suite.created.length, 1);
  suite.replaceRegistration();
  assert.equal((await suite.post(input)).http, 409);
});

test("native install receipt names the journal pairing and unique current workspace", async t => {
  const suite = await fixture(t, true);
  suite.restart(false);
  const input = { action: "install-and-open", requestId: "native-web-open", accountId: "1001", editionId: suite.installed.editionId, requestKey: "c".repeat(64) };
  await suite.post(input);
  const committed = await suite.settled(input.requestId);
  assert.equal(committed.status, "committed", JSON.stringify(committed));
  const owner = suite.workspaces.filter(workspace => workspace.sessionIds.includes(committed.sessionId));
  assert.equal(owner.length, 1);
  assert.equal(committed.workspaceId, owner[0].id);
  assert.equal(committed.pairingId, suite.installed.pairingId);
  const summary = (await suite.post({ action: "summaries", sessionIds: [committed.sessionId] })).items[0];
  assert.equal(summary.editionId, input.editionId);
  assert.equal(summary.pairingId, committed.pairingId);
  assert.equal(summary.targetRevision, committed.targetRevision);
  assert.equal(suite.created.length, 1);
  suite.restart(false);
  assert.deepEqual(await suite.post({ action: "status", requestId: input.requestId }), committed);
  await suite.post(input); assert.equal(suite.created.length, 1);
  const unrelated = suite.workspaces.find(workspace => workspace.id !== owner[0].id);
  unrelated.sessionIds.push(committed.sessionId);
  assert.equal((await suite.post({ action: "status", requestId: input.requestId })).http, 409);
});

test("current role check reads the persisted version and never mutates session or reference", async t => {
  const suite = await fixture(t);
  const request = { action: 'installed-check', sourceId: 'missing-session' };
  assert.equal((await suite.post({ ...request, editionId: suite.installed.editionId })).http, 400);
  assert.equal((await suite.post(request)).http, 404);
  await suite.post({ action: 'start', kind: 'new', requestId: 'create-for-check', workspaceId: 'workspace-1', installed: suite.installed });
  const committed = await suite.settled('create-for-check');
  assert.equal(committed.status, 'committed');
  const agent = suite.agents.get(committed.sessionId);
  const events = structuredClone(agent.events);
  const receipts = structuredClone(suite.receipts);
  const check = { ...request, sourceId: committed.sessionId };
  assert.deepEqual(await suite.post(check), { status: 'readable', editionId: suite.installed.editionId, http: 200 });
  suite.editionDamaged(true);
  assert.match((await suite.post(check)).message, /归档修复/);
  assert.deepEqual(agent.events, events);
  assert.deepEqual(suite.receipts, receipts);
  suite.editionDamaged(false);
  suite.onCheck(() => agent.events.push({ type: ROLE_RECORD, data: {
    ...events.at(-1).data, editionId: 'b'.repeat(64), operationId: 'concurrent-change',
  } }));
  assert.match((await suite.post(check)).message, /版本已改变/);
  assert.equal(agent.events.length, events.length + 1);
  assert.deepEqual(suite.receipts, receipts);
});

test("owner confirmation requires protection, and lost replies retry the same pin and native record", async t => {
  const suite = await fixture(t);
  const intent = { action: "start", kind: "new", requestId: "new-protected", workspaceId: "workspace-1", installed: suite.installed };
  suite.referenceAuthorized(false);
  await suite.post(intent);
  assert.match((await suite.settled(intent.requestId)).message, /authority disabled/);
  assert.equal(suite.created.length, 0);
  assert.equal(suite.pins.size, 0);
  suite.referenceAuthorized(true);
  suite.loseResponse("register");
  await suite.post(intent);
  assert.match((await suite.settled(intent.requestId)).message, /response lost/);
  assert.equal(suite.created.length, 0);
  assert.equal(suite.pins.size, 1);
  suite.restart(false);
  await suite.recover();
  const committed = await suite.settled(intent.requestId);
  assert.equal(committed.status, "committed");
  assert.equal(suite.created.length, 1);
  assert.deepEqual(suite.receipts.slice(0, 2), [["register", [...suite.pins][0]], ["register", [...suite.pins][0]]]);
  assert.deepEqual(suite.receipts.slice(2), ["append", "flush"]);
  const existing = await suite.post({ ...intent, requestId: "reuse-protected" });
  assert.ok(existing.status);
  assert.equal((await suite.settled("reuse-protected")).sessionId, committed.sessionId);
  assert.equal(suite.created.length, 1);
  assert.equal(suite.pins.size, 1);
});

test("edition changes preserve history and both pins until flush; release is safely replayed", async t => {
  const suite = await fixture(t);
  await suite.post({ action: "start", kind: "new", requestId: "open-A", installed: suite.installed, workspaceId: "workspace-1" });
  const { sessionId } = await suite.settled("open-A");
  const [firstPin] = suite.pins;
  const agent = suite.agents.get(sessionId);
  agent.events.push({ type: "user/message", data: { text: "unchanged" } });
  const start = { action: "start", kind: "update", requestId: "apply-B", sourceId: sessionId,
    installed: { ...suite.installed, editionId: suite.nextId } };
  await suite.post(start);
  assert.equal((await suite.settled(start.requestId)).status, "prepared");
  assert.deepEqual([...suite.pins], [firstPin]);
  suite.flushFailure(true);
  await suite.post({ action: "apply", requestId: start.requestId });
  assert.match((await suite.settled(start.requestId)).message, /disk busy/);
  assert.equal(suite.pins.size, 2);
  assert.equal(suite.receipts.at(-1), "flush");
  assert.equal((await suite.post({ action: "cancel", requestId: start.requestId })).http, 409);
  suite.flushFailure(false);
  suite.loseResponse("release");
  await suite.post({ action: "apply", requestId: start.requestId });
  assert.match((await suite.settled(start.requestId)).message, /response lost/);
  assert.equal(suite.pins.has(firstPin), false);
  assert.equal(suite.pins.size, 1);
  suite.restart(false);
  await suite.recover();
  assert.equal((await suite.settled(start.requestId)).sessionId, sessionId);
  assert.deepEqual(agent.events.map(event => event.data.operationId ?? event.data.text), ["open-A", "unchanged", "apply-B"]);
  const back = { ...start, requestId: "return-A", installed: suite.installed };
  await suite.post(back);
  assert.equal((await suite.settled(back.requestId)).status, "prepared");
  await suite.post({ action: "apply", requestId: back.requestId });
  assert.equal((await suite.settled(back.requestId)).sessionId, sessionId);
  const [current] = suite.pins;
  assert.ok(current.includes(`/${suite.installed.editionId}/${sessionId}:`));
  assert.notEqual(current, firstPin);
  assert.equal(suite.pins.size, 1);
});

test("retired Web role updates are rejected without state changes; native role update remains available", async t => {
  for (const owned of [true, false]) {
    const suite = await fixture(t, owned); suite.restart(false);
    const match = { action: "installed-match", workspaceId: "host-library", instanceId: "host-instance" };
    assert.ok((await suite.post(match)).http >= 400, "retired match must not disclose a pairing");
    await suite.post({ action: "start", kind: "new", requestId: "existing", installed: suite.installed, workspaceId: "workspace-1" });
    const { sessionId } = await suite.settled("existing");
    const read = () => owned ? suite.native.read(sessionId) : suite.agents.get(sessionId).events.at(-1).data;
    const prior = structuredClone(read()), pins = [...suite.pins], events = structuredClone(suite.agents.get(sessionId).events);
    const start = { action: "start", kind: "update", requestId: "native-preview", sourceId: sessionId,
      installed: { ...suite.installed, editionId: suite.nextId } };
    const webUpdate = { workspaceId: "host-library", instanceId: "host-instance", priorEditionId: suite.installed.editionId };
    for (const candidate of [webUpdate, null, {}]) {
      assert.equal((await suite.post({ ...start, requestId: "retired-web-preview", webUpdate: candidate })).http, 409);
      assert.equal((await suite.post({ action: "status", requestId: "retired-web-preview" })).http, 404);
      assert.deepEqual(read(), prior); assert.deepEqual([...suite.pins], pins);
      assert.deepEqual(suite.agents.get(sessionId).events, events);
    }
    await suite.post(start); assert.equal((await suite.settled(start.requestId)).status, "prepared");
    assert.deepEqual(read(), prior);
    await suite.post({ action: "apply", requestId: start.requestId });
    const accepted = await suite.settled(start.requestId); assert.equal(accepted.status, "committed", JSON.stringify(accepted));
    assert.equal(accepted.sessionId, sessionId); assert.equal(read().editionId, suite.nextId); assert.equal(suite.created.length, 1);
    if (owned) assert.deepEqual(suite.agents.get(sessionId).events, events);
  }
});

test("retired persisted Web intent cannot resume as a native confirmation", async t => {
  const warnings = [];
  const suite = await fixture(t, true, error => warnings.push(String(error))); suite.restart(false);
  await suite.post({ action: "start", kind: "new", requestId: "existing", installed: suite.installed, workspaceId: "workspace-1" });
  const { sessionId } = await suite.settled("existing");
  const requestId = "retired-journal";
  await suite.post({ action: "start", kind: "update", sourceId: sessionId, requestId, installed: { ...suite.installed, editionId: suite.nextId } });
  assert.equal((await suite.settled(requestId)).status, "prepared");
  const file = suite.journalPath(requestId), journal = JSON.parse(await readFile(file, "utf8"));
  journal.intent.webUpdate = { workspaceId: "host-library", instanceId: "host-instance", priorEditionId: suite.installed.editionId };
  journal.phase = "committing";
  const raw = JSON.stringify(journal); await writeFile(file, raw);
  suite.restart(false);
  const prior = structuredClone(suite.native.read(sessionId)), pins = [...suite.pins];
  await suite.recover();
  assert.equal(warnings.length, 1);
  assert.equal((await suite.post({ action: "status", requestId })).http, 409);
  assert.equal((await suite.post({ action: "apply", requestId })).http, 409);
  assert.deepEqual(suite.native.read(sessionId), prior); assert.deepEqual([...suite.pins], pins);
  assert.equal(await readFile(file, "utf8"), raw, "retired journal is not modified or replayed");
});

test("a prepared native confirmation cannot replace a binding that went away and back", async t => {
  const suite = await fixture(t, true); suite.restart(false);
  await suite.post({ action: "start", kind: "new", requestId: "existing", installed: suite.installed, workspaceId: "workspace-1" });
  const { sessionId } = await suite.settled("existing");
  const next = { ...suite.installed, editionId: suite.nextId };
  const base = { action: "start", kind: "update", sourceId: sessionId, installed: next };
  await suite.post({ ...base, requestId: "native-old-preview" });
  assert.equal((await suite.settled("native-old-preview")).status, "prepared");
  for (const [requestId, installed] of [["independent-update", next], ["return-to-old-edition", suite.installed]]) {
    await suite.post({ ...base, requestId, installed });
    assert.equal((await suite.settled(requestId)).status, "prepared");
    await suite.post({ action: "apply", requestId });
    assert.equal((await suite.settled(requestId)).sessionId, sessionId);
  }
  const prior = structuredClone(suite.native.read(sessionId));
  const events = suite.agents.get(sessionId).events.slice();
  await suite.post({ action: "apply", requestId: "native-old-preview" });
  assert.equal((await suite.settled("native-old-preview")).status, "error");
  assert.deepEqual(suite.native.read(sessionId), prior);
  assert.deepEqual(suite.agents.get(sessionId).events, events);
  assert.equal(suite.pins.size, 1);
});

test("a journal with a possibly registered pin cannot transfer its authority on re-pair", async t => {
  const suite = await fixture(t);
  const intent = { action: "start", kind: "new", requestId: "lost-registration", workspaceId: "workspace-1", installed: suite.installed };
  suite.loseResponse("register");
  await suite.post(intent);
  assert.match((await suite.settled(intent.requestId)).message, /response lost/);
  const before = [...suite.pins];
  suite.replaceRegistration();
  suite.restart(false);
  await suite.recover();
  assert.match((await suite.settled(intent.requestId)).message, /registration has changed/);
  assert.deepEqual([...suite.pins], before);
  assert.equal(suite.created.length, 0);
});

test("production cutover never resumes a parked legacy journal or accepts old commands", async t => {
  const suite = await fixture(t);
  suite.flushFailure(true);
  await suite.start('old-in-progress');
  assert.match((await suite.settled('old-in-progress')).message, /disk busy/);
  assert.deepEqual(suite.archived, suite.created);
  const original = suite.created[0];
  const records = suite.agents.get(original).events.slice();
  suite.restart(false);
  suite.flushFailure(false);
  await suite.recover();
  for (const action of ['start', 'status', 'apply', 'cancel', 'versions', 'disconnect']) {
    assert.equal((await suite.post({ action, requestId: 'old-in-progress' })).http, 410);
  }
  assert.deepEqual(suite.created, [original]);
  assert.deepEqual(suite.archived, [original]);
  assert.deepEqual(suite.agents.get(original).events, records);
});

test("manual migration previews the exact installed role and appends only after confirmation", async t => {
  const suite = await fixture(t);
  await suite.start('cloud-start');
  const { sessionId } = await suite.settled('cloud-start');
  const agent = suite.agents.get(sessionId);
  const message = { type: 'user/message', data: { text: 'keep my historical conversation' } };
  agent.events.push(message);
  const start = { action: 'start', kind: 'update', requestId: 'migrate', sourceId: sessionId, installed: suite.installed };
  await suite.post(start);
  const preview = await suite.settled('migrate');
  assert.equal(preview.status, 'prepared');
  assert.equal(preview.installed, true);
  assert.equal(preview.snapshotId, suite.installed.editionId);
  assert.equal(preview.priorTitle, 'Ada');
  assert.equal(agent.events.length, 2);
  suite.restart();
  await suite.recover();
  assert.equal((await suite.settled('migrate')).status, 'prepared');
  assert.equal(agent.events.length, 2);
  await suite.post({ action: 'apply', requestId: 'migrate' });
  assert.equal((await suite.settled('migrate')).sessionId, sessionId);
  assert.equal(suite.created.length, 1);
  assert.equal(agent.events[1], message);
  assert.equal(agent.events.at(-1).data.editionId, suite.installed.editionId);
  assert.equal(agent.events.at(-1).data.schema, 'starry.installed-role');
});

test("installed role migration never overwrites a selection changed since preview", async t => {
  const suite = await fixture(t);
  await suite.start('cloud-start');
  const { sessionId } = await suite.settled('cloud-start');
  const agent = suite.agents.get(sessionId);
  await suite.post({ action: 'start', kind: 'update', requestId: 'stale', sourceId: sessionId, installed: suite.installed });
  assert.equal((await suite.settled('stale')).status, 'prepared');
  const concurrent = { type: ROLE_RECORD, data: selectionRecord({ operationId: 'other', id: 'b'.repeat(64) }) };
  agent.events.push(concurrent);
  await suite.post({ action: 'apply', requestId: 'stale' });
  assert.match((await suite.settled('stale')).message, /会话在准备期间已改变/);
  assert.equal(agent.events.at(-1), concurrent);
  assert.equal(agent.events.length, 2);
});

test("an installed conversation can change edition in its own paired library only", async t => {
  const suite = await fixture(t);
  const prepared = newId => suite.post({
    action: 'start', kind: 'update', requestId: newId, sourceId: sessionId, installed: suite.installed,
  });
  await suite.start('rebind-source');
  const { sessionId } = await suite.settled('rebind-source');
  const agent = suite.agents.get(sessionId);
  const data = { schema: 'starry.installed-role', schemaVersion: 1, ...suite.installed,
    pairingId: 'f'.repeat(64), editionId: 'b'.repeat(64), titleAtSelection: 'Previously installed', operationId: 'previous' };
  agent.events.push({ type: ROLE_RECORD, data });
  await prepared('different-library');
  assert.match((await suite.settled('different-library')).message, /属于另一设备库/);
  assert.equal(agent.events.length, 2);
  data.pairingId = suite.installed.pairingId;
  await prepared('same-library');
  assert.equal((await suite.settled('same-library')).status, 'prepared');
  await suite.post({ action: 'apply', requestId: 'same-library' });
  assert.equal((await suite.settled('same-library')).sessionId, sessionId);
  assert.equal(agent.events.length, 3);
  assert.equal(agent.events.at(-1).data.editionId, suite.installed.editionId);
});

test("different requests reuse one empty matching draft; an active conversation is not reused", async t => {
  const suite = await fixture(t);
  await Promise.all([suite.start("first"), suite.start("second")]);
  const first = await suite.settled("first"), second = await suite.settled("second");
  assert.equal(first.status, "committed");
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(suite.created.length, 1);
  assert.equal(suite.agents.get(first.sessionId).events.length, 1);
  suite.agents.get(first.sessionId).events.push({ type: "user/message" });
  await suite.start("third");
  assert.notEqual((await suite.settled("third")).sessionId, first.sessionId);
  assert.equal(suite.created.length, 2);
  suite.restart();
  assert.equal((await suite.settled("first")).sessionId, first.sessionId);
  assert.equal((await suite.post({ action: "start", kind: "new", role: { ...suite.parameters, title: "other" },
    requestId: "first", workspaceId: "workspace-1" })).http, 409);
});

test("new from an old conversation requires a unique matching work directory or an explicit choice", async t => {
  const suite = await fixture(t);
  await suite.start("origin");
  const { sessionId } = await suite.settled("origin");
  const agent = suite.agents.get(sessionId);
  agent.events.push({ type: "user/message" });
  suite.workspaces.push({ id: "conflict", path: suite.workspaces[0].path, sessionIds: [sessionId] });
  await suite.post({ action: "start", kind: "new", sourceId: sessionId, requestId: "conflict" });
  assert.match((await suite.settled("conflict")).message, /原会话的工作区不可用/);
  suite.workspaces.pop();
  agent.cwd = tmpdir();
  await suite.post({ action: "start", kind: "new", sourceId: sessionId, requestId: "mismatch" });
  assert.match((await suite.settled("mismatch")).message, /原会话的工作区不可用/);
  assert.deepEqual(suite.created, [sessionId]);
  await suite.post({ action: "start", kind: "new", sourceId: sessionId, requestId: "explicit", workspaceId: "workspace-1" });
  assert.equal((await suite.settled("explicit")).status, "committed");
  assert.equal(suite.created.length, 2);
  assert.equal(agent.cwd, tmpdir(), "choosing a workspace does not move the old conversation");
});

test("recovery uses the reserved ID and never appends the same selection twice", async t => {
  const suite = await fixture(t);
  suite.flushFailure(true);
  await suite.start("retry");
  assert.match((await suite.settled("retry")).message, /disk busy/);
  assert.deepEqual(suite.archived, suite.created, "a failed allocation is hidden from the ordinary conversation list");
  suite.restart();
  suite.flushFailure(false);
  await suite.recover();
  const replay = await suite.settled("retry");
  assert.equal(replay.status, "committed");
  assert.deepEqual(suite.created, [replay.sessionId]);
  assert.deepEqual(suite.archived, [], "a successful retry restores the same archived draft");
  assert.equal(suite.agents.get(replay.sessionId).events.length, 1);
});

test("a native queued message prevents reuse even before a turn starts", async t => {
  const suite = await fixture(t);
  await suite.start("queued");
  const { sessionId } = await suite.settled("queued");
  const original = suite.agents.get(sessionId);
  const splice = { type: "agent/inbox/spliced", data: { inserted: ["queued message"] } };
  original.events.push(splice);
  await suite.start("fresh");
  const result = await suite.settled("fresh");
  assert.equal(result.status, "committed");
  assert.notEqual(result.sessionId, sessionId);
  assert.equal(original.events.at(-1), splice);
  assert.deepEqual(suite.archived, []);
});

test("update preview preserves the log and application waits for a running turn", async t => {
  const suite = await fixture(t);
  await suite.start("origin");
  const { sessionId } = await suite.settled("origin");
  const agent = suite.agents.get(sessionId);
  suite.skillFailure(true);
  await suite.post({ action: "start", kind: "update", sourceId: sessionId, snapshotId: suite.nextId, requestId: "update" });
  assert.match((await suite.settled("update")).message, /缺少必要 Skill 工具/);
  assert.equal(agent.events.length, 1);
  suite.skillFailure(false);
  await suite.post({ action: "start", kind: "update", sourceId: sessionId, snapshotId: suite.nextId, requestId: "update" });
  const preview = await suite.settled("update");
  assert.equal(preview.characterVersion, "6");
  assert.deepEqual(preview.books.map(item => [item.name, item.before.version, item.after.version, item.after.bindings[0].enabled]),
    [["旧城", "9", "12", false]]);
  assert.deepEqual(preview.skills.map(item => [item.name, item.before.activation, item.after.activation]),
    [["寻路", "always", "on_demand"]]);
  assert.deepEqual(preview.localConfig, ["预设「自定义」"]);
  assert.equal(agent.events.length, 1);
  agent.status = "running";
  await suite.post({ action: "apply", requestId: "update" });
  const waiting = await suite.post({ action: "status", requestId: "update" });
  assert.equal(waiting.status, "preparing");
  assert.match(waiting.message, /当前回合/);
  assert.equal(agent.events.length, 1);
  agent.status = "idle";
  assert.equal((await suite.settled("update")).sessionId, sessionId);
  assert.deepEqual(agent.events.map(event => event.data.characterVersion), ["5", "6"]);
});

test("changed optional Skill availability requires a fresh preview and explicit apply", async t => {
  const suite = await fixture(t);
  await suite.start("origin");
  const { sessionId } = await suite.settled("origin");
  const agent = suite.agents.get(sessionId);
  const update = { action: "start", kind: "update", sourceId: sessionId, snapshotId: suite.nextId, requestId: "update" };
  const apply = { action: "apply", requestId: "update" };
  await suite.post(update);
  assert.deepEqual((await suite.settled("update")).unavailable, []);
  const lost = [{ id: "skill-binding", name: "寻路", reason: "缺少工具" }];
  suite.unavailable(lost);
  await suite.post(apply);
  const stale = await suite.settled("update");
  assert.match(stale.message, /重新准备/);
  assert.equal(stale.code, "preview_required");
  assert.equal(agent.events.length, 1);
  const retry = await suite.post(apply);
  assert.equal(retry.http, 409);
  assert.equal(retry.code, "preview_required");
  await suite.post(update);
  assert.deepEqual((await suite.settled("update")).unavailable, lost);
  assert.equal(agent.events.length, 1);
  await suite.post(apply);
  assert.equal((await suite.settled("update")).status, "committed");
  assert.equal(agent.events.length, 2);
});

test("batch recovery operations cannot overwrite a restored or archived conversation", async t => {
  const suite = await fixture(t);
  await suite.start("origin");
  const { sessionId } = await suite.settled("origin");
  const agent = suite.agents.get(sessionId);
  const start = requestId => suite.post({ action: "start", kind: "update", sourceId: sessionId,
    snapshotId: suite.nextId, recoveryOnly: true, requestId });
  await start("already-active");
  assert.match((await suite.settled("already-active")).message, /已恢复/);
  const { schema, schemaVersion, identity, titleAtSelection } = agent.events[0].data;
  agent.events.push({ type: ROLE_RECORD, data: { schema, schemaVersion, identity, titleAtSelection, status: "unverified" } });
  await start("archived-during-preview");
  assert.equal((await suite.settled("archived-during-preview")).status, "prepared");
  assert.equal(agent.events.length, 2);
  suite.archived.push(sessionId);
  await suite.post({ action: "apply", requestId: "archived-during-preview" });
  assert.match((await suite.settled("archived-during-preview")).message, /已归档/);
  assert.equal(agent.events.length, 2);
  suite.archived.pop();
  await start("restore");
  assert.equal((await suite.settled("restore")).status, "prepared");
  await suite.post({ action: "apply", requestId: "restore" });
  assert.equal((await suite.settled("restore")).status, "committed");
  assert.equal(agent.events.length, 3);
  assert.equal(agent.events.at(-1).data.snapshot.id, suite.nextId);
});

test("native owner journal resumes after durable selection without a second append or binding and reports exact operation receipt", async t => {
  const suite = await fixture(t,true);
  suite.restart(false);
  const intent = { action: "start", kind: "new", requestId: "native-one", workspaceId: "workspace-1", installed: suite.installed };
  suite.flushFailure(true);
  await suite.post(intent);
  assert.match((await suite.settled("native-one")).message, /disk busy/);
  assert.equal(suite.created.length,1);
  const id=suite.created[0];
  assert.deepEqual(suite.archived,[id]);
  assert.equal(suite.native.read(id),FIXED_ROLE_UNAVAILABLE);
  assert.equal(suite.native.read(id,id).operationId,"native-one");
  assert.equal(suite.agents.get(id).events.length,0);
  const writes=()=>suite.stored.writes.filter(([name])=>name==="bindings").length;
  assert.equal(writes(),1);
  suite.restart(false);
  suite.flushFailure(false);
  await suite.post({action:"status",requestId:"native-one"});
  const committed=await suite.settled("native-one");
  assert.equal(committed.status,"committed");assert.equal(committed.sessionId,id);
  assert.equal(typeof committed.targetRevision,"string");assert.equal(writes(),1);
  assert.deepEqual(suite.archived,[]);assert.equal(suite.agents.get(id).events.length,0);
  const rows=await suite.post({action:"summaries",sessionIds:[id,"missing"]});
  assert.equal(rows.items[0].targetRevision,committed.targetRevision);
  assert.equal(rows.items[0].status,"active");assert.equal(rows.items[1].status,"unavailable");
  for(const bad of [[],[id,id],[id,"not valid"]]) assert.equal((await suite.post({action:"summaries",sessionIds:bad})).http,400);
  async function update(op,editionId) {
    await suite.post({action:"start",kind:"update",requestId:op,sourceId:id,installed:{...suite.installed,editionId}});
    const preview=await suite.settled(op);assert.equal(preview.status,"prepared",JSON.stringify(preview));
    await suite.post({action:"apply",requestId:op});
    const done=await suite.settled(op);assert.equal(done.status,"committed",JSON.stringify(done));return done;
  }
  const second=await update("native-two",suite.nextId);
  const third=await update("native-three",suite.installed.editionId);
  assert.notEqual(second.targetRevision,committed.targetRevision);
  assert.notEqual(third.targetRevision,committed.targetRevision);
  assert.equal((await suite.post({action:"status",requestId:"native-one"})).http,409);
  assert.equal((await suite.post({action:"status",requestId:"native-two"})).http,409);
  assert.equal((await suite.post({action:"status",requestId:"native-three"})).targetRevision,third.targetRevision);
  assert.equal(writes(),3);assert.equal(suite.created.length,1);assert.equal(suite.agents.get(id).events.length,0);
});

test("unavailable native candidates do not block reusable or new fixed sessions; direct unavailable selection stays closed", async t=>{
  const suite=await fixture(t,true);suite.restart(false);
  const start=requestId=>suite.post({action:"start",kind:"new",requestId,workspaceId:"workspace-1",installed:suite.installed});
  await start("available-origin");
  const first=await suite.settled("available-origin");
  assert.equal(first.status,"committed");
  const workspace=suite.workspaces[0], unavailable="closed-candidate",events=[];
  await suite.native.reserve(unavailable,workspace.id,"unavailable-reservation",new AbortController().signal);
  suite.agents.set(unavailable,{id:unavailable,status:"idle",cwd:workspace.path,events,session:{
    id:unavailable,snapshotEvents:()=>events,readonlyView:()=>({header:{id:unavailable,cwd:workspace.path,createdAt:2,origin:"user"}})
  }});
  workspace.sessionIds.push(unavailable);
  assert.equal(suite.native.read(unavailable),FIXED_ROLE_UNAVAILABLE);
  await start("reuse-available");
  const reused=await suite.settled("reuse-available");
  assert.equal(reused.status,"committed",JSON.stringify(reused));
  assert.equal(reused.sessionId,first.sessionId);
  assert.equal(suite.created.length,1);
  suite.agents.get(first.sessionId).events.push({type:"user/message",data:{text:"in use"}});
  await start("no-reusable");
  const fresh=await suite.settled("no-reusable");
  assert.equal(fresh.status,"committed",JSON.stringify(fresh));
  assert.notEqual(fresh.sessionId,first.sessionId);assert.notEqual(fresh.sessionId,unavailable);
  assert.equal(suite.created.length,2);
  const checked=await suite.post({action:"installed-check",sourceId:unavailable});
  assert.equal(checked.http,409);
  await suite.post({action:"start",kind:"update",sourceId:unavailable,requestId:"explicit-unavailable",installed:suite.installed});
  assert.match((await suite.settled("explicit-unavailable")).message,/固定版本不可用/);
  assert.equal(suite.native.read(unavailable),FIXED_ROLE_UNAVAILABLE);
  assert.equal(events.length,0);
});
