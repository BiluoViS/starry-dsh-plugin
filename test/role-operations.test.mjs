import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout } from "node:timers/promises";
import { join } from "node:path";
import test from "node:test";
import { RoleOperations } from "../lib/dsh/role-operations.js";
import { RolePreviewChanged } from "../lib/dsh/role-commands.js";
import { ROLE_RECORD } from "../lib/dsh/role.js";
import { selectionRecord } from "./role-fixtures.mjs";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "starry-role-op-"));
  const agents = new Map(), created = [], archived = [];
  const workspace = { id: "workspace-1", path: await import("node:fs/promises").then(fs => fs.realpath(home)),
    sessionIds: [], async attachSession(id) { this.sessionIds.push(id); } };
  const workspaces = [workspace];
  const old = selectionRecord(), nextId = "b".repeat(64);
  const parameters = { version: 2, title: "Ada", ...Object.fromEntries(
    ["accountId", "backendId"].map(key => [key, old.identity[key]])), assetLocators: old.assetLocators, expectedVersions: {} };
  let flushFailure = false;
  let skillFailure = false;
  let unavailable = [];
  const book = "30000000-0000-4000-8000-000000000001";
  const bookLocator = old.assetLocators[0].split("#")[0] + "#worldbook/" + book;
  const host = {
    workspaceRegistry: { get: id => id === workspace.id ? workspace : undefined, list: () => workspaces,
      archivedSessionIds: archived,
      archiveSession: async id => { if (!archived.includes(id)) archived.push(id); },
      unarchiveSession: async id => { if (archived.includes(id)) archived.splice(archived.indexOf(id), 1); } },
    agents: { get: id => agents.get(id) },
    sessions: { async flush() { if (flushFailure) throw new Error("disk busy"); return true; } },
    sessionQuery: { async observeSession(id, options) {
      assert.equal(options.projectionMode, "none");
      const agent = agents.get(id);
      if (!agent) throw Object.assign(new Error("absent"), { code: "SESSION_QUERY_SESSION_NOT_FOUND" });
      return { header: { cwd: agent.cwd ?? workspace.path }, events: agent.events.slice(), [Symbol.dispose]() {} };
    } },
    sessionController: {
      async create({ sessionId, workspaceId }) {
        assert.equal(workspaceId, workspace.id);
        const events = [];
        created.push(sessionId);
        agents.set(sessionId, { id: sessionId, status: "idle", events, session: { snapshotEvents: () => events } });
        await workspace.attachSession(sessionId);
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
  let operations;
  const restart = () => {
    operations?.dispose();
    operations = new RoleOperations(home, "isolated-profile", host, () => roleAdapter, error => assert.fail(String(error)),
      undefined, () => ["预设「自定义」"]);
  };
  restart();
  t.after(async () => { operations.dispose(); await rm(home, { recursive: true, force: true }); });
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
  return { post, start, settled, restart, recover: () => operations.recover(), agents, created, archived, nextId, parameters, workspaces,
    unavailable: value => { unavailable = value; },
    flushFailure: value => { flushFailure = value; }, skillFailure: value => { skillFailure = value; } };
}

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
