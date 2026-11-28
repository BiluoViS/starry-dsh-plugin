import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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
const { renderPrompt } = await import(host + "dsh-system-prompt/lib/index.js");
const { SessionProjectionRegistry } = await import(host + "dsh-session-projection/lib/index.js");
const { SettingsForms } = await import(host + "dsh-settings/lib/index.js");
const { apply, Config } = await import("../lib/dsh/index.js");
const { promptEnvironment } = await import("../lib/dsh/conversation-config.js");
const { inspectLastRequest } = await import("../lib/dsh/prompt-inspection.js");
const { PluginOAuth } = await import("../lib/dsh/oauth.js");
const { accountLibrary } = await import("../lib/dsh/catalog-reader.js");
const { ROLE_RECORD, ROLE_PROJECTION, conversationRole, roleProjection, roleAppearanceProjection } =
  await import("../lib/dsh/role.js");

const backend = process.argv[2];
const withSkills = process.argv[3] === "skills";
const faultMode = process.argv[4];
const scratch = process.argv[5] ?? await mkdtemp(join(tmpdir(), "starry-desktop-role-"));
const root = new Context();
root.baseUrl = pathToFileURL(join(scratch, "selected-profile") + "/").href;
const profileId = join(scratch, "selected-profile") + "/";
const values = new Map();
const fetchRoutes = new Map();
let measured = 100;
let downloadedBackground;
const additionalEvidence = [];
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
    additionalEvidence.push("native settings redact, retain and reset the saved Key");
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
const credentials = {
  resolve: async ref => values.has(ref) ? { value: values.get(ref), source: "fixture" } : undefined,
  describe: async () => ({ configured: false, writable: true }),
  set: async (ref, value) => { values.set(ref, value); await root.parallel("credentials/updated", ref); },
  unset: async ref => { values.delete(ref); await root.parallel("credentials/updated", ref); },
};
let session, agent;
const live = new Map();
const inert = () => () => {};
const selection = { version: 2, title: "Ada", backendId: backend, accountId: "1001",
  assetLocators: [accountLibrary("1001") + "#character/20000000-0000-4000-8000-000000000001"], expectedVersions: {} };
const config = { injectRatio: 0.7, recallMaxCandidates: 0 };
const diagnostics = [];
const setup = ctx => apply(ctx.extend({
  baseUrl: pathToFileURL(join(scratch, "different-plugin-directory") + "/").href,
  logger: { info() {}, warn(message) { diagnostics.push(message); } },
}), config);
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
    ctx.provide("tokenMeter", { measure: () => ({ totalTokens: measured }) });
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
  const workspace = faultMode === "resume" ? root.workspaceRegistry.list()[0]
    : await root.workspaceRegistry.create(workdir, "Fixture workspace");
  if (withSkills) {
    const { SkillRegistry } = await import(host + "dsh-skill/lib/index.js");
    await root.plugin(SkillRegistry);
  }
  const crash = faultMode === "resume" ? JSON.parse(await readFile(join(scratch, "crash-fixture.json"), "utf8")) : null;
  if (crash) {
    const profileHash = createHash("sha256").update(JSON.stringify(profileId)).digest("hex");
    const persisted = JSON.parse(await readFile(join(scratch, "starry", profileHash, "role-operations", "native-cutover.json"), "utf8"));
    assert.equal(persisted.phase, "committing", "the first process died before acknowledging the journal");
  }
  const plugin = await root.plugin(setup);
  assert.equal(root.get("commands"), undefined, "role creation has no slash-command dependency");
  const route = fetchRoutes.get("/api/starry.role-operations");
  assert.ok(route);
  const auth = new PluginOAuth(profileId, backend, credentials);
  await auth.authorize(async url => {
    const ownerToken = process.env.STARRY_E2E_OWNER_TOKEN;
    if (!ownerToken) { process.send({ authorize: url }); return; }
    const response = await fetch(url, { redirect: "manual" });
    assert.equal(response.status, 302);
    const consent = new URL(response.headers.get("location"));
    const approved = await fetch(backend + "/api/v1/integration-authorization-requests/" +
      consent.searchParams.get("request") + "/approve", {
      method: "POST", headers: { Authorization: "Bearer " + ownerToken, "Content-Type": "application/json" },
      body: JSON.stringify({ consent: true, scopes: ["identity.read", "catalog.character.read", "catalog.worldbook.read",
        "catalog.skill.read",
        "assets.character.read", "assets.character.package.read", "assets.worldbook.read", "assets.worldbook.package.read",
        "assets.skill.read", "assets.skill.package.read"],
        allowedAiIdentityIds: [], expiresInDays: 1 }),
    });
    assert.equal(approved.status, 200, "test owner approves through the production OAuth route");
    const envelope = await approved.json();
    assert.equal((await fetch(envelope.data.redirectUri)).status, 200);
  }, "1001");
  if (crash) {
    let status;
    for (let attempt = 0; attempt < 500; attempt++) {
      const response = await route.fetch(new Request("http://localhost/api/starry.role-operations", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "status", requestId: "native-cutover" }),
      }));
      assert.equal(response.status, 200);
      status = await response.json();
      if (status.status !== "preparing") break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(status.status, "committed", status.message);
    assert.equal(status.sessionId, crash.sessionId);
    const resumed = await root.sessionController.resolveAgent(status.sessionId);
    if ("error" in resumed) throw resumed.error;
    assert.equal(resumed.agent.session.header.cwd, workdir);
    assert.ok(workspace.sessionIds.includes(status.sessionId));
    assert.deepEqual(resumed.agent.session.snapshotEvents().filter(event => event.type === ROLE_RECORD)
      .map(event => event.data.snapshot.id), crash.snapshots);
    const assembled = await root.waterfall("system-prompt/assemble", {}, {
      agent: resumed.agent, signal: new AbortController().signal,
    }, async () => ({ sections: [{ name: "host:base", text: "Host prompt" }],
      variables: { model: "current-host-model" } }));
    const skill = await root.skills.get("native-test", { scope: resumed.agent });
    assert.match(renderPrompt(assembled), /PERSONA_LOCAL_ONLY/, diagnostics.join("; "));
    assert.match(skill.content, /SKILL_FIXED_CUTOVER/);
    process.send({ verified: ["cold boot completes persisted selection once and restores the matching Skill"] });
    await plugin.dispose();
    await services.dispose();
  } else {
  const command = async (action, requestId = "native-request") => {
    const response = await route.fetch(new Request("http://localhost/api/starry.role-operations", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId, action, kind: "new", role: selection, workspaceId: workspace.id }),
    }));
    const result = await response.json();
    assert.equal(response.status, 200, result.message);
    return result;
  };
  let finished;
  const ready = new Promise(resolve => { finished = resolve; });
  // Wait on progress from the API transport rather than polling an external service.
  const fetcher = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    const response = await fetcher(...args);
    if (String(args[0]).endsWith("/role-snapshots") || response.status >= 400) setImmediate(finished);
    return response;
  };
  assert.equal((await command("start")).status, "preparing");
  await ready;
  // Commit deliberately waits until the owned prepare has published its immutable snapshot.
  let status;
  for (let attempt = 0; attempt < 500; attempt++) {
    status = await command("status");
    if (status.status !== "preparing") break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(status.status, "committed", status.message);
  assert.equal((await command("start")).sessionId, status.sessionId);
  const resolved = await root.sessionController.resolveAgent(status.sessionId);
  if ("error" in resolved) throw resolved.error;
  agent = resolved.agent;
  session = agent.session;
  assert.equal(session.header.cwd, workdir);
  assert.deepEqual(workspace.sessionIds, [session.id]);
  assert.ok(!root.workspaceRegistry.archivedSessionIds.includes(session.id));
  assert.equal(root.sessionTitle.get(session)?.title, "Ada");
  const saved = await root.sessionPersistence.open(session.id, "read");
  try {
    assert.ok((await saved.read()).events.some(event => event.type === ROLE_RECORD));
  } finally { await saved.close(); }
  const records = session.snapshotEvents().filter(event => event.type === ROLE_RECORD);
  assert.equal(records.length, 1);
  assert.equal(records[0].ignorable, true, "record uses the actual host's plugin grammar");
  const role = conversationRole(session);
  assert.equal(role.snapshot.profileId, profileId, "cache is scoped by boot profile, not package baseUrl");
  const selectionRoute = fetchRoutes.get("/api/starry.role-selection");
  assert.ok(selectionRoute, "the host installs the role reader with real connection/session services");
  const eventCount = session.snapshotEvents().length;
  const credentialsResolve = credentials.resolve;
  try {
    credentials.resolve = async () => assert.fail("Reading selection must not resolve OAuth credentials");
    const selected = await selectionRoute.fetch(new Request(
      `http://localhost/api/starry.role-selection?session=${session.id}`));
    assert.equal(selected.status, 200);
    const view = await selected.json();
    assert.equal(view.snapshot.id, role.snapshot.id);
    assert.equal(view.role.backendId, selection.backendId);
    assert.deepEqual(view.role.assetLocators, [selection.assetLocators[0]]);
    assert.equal(session.snapshotEvents().length, eventCount, "reading cannot append a chat execution event");
  } finally {
    credentials.resolve = credentialsResolve;
  }
  if (!process.env.STARRY_E2E_OWNER_TOKEN) {
    const view = fetchRoutes.get("/api/starry.role-background");
    assert.ok(view, "the desktop session and connection services install the background route");
    const response = await view.fetch(new Request(`http://localhost/api/starry.role-background?session=${session.id}`));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    downloadedBackground = Buffer.from(await response.arrayBuffer());
    assert.ok(downloadedBackground.byteLength > 0);
    const cover = fetchRoutes.get("/api/starry.role-source");
    const source = await cover.fetch(new Request(`http://localhost/api/starry.role-source?session=${session.id}`));
    assert.equal(source.status, 200);
    assert.equal(decodeURIComponent(source.headers.get("x-starry-role-title")), "Ada");
    assert.equal(source.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await source.arrayBuffer()), downloadedBackground);
    assert.equal((await cover.fetch(new Request("http://localhost/api/starry.role-source?session=missing"))).status, 404);
    assert.deepEqual(conversationRole(session), role);
    additionalEvidence.push("source cover is authorized and separate from session selection");
    const originalResolve = credentials.resolve, originalFetch = globalThis.fetch;
    try {
      credentials.resolve = async () => assert.fail("Local background display must not resolve OAuth credentials");
      globalThis.fetch = async () => assert.fail("Local background display must not contact a remote service");
      const cached = await view.fetch(new Request(
        `http://localhost/api/starry.role-background?session=${session.id}&cache=1`));
      assert.equal(cached.status, 200);
      assert.ok(downloadedBackground.equals(Buffer.from(await cached.arrayBuffer())));
    } finally {
      credentials.resolve = originalResolve;
      globalThis.fetch = originalFetch;
    }
  }
  const nativeSections = [{ name: "host:base", text: "Host prompt" }, { name: "host:workspace", text: "Workspace prompt" }];
  const assembly = (signal, owner = agent) => root.waterfall("system-prompt/assemble", {}, { agent: owner, signal }, async () => ({
    sections: [...nativeSections], variables: { model: "current-host-model" },
  }));
  const first = await assembly();
  assert.deepEqual(first.sections.map(section => section.name), ["host:base", "host:workspace", "starry:conversation-preset"]);
  const firstPresetText = first.sections.find(section => section.name === "starry:conversation-preset").text;
  assert.match(firstPresetText, /PERSONA_LOCAL_ONLY/);
  assert.match(firstPresetText, /全局契约、优先级路由与沟通媒介边界/);
  assert.match(firstPresetText, /角色扮演 Skill：读完才能演/);
  assert.equal(first.sections.some(section => section.name === "starry:character-card" || section.name === "starry:user-persona"), false);
  const configRoute = fetchRoutes.get("/api/starry.conversation-config");
  assert.ok(configRoute);
  const configUrl = `http://localhost/api/starry.conversation-config?session=${session.id}`;
  const localConfigView = await (await configRoute.fetch(new Request(configUrl))).json();
  assert.ok(localConfigView.sessionRevision, "the new role session has a persisted preset snapshot");
  assert.deepEqual(localConfigView.applied.preset, localConfigView.builtInPresets[0].value);
  assert.equal(localConfigView.applied.preset.name, "自然聊天");
  assert.deepEqual(localConfigView.native.sections, nativeSections);
  assert.equal(localConfigView.variables.find(entry => entry.name === "char.description").value, "PERSONA_LOCAL_ONLY");
  assert.equal(localConfigView.variables.find(entry => entry.name === "snapshot_version").value, "5");
  const localConfig = { persona: { name: "第一人设", description: "{{user}} 的本地人设" },
    preset: { name: "本地预设", blocks: [{ name: "演绎",
      text: "{{char}} 与 {{user}}。{{char.description}}/{{input}}/{{chat_id}}/{{snapshot_version}}/{{time}}。{{unknown-dsh-macro}}"
        + "\n历史：{{last_message}}/{{last_user_message}}/{{last_char_message}}/{{message_count}}", enabled: true }] },
    rules: [], variables: [], replies: [] };
  const applyConfig = async revision => {
    const response = await configRoute.fetch(new Request(configUrl, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "apply", selection: localConfigView.selection, revision, value: localConfig }),
    }));
    assert.equal(response.status, 200);
    return await response.json();
  };
  const configured = await applyConfig(localConfigView.sessionRevision);
  const authorizedFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => assert.fail("configuration preview must use the local role snapshot");
    const response = await configRoute.fetch(new Request(configUrl, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "preview", selection: localConfigView.selection }),
    }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).user, "第一人设");
  } finally { globalThis.fetch = authorizedFetch; }
  const historySession = Session.create(session.id, session.snapshotEvents());
  const historyAgent = { ...agent, session: historySession };
  const historyUser = text => createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
  historySession.append("user/message", historyUser("SURVIVING_USER"), { surfaceOp: "append" });
  const survivingReply = historySession.append("assistant/message", { turn: 1, step: 1, stream: [], message: createAssistantMessage({
    content: [{ type: "text", text: "SURVIVING_ASSISTANT" }], source: { provider: "fixture", model: "fixture" },
  }) }, { surfaceOp: "append" });
  const shadowedUser = historySession.append("user/message", historyUser("SHADOWED_USER"), { surfaceOp: "append" });
  const shadowedReply = historySession.append("assistant/message", { turn: 1, step: 1, stream: [], message: createAssistantMessage({
    content: [{ type: "text", text: "SHADOWED_ASSISTANT" }], source: { provider: "fixture", model: "fixture" },
  }) }, { surfaceOp: "append" });
  historySession.append("system/message", { turn: 1, step: 1, message: createSystemMessage("HOST_CHECKPOINT") },
    { surfaceOp: { op: "replace", startSeq: shadowedUser.seq, endSeq: shadowedReply.seq },
      sourceEventSeqs: [shadowedUser.seq, shadowedReply.seq] });
  assert.match(JSON.stringify(historySession.snapshotEvents()), /SHADOWED_USER/);
  assert.deepEqual(promptEnvironment(historySession, session.id, new Date(survivingReply.time + 120000)).chat, {
    chat_id: session.id, message_count: 2, idle_duration: 2, last_message: "SURVIVING_ASSISTANT",
    last_user_message: "SURVIVING_USER", last_char_message: "SURVIVING_ASSISTANT",
  });
  root.emit("agent/inbox/claimed", { agent: historyAgent, turn: 1,
    message: createUserMessage({ content: [{ type: "text", text: "输入变量验收" }], source: { kind: "user" } }) });
  const turn = new AbortController().signal;
  const rendered = renderPrompt(await assembly(turn, historyAgent));
  assert.match(rendered, /第一人设 的本地人设/);
  assert.equal(rendered.split("第一人设 的本地人设").length - 1, 1, "persona has exactly one preset-owned slot");
  assert.match(rendered, /\{\{unknown-dsh-macro\}\}/, "literal plugin sections bypass official strict interpolation");
  assert.ok(rendered.includes(`PERSONA_LOCAL_ONLY/输入变量验收/${session.id}/5/`));
  assert.match(rendered, /历史：SURVIVING_ASSISTANT\/SURVIVING_USER\/SURVIVING_ASSISTANT\/2/);
  assert.doesNotMatch(rendered, /SHADOWED_USER|SHADOWED_ASSISTANT|HOST_CHECKPOINT/);
  additionalEvidence.push("native surface replacement does not leak into Dart preset variables");
  localConfig.persona.name = "下一轮人设";
  await applyConfig(configured.sessionRevision);
  assert.match(renderPrompt(await assembly(turn, historyAgent)), /第一人设/);
  assert.match(renderPrompt(await assembly(new AbortController().signal, historyAgent)), /下一轮人设/);
  const repairSession = Session.create("starry-repair-session");
  appendPluginRecord(repairSession, ROLE_RECORD, {
    version: 1, title: "Unprepared", assetLocators: ["local#character/old"],
  });
  assert.throws(() => conversationRole(repairSession), /快照未认证/);
  const projectionRoot = new Context();
  await projectionRoot.plugin(SessionProjectionRegistry);
  await projectionRoot.sessionProjections.register(roleProjection);
  await projectionRoot.sessionProjections.register(roleAppearanceProjection);
  const unavailable = projectionRoot.sessionProjections.restore(
    {}, repairSession.snapshotEvents(), 0, repairSession.header, repairSession.inheritedEventCount,
  );
  assert.match(unavailable.snapshot.values[ROLE_PROJECTION], /重新准备/);
  assert.equal(unavailable.snapshot.values["starry.role-appearance"], null);
  appendPluginRecord(repairSession, ROLE_RECORD, role);
  const repairedProjection = projectionRoot.sessionProjections.restore(
    {}, repairSession.snapshotEvents(), 0, repairSession.header, repairSession.inheritedEventCount,
  );
  assert.equal(repairedProjection.snapshot.values[ROLE_PROJECTION], role.titleAtSelection);
  assert.deepEqual(repairedProjection.snapshot.values["starry.role-appearance"], {
    id: "20000000-0000-4000-8000-000000000001", library: accountLibrary("1001"), backendId: backend, accountId: "1001",
  });
  assert.deepEqual(conversationRole(repairSession), role);
  await projectionRoot.fiber.dispose();
  const userMessage = text => createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });
  session.append("user/message", userMessage("prior-history-key"), { surfaceOp: "append" });
  session.append("user/message", createUserMessage({ content: [{ type: "text", text: "injected-only-key" }],
    source: { kind: "runtime-context" } }), { surfaceOp: "append" });
  const claim = (messages, turn) => {
    for (const message of messages) root.emit("agent/inbox/claimed", { agent, turn, message });
  };
  const claimed = [createUserMessage({
    content: [{ type: "text", text: "星河 PRIVATE_CHAT" }], source: { kind: "user" },
  })];
  const loreTurn = new AbortController().signal;
  claim(claimed, 2);
  const lorePrompt = renderPrompt(await assembly(loreTurn));
  assert.match(lorePrompt, /Host prompt[\s\S]*WORLD_SYSTEM_BEFORE[\s\S]*PERSONA_LOCAL_ONLY[\s\S]*WORLD_SYSTEM_AFTER/,
    diagnostics.join("; "));
  assert.doesNotMatch(lorePrompt, /WORLD_(UNSUPPORTED_ASSISTANT|WRONG_SYNTHETIC|INVALID_DEPTH)/);
  measured = 10000;
  config.injectRatio = 0;
  const preStep = messages => root.waterfall("agent/pre-step", { agent, messages }, async () => ({
    kind: "enter", messages: [...messages],
  }));
  const decision = await preStep(claimed);
  assert.equal(decision.messages.length, withSkills ? 3 : 2,
    `both seams share the assembly budget despite later meter changes: ${diagnostics.join("; ")}`);
  if (withSkills) {
    assert.match(JSON.stringify(decision.messages), /SKILL_FIXED_LOCAL_ONLY/);
    assert.equal((await root.skills.list({ scope: agent })).length, 1);
    assert.equal((await root.skills.list({ scope: { id: "ordinary" } })).length, 0);
  }
  const lore = decision.messages.find(item => item.source?.kind === "starry");
  assert.match(lore.content[0].text, /WORLD_LOCAL_ONLY/);
  assert.equal(lore.source.kind, "starry");
  assert.equal(decision.messages.at(-2), lore, "depth one is immediately before the real user message");
  const observed = await (await configRoute.fetch(new Request(configUrl))).json();
  assert.deepEqual(observed.unplacedLore.map(item => [item.uid, item.placement.role, item.placement.depth]),
    [["assistant", "assistant", 0], ["negative", "user", -1]]);
  for (const message of decision.messages) session.append("user/message", message, { surfaceOp: "append" });
  assert.match(JSON.stringify(session.deriveMessages()), /WORLD_LOCAL_ONLY/, "injection survives the host's real log projection");
  const restored = Session.create(session.id, session.snapshotEvents());
  assert.deepEqual(conversationRole(restored), role);
  assert.deepEqual(restored.deriveMessages(), session.deriveMessages(), "all injected messages survive full session restore");
  restored.append("system/message", { turn: 2, step: 1, message: createSystemMessage(lorePrompt) }, { surfaceOp: "append" });
  assert.match(Session.create(restored.id, restored.snapshotEvents()).deriveMessages().find(item => item.role === "system").content[0].text,
    /WORLD_SYSTEM_BEFORE[\s\S]*WORLD_SYSTEM_AFTER/);
  if (withSkills) {
    const skillMessages = restored.deriveMessages().filter(message => message.source.kind === "skill-invocation");
    assert.equal(skillMessages.length, 1);
    assert.match(skillMessages[0].id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  }
  config.injectRatio = 0.7;
  measured = 100;
  assert.match(renderPrompt(await assembly(loreTurn)), /WORLD_SYSTEM_BEFORE/, "same-turn tool continuation retains system lore");
  assert.equal((await preStep([])).messages.length, 0, "tool continuation adds no worldbook events");
  const repeated = [userMessage("星河 PRIVATE_CHAT")];
  claim(repeated, 3);
  await assembly(new AbortController().signal);
  assert.equal((await preStep(repeated)).messages.length, withSkills ? 2 : 1, "restored book/uid identity prevents duplicates");
  if (downloadedBackground && withSkills) {
    await root.sessions.flush(session);
    const oldBoundary = session.snapshotEvents().at(-1).seq;
    const historyAtCut = session.deriveMessages();
    const changed = new Promise(resolve => process.once("message", resolve));
    process.send({ version: "7" });
    assert.deepEqual(await changed, { version: "7" });
    const operation = async body => {
      const response = await route.fetch(new Request("http://localhost/api/starry.role-operations", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }));
      const result = await response.json();
      assert.equal(response.status, 200, result.message);
      return result;
    };
    const requestId = "native-cutover";
    const settle = async () => {
      for (let attempt = 0; attempt < 500; attempt++) {
        const result = await operation({ action: "status", requestId });
        if (result.status !== "preparing") return result;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail("native cutover did not settle");
    };
    await operation({ action: "start", requestId, kind: "update", sourceId: session.id });
    const preview = await settle();
    assert.equal(preview.status, "prepared", preview.message);
    assert.equal(preview.books[0].after.version, "7");
    assert.equal(preview.books[0].name, "World");
    assert.equal(preview.skills[0].name, "Native test");
    assert.ok(preview.localConfig.includes("用户人设「下一轮人设」"));
    assert.equal(conversationRole(session).snapshot.id, role.snapshot.id);
    assert.match((await root.skills.get("native-test", { scope: agent })).content, /SKILL_FIXED_LOCAL_ONLY/);
    agent.status = "running";
    await operation({ action: "apply", requestId });
    const waiting = await operation({ action: "status", requestId });
    assert.equal(waiting.status, "preparing");
    assert.equal(conversationRole(session).snapshot.id, role.snapshot.id);
    assert.match((await root.skills.get("native-test", { scope: agent })).content, /SKILL_FIXED_LOCAL_ONLY/);
    if (faultMode === "crash") {
      await writeFile(join(scratch, "crash-fixture.json"), JSON.stringify({
        sessionId: session.id, snapshots: [role.snapshot.id, preview.snapshotId],
      }), { mode: 0o600 });
      const flush = root.sessions.flush.bind(root.sessions);
      root.sessions.flush = async target => {
        const result = await flush(target);
        if (target.id === session.id && conversationRole(target).operationId === requestId) {
          assert.ok(result);
          process.kill(process.pid, "SIGKILL");
        }
        return result;
      };
    }
    agent.status = "idle";
    assert.equal((await settle()).status, "committed");
    assert.equal(conversationRole(session).snapshot.id, preview.snapshotId);
    const reader = await root.sessionPersistence.open(session.id, "read");
    try {
      const persisted = await reader.read();
      assert.deepEqual(persisted.events.filter(event => event.type === ROLE_RECORD).map(event => event.data.snapshot.id),
        [role.snapshot.id, preview.snapshotId]);
    } finally { await reader.close(); }
    assert.match(renderPrompt(await assembly(new AbortController().signal)), /下一轮人设/);
    assert.match((await root.skills.get("native-test", { scope: agent })).content, /SKILL_FIXED_CUTOVER/);
    root.sessionProjections.snapshot(session);
    const fork = await root.sessionController.fork({ sessionId: session.id, atSeq: oldBoundary });
    const child = root.sessions.get(fork.sessionId);
    assert.equal(child.header.cwd, workdir);
    assert.ok(workspace.sessionIds.includes(child.id));
    assert.deepEqual(child.deriveMessages(), historyAtCut);
    assert.deepEqual(conversationRole(child), role);
    assert.equal(child.inheritedEventCount, oldBoundary + 1);
    additionalEvidence.push("native fork preserves the history, workspace and snapshot at its cut");
    const background = await fetchRoutes.get("/api/starry.role-background").fetch(new Request(
      `http://localhost/api/starry.role-background?session=${session.id}`));
    assert.equal(background.status, 200);
    assert.ok(downloadedBackground.equals(Buffer.from(await background.arrayBuffer())));
    additionalEvidence.push("native preview, durable cutover, preserved config and updated Skill");
  }
  await plugin.dispose();
  assert.equal(fetchRoutes.has("/api/starry.role-operations"), false);
  const verifiedOffline = [];
  if (downloadedBackground) {
    const actualNow = Date.now;
    let days = 7;
    const setOutage = async offline => {
      const acknowledged = new Promise(resolve => process.once("message", resolve));
      process.send({ offline });
      assert.deepEqual(await acknowledged, { offline });
    };
    Date.now = () => actualNow() + days * 86400_000;
    await setOutage(true);
    // Recreate the plugin and verify that the live session and disk caches
    // remain valid. `restored` above also proves detached event replay.
    const reloadedPlugin = await root.plugin(setup);
    const originalResolve = credentials.resolve, originalFetch = globalThis.fetch;
    let readingCache = true;
    try {
      credentials.resolve = async () => assert.fail("Reloaded background cache must work without OAuth");
      globalThis.fetch = async (...args) => {
        assert.equal(readingCache, false, "Reloaded background cache must work without any remote call");
        return originalFetch(...args);
      };
      const response = await fetchRoutes.get("/api/starry.role-background").fetch(new Request(
        `http://localhost/api/starry.role-background?session=${session.id}&cache=1`));
      assert.equal(response.status, 200);
      assert.ok(downloadedBackground.equals(Buffer.from(await response.arrayBuffer())),
        "a new plugin/controller restores disk bytes through the actual host route");
      readingCache = false;
      credentials.resolve = originalResolve;
      globalThis.fetch = originalFetch;
      const offlineTurns = ["星河", "星河 黄昏"];
      for (const [index, text] of offlineTurns.entries()) {
        const messages = [userMessage(text)];
        claim(messages, index + 4);
        const header = await assembly(new AbortController().signal);
        assert.equal(header.sections[0].name, "host:base");
        assert.match(renderPrompt(header), /PERSONA_LOCAL_ONLY/, diagnostics.join("; "));
        assert.match(renderPrompt(header), /下一轮人设/);
        const decision = await preStep(messages);
        const lore = decision.messages.filter(item => item.source.kind === "starry");
        assert.equal(lore.length, index, "existing lore stays deduplicated; second turn adds one new entry");
        if (index) {
          assert.match(lore[0].content[0].text, /WORLD_NEW_ON_SECOND_TURN/);
          assert.equal(decision.messages.at(-1), lore[0], "depth zero is after the last real user message");
        }
        for (const message of decision.messages) session.append("user/message", message, { surfaceOp: "append" });
      }
      const status = async () => (await (await fetchRoutes.get("/api/starry.role-selection").fetch(new Request(
        `http://localhost/api/starry.role-selection?session=${session.id}`))).json()).status;
      assert.equal((await status()).state, "offline");
      days = 9;
      assert.doesNotMatch(renderPrompt(await assembly(new AbortController().signal)), /PERSONA_LOCAL_ONLY/);
      assert.match((await status()).message, /离线授权已到期/);
      verifiedOffline.push("day-seven, two real host seams after reload, no duplicate injection, expired lease");
    } finally {
      credentials.resolve = originalResolve;
      globalThis.fetch = originalFetch;
      await reloadedPlugin.dispose();
      Date.now = actualNow;
      await setOutage(false);
    }
  }
  const untouched = await assembly();
  assert.deepEqual(untouched.sections, nativeSections, "unloading leaves only the host sections");
  const report = { verified: ["native owner operation and session services", "profile identity", "credential events",
    "actual plugin record", "session replay", "two local seams", "frozen budget", "tool continuation",
    "deduplication", "unload", ...additionalEvidence, ...verifiedOffline] };
  if (process.send) process.send(report);
  else console.log(JSON.stringify(report));
  await auth.disconnect("1001");
  await services.dispose();
  }
} finally {
  await root.fiber.dispose();
  if (!faultMode) await rm(scratch, { recursive: true, force: true });
}
