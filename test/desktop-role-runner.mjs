import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installDiscoveryFixture } from "./device-host-discovery-fixture.mjs";

// Electron's own Node can load the actual packaged modules from app.asar.
// Production record writes must go through the host loader.
const host = "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/";
const { Context } = await import(host + "cordis/lib/index.js");
const { Session, SessionStore, appendPluginRecord } = await import(host + "dsh-session/lib/index.js");
const { SessionController } = await import(host + "dsh-api-session-controller/lib/index.js");
const { SessionQueryEngine } = await import(host + "dsh-session-query/lib/index.js");
const { SessionTitleService } = await import(host + "dsh-session-title/lib/index.js");
const { WorkspaceRegistry } = await import(host + "dsh-workspace/lib/index.js");
const { Storage } = await import(host + "dsh-storage/lib/index.js");
const storageJSON = await import(host + "dsh-storage-json/lib/index.js");
const domain = await import(host + "dsh-storage-domain/lib/index.js");
const persistence = await import(host + "dsh-session-persistence-jsonl/lib/index.js");
const { createUserMessage, createSystemMessage, createAssistantMessage } = await import(host + "dsh-llm/lib/index.js");
const { SessionProjectionRegistry } = await import(host + "dsh-session-projection/lib/index.js");
const { SettingsForms } = await import(host + "dsh-settings/lib/index.js");
const { apply, Config } = await import("../lib/dsh/index.js");
const { inspectLastRequest } = await import("../lib/dsh/prompt-inspection.js");
const { ROLE_RECORD, roleAppearanceProjection } =
  await import("../lib/dsh/role.js");

const { DeviceRoleRuntime } = await import("../lib/dsh/device-role-runtime.js");
const { selectionRecord } = await import("./role-fixtures.mjs");
const input = [];
for await (const chunk of process.stdin) input.push(chunk);
const { host: address, registration, edition, replacement, installedProgram, editionTitles } = JSON.parse(Buffer.concat(input));
const scratch = await mkdtemp(join(resolve(tmpdir()), "starry-desktop-cutover-"));
const identity = installedProgram ? address : await installDiscoveryFixture(scratch, address);
const root = new Context();
root.baseUrl = pathToFileURL(join(scratch, "selected-profile") + "/").href;
const fetchRoutes = new Map(), live = new Map();
const inert = () => () => {};
const warnings = [];
let cloudCalls = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { cloudCalls++; throw new Error("Cloud must not be contacted"); };
const credentials = {
  readRecord: async key => records.get(key),
  modifyRecord: async () => assert.fail("unexpected grant write"),
  deleteRecord: async () => assert.fail("unexpected grant delete"),
  resolve: async () => { cloudCalls++; assert.fail("unexpected cloud credential lookup"); },
};
const records = new Map();
const runtime = new DeviceRoleRuntime(fileURLToPath(root.baseUrl), credentials);
records.set(runtime.credentialKey, { kind: "grant", payload: { schemaVersion: 1, host: identity, ...registration } });
const setup = ctx => apply(ctx.extend({ logger: { info() {}, warn(line) { warnings.push(line); } } }),
  { endpointFile: join(scratch, "no-endpoint.json"), injectRatio: 0.7, recallMaxCandidates: 0 });
{
  const settingsRoot = new Context();
  const inherited = {};
  const entry = { id: "starry", options: { id: "starry", config: {} } };
  entry.fiber = settingsRoot.plugin({ name: "starry-settings-fixture", Config, apply() {} }, entry.options.config);
  await entry.fiber;
  await settingsRoot.plugin(ctx => {
    ctx.provide("loader", { await: async () => {} });
    ctx.provide("profileContext", { home: join(scratch, "settings-fixture"), name: "fixture" });
    ctx.provide("configEditor", {
      configuration: () => [{ entry, inherited, override: entry.options.config }],
      entries: () => [entry],
      async edit(_entry, change) {
        entry.options.config = change(entry.options.config, inherited);
        await entry.fiber.update(entry.options.config);
      },
    });
  });
  try {
    await settingsRoot.plugin(SettingsForms);
    const native = settingsRoot.settings;
    const describe = () => native.describe({ redactSecrets: true }).find(view => view.ns === "starry");
    assert.deepEqual(describe().secrets, [{ path: ["apiKey"], set: false }]);
    await native.mutate("starry", [
      { op: "set", path: ["baseUrl"], value: "https://starry.example" },
      { op: "set", path: ["apiKey"], value: "fixture-secret" },
    ], describe().revision);
    const configured = describe();
    assert.deepEqual(configured.secrets, [{ path: ["apiKey"], set: true }]);
    assert.doesNotMatch(JSON.stringify(configured), /fixture-secret/);
    await native.mutate("starry", [{ op: "set", path: ["injectRatio"], value: 0.5 }], configured.revision);
    assert.equal(describe().value.injectRatio, 0.5);
    assert.equal(entry.options.config.apiKey, "fixture-secret");
    await native.mutate("starry", [
      { op: "unset", path: ["baseUrl"] }, { op: "unset", path: ["apiKey"] },
    ], describe().revision);
    assert.deepEqual(describe().secrets, [{ path: ["apiKey"], set: false }]);
    assert.equal(describe().value.baseUrl, "");
  } finally {
    await settingsRoot.fiber.dispose();
  }
}
{
  const log = Session.create("preset-request-replay");
  const original = createSystemMessage("ORIGINAL_SENT_SYSTEM");
  log.append("system/message", { turn: 1, step: 1, message: original }, { surfaceOp: "append" });
  log.append("request/header", { reason: "initial", header: { config: { model: "sent-model", provider: "fixture" },
    tools: [{ name: "sent-tool", description: "native", parameters: { type: "object" } }] } });
  log.append("user/message", createUserMessage({ content: [{ type: "text", text: "SENT_RUNTIME" }],
    source: { kind: "runtime-context" } }), { surfaceOp: "append" });
  log.append("assistant/message", { turn: 1, step: 1, message: createAssistantMessage({
    content: [{ type: "text", text: "ANSWER_MUST_NOT_BE_IN_REQUEST" }] }) }, { surfaceOp: "append" });
  log.append("system/message", { turn: 2, step: 1, message: createSystemMessage("UNSENT_EDIT") },
    { surfaceOp: { op: "replace", startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] });
  const actual = inspectLastRequest(log, log.id, { Session });
  assert.equal(actual.system, "ORIGINAL_SENT_SYSTEM");
  assert.equal(actual.model, "sent-model");
  assert.deepEqual(actual.runtime, ["SENT_RUNTIME"]);
  assert.equal(actual.tools[0].name, "sent-tool");
  assert.equal(actual.messageCount, 2, "the assistant settlement and subsequent unsent edits are excluded");
  assert.equal(inspectLastRequest(Session.create("never-sent"), "never-sent", { Session }), null);
}
try {
  await mkdir(join(scratch, "workdir"), { recursive: true });
  const workdir = await realpath(join(scratch, "workdir"));
  const services = await root.plugin(ctx => {
    const lookups = { configure() {}, register() {} };
    ctx.provide("typert", { lookups, contexts: { configureHost() {} }, resources: { register() {} },
      services: { register: inert } });
    ctx.provide("typertGateway", {});
    ctx.provide("attachments", { imageLimits: { maxImageBytes: 1_000_000, maxImagesPerMessage: 4,
      maxMessageImageBytes: 4_000_000, maxImagePixels: 1_000_000, maxImageDimension: 1000,
      mediaTypes: ["image/png"] } });
    ctx.provide("fileUploads", { registerAgentResolver: inert });
    ctx.provide("fs", {});
    ctx.provide("llm", {});
    ctx.provide("agentDefaultModel", { currentSelection: () => ({}) });
    ctx.provide("remoteAccess", {});
    ctx.provide("agents", {
      get: id => live.get(id), list: () => [...live.values()],
      async attach(created) {
        await root.sessions.enter(created);
        root.sessions.announce(created);
        created.requestContext = () => ({ contextWindow: 10000 });
        const owner = { id: created.id, session: created, status: "idle", ctx: root };
        live.set(created.id, owner);
        return { agent: owner };
      },
      async create(options) {
        // Tool and model drivers are not needed for this test. Let the public
        // SessionController allocate, name and attach a real persisted session.
        const created = root.sessions.prepare(options.sessionId, {
          meta: options.meta, seed: options.seed, inheritedEventCount: options.inheritedEventCount,
        });
        await root.sessionPersistence.create(created.header, { inheritedEventCount: created.inheritedEventCount });
        return this.attach(created);
      },
      async resume({ resumeSessionId }) {
        const handle = await root.sessionPersistence.open(resumeSessionId, "read");
        let resumed;
        try {
          const { events, eventState } = await handle.read();
          resumed = root.sessions.prepare(resumeSessionId, { seed: events, meta: handle.header,
            inheritedEventCount: handle.inheritedEventCount, eventState });
        } finally { await handle.close(); }
        return this.attach(resumed);
      },
    });
    ctx.provide("loader", { internal: {
      async import(specifier, parentURL, attributes) {
        assert.ok(["@deepseek-ai/dsh-session", "@deepseek-ai/dsh-scope",
          "@deepseek-ai/dsh-skill", "@deepseek-ai/dsh-skill-filesystem"].includes(specifier));
        assert.equal(parentURL, root.baseUrl);
        assert.deepEqual(attributes, {});
        return import(host + specifier.split("/")[1] + "/lib/index.js");
      },
    } });
    ctx.provide("dshHomePath", (...segments) => join(scratch, ...segments));
    ctx.provide("credentials", credentials);
    ctx.provide("authorization", { registerFlow: inert });
    ctx.provide("tokenMeter", { measure: () => ({ totalTokens: 100 }) });
    ctx.provide("connection", { fetch: { register(route) {
      fetchRoutes.set(route.path, route);
      return () => fetchRoutes.delete(route.path);
    } } });
  });
  await root.plugin(SessionStore);
  await root.plugin(SessionProjectionRegistry);
  await root.plugin(persistence, { root: join(scratch, "sessions"), compression: "zstd" });
  await root.plugin(Storage);
  await root.plugin(storageJSON, { root: join(scratch, "storages") });
  await root.plugin(domain, { backend: "json" });
  await root.plugin(WorkspaceRegistry);
  await root.plugin(SessionQueryEngine);
  await root.plugin(SessionTitleService, { fallbackMaxWords: 12, fallbackMaxBytes: 128, maxTitleBytes: 1024 });
  await root.plugin(SessionController, {});
  await root.plugin((await import(host + "dsh-skill/lib/index.js")).SkillRegistry);
  const workspace = await root.workspaceRegistry.create(workdir, "Fixture workspace");
  await root.plugin(setup);
  const route = fetchRoutes.get("/api/starry.role-operations");
  assert.ok(route);
  for (const path of ["/api/starry.role-source", "/api/starry.role-selection"]) assert.ok(!fetchRoutes.has(path));
  const command = async data => {
    const response = await route.fetch(new Request("http://localhost/api/starry.role-operations", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
    }));
    return { http: response.status, ...await response.json() };
  };
  for (const action of ["start", "versions", "disconnect"]) {
    assert.equal((await command({ action, requestId: "obsolete", workspaceId: workspace.id })).http, 410);
  }
  const original = await root.sessionController.create({ workspaceId: workspace.id });
  const resolved = await root.sessionController.resolveAgent(original.sessionId);
  if ("error" in resolved) throw resolved.error;
  const agent = resolved.agent, session = agent.session;
  const old = selectionRecord();
  appendPluginRecord(session, ROLE_RECORD, old);
  const historic = createUserMessage({ content: [{ type: "text", text: "immutable history" }], source: { kind: "user" } });
  session.append("user/message", historic, { surfaceOp: "append" });
  assert.ok(await root.sessions.flush(session));
  assert.equal(roleAppearanceProjection.apply(null, { type: ROLE_RECORD, data: old }).pendingRecovery, true);
  const assemble = () => root.waterfall("system-prompt/assemble", {}, { agent, signal: new AbortController().signal }, async () => ({
    sections: [{ name: "native", text: "Native" }], variables: { model: "isolated-model" },
  }));
  const preStep = () => root.waterfall("agent/pre-step", { agent, messages: [historic] }, async () => ({ kind: "enter", messages: [historic] }));
  assert.deepEqual((await assemble()).sections.map(section => section.name), ["native"]);
  assert.equal((await preStep()).kind, "reject");
  const { role: { pairingId } } = await runtime.prepare(edition, "verify-desktop-pair");
  const requestId = "native-cutover";
  const awaitState = async (id = requestId) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const result = await command({ action: "status", requestId: id });
      if (result.status !== "preparing") return result;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(warnings.join("; "));
  };
  const next = { kind: "update", sourceId: session.id, installed: { editionId: edition, pairingId }, requestId };
  assert.equal((await command({ action: "start", ...next })).http, 200);
  const review = await awaitState();
  assert.equal(review.status, "prepared", JSON.stringify(review));
  assert.equal(review.snapshotId, edition);
  assert.equal(session.snapshotEvents().filter(event => event.type === ROLE_RECORD).length, 1);
  assert.equal((await command({ action: "apply", requestId })).http, 200);
  const complete = await awaitState();
  assert.equal(complete.status, "committed", JSON.stringify(complete));
  assert.equal(complete.sessionId, session.id);
  assert.deepEqual(workspace.sessionIds, [session.id]);
  assert.equal(session.header.cwd, workdir);
  if (replacement) {
    const nextRequest = installedProgram ? "web-reselection" : "native-reselection";
    const start = { action: "start", kind: "update", sourceId: session.id,
      installed: { editionId: replacement, pairingId }, requestId: nextRequest };
    if (installedProgram) {
      start.webUpdate = { workspaceId: address.workspaceId, instanceId: address.instanceId, priorEditionId: edition };
      const match = { action: "installed-match", workspaceId: address.workspaceId, instanceId: address.instanceId };
      assert.deepEqual(await command(match), { http: 200, pairingId });
      assert.equal((await command({ ...match, instanceId: "other-device" })).http, 409);
      await command({ ...start, requestId: "other-installation-device",
        webUpdate: { ...start.webUpdate, instanceId: "other-device" } });
      assert.match((await awaitState("other-installation-device")).message, /网页安装的设备与原会话配对的设备不符/);
    }
    assert.equal((await command(start)).http, 200);
    const preview = await awaitState(nextRequest);
    assert.equal(preview.status, "prepared", JSON.stringify(preview));
    assert.equal(preview.snapshotId, replacement);
    assert.equal(session.snapshotEvents().filter(event => event.type === ROLE_RECORD).length, 2);
    if (editionTitles) {
      assert.notEqual(editionTitles.prior, editionTitles.next);
      const priorPrompt = JSON.stringify((await assemble()).sections);
      assert.ok(priorPrompt.includes(editionTitles.prior) && !priorPrompt.includes(editionTitles.next));
    }
    assert.equal((await command({ action: "apply", requestId: nextRequest })).http, 200);
    assert.deepEqual(await awaitState(nextRequest), { http: 200, status: "committed", sessionId: session.id });
    if (editionTitles) {
      // A prepared model step from the old binding must be rejected.
      assert.equal((await preStep()).kind, "reject");
    }
  }
  const stored = await root.sessionPersistence.open(session.id, "read");
  try {
    const { events } = await stored.read();
    const records = events.filter(event => event.type === ROLE_RECORD);
    assert.deepEqual(records.map(event => event.data.schema),
      [old.schema, "starry.installed-role", ...(replacement ? ["starry.installed-role"] : [])]);
    assert.equal(records.at(-1).data.editionId, replacement ?? edition);
    assert.match(JSON.stringify(events), /immutable history/);
    assert.ok(!JSON.stringify(events).includes(registration.credential));
  } finally { await stored.close(); }
  await root.parallel("agent/inbox/claimed", { agent, message: historic, turn: 1 });
  const nextPrompt = JSON.stringify((await assemble()).sections);
  assert.ok(nextPrompt.includes(installedProgram ? "Fixed capacity fixture" : "Fixed luminous captain"), warnings.join("; "));
  if (replacement && editionTitles) {
    assert.ok(nextPrompt.includes(editionTitles.next) && !nextPrompt.includes(editionTitles.prior));
  }
  assert.equal((await preStep()).kind, "enter", warnings.join("; "));
  assert.equal(cloudCalls, 0);
  console.log(JSON.stringify({ sessionId: session.id, edition: replacement ?? edition, cloudCalls,
    checks: "verified desktop history-only, explicit device cutover and native session persistence",
    ...(replacement && installedProgram ? { exact_web_install_device_checked: true,
      preview_without_native_write: true, committed_same_session_after_explicit_apply: true } : {}),
    ...(replacement && editionTitles ? { next_turn_uses_new_edition: true, old_prepared_step_rejected: true } : {}) }));
} finally {
  runtime.dispose();
  globalThis.fetch = originalFetch;
  await root.fiber.dispose();
  if (dirname(scratch) !== resolve(tmpdir()) || !/^starry-desktop-cutover-[A-Za-z0-9]{6}$/.test(basename(scratch))) throw new Error("unexpected scratch");
  await rm(scratch, { recursive: true, force: true });
}
