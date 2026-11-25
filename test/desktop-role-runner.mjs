import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Electron's own Node can load the actual packaged modules from app.asar.
// The command adapter must use the host loader, never native dynamic import.
const host = "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/";
const { Context } = await import(host + "cordis/lib/index.js");
const { CommandRuntime } = await import(host + "dsh-commands/lib/index.js");
const { Session, appendPluginRecord } = await import(host + "dsh-session/lib/index.js");
const { createUserMessage } = await import(host + "dsh-llm/lib/index.js");
const { renderPrompt } = await import(host + "dsh-system-prompt/lib/index.js");
const { SessionProjectionRegistry } = await import(host + "dsh-session-projection/lib/index.js");
const { apply } = await import("../lib/dsh/index.js");
const { PluginOAuth } = await import("../lib/dsh/oauth.js");
const { accountLibrary } = await import("../lib/dsh/catalog-reader.js");
const { ROLE_RECORD, ROLE_PROJECTION, conversationRole } = await import("../lib/dsh/role.js");

const backend = process.argv[2];
const withSkills = process.argv[3] === "skills";
const scratch = await mkdtemp(join(tmpdir(), "starry-desktop-role-"));
const root = new Context();
root.baseUrl = pathToFileURL(join(scratch, "selected-profile") + "/").href;
const profileId = join(scratch, "selected-profile") + "/";
const values = new Map();
const fetchRoutes = new Map();
let measured = 100;
let downloadedBackground;
const credentials = {
  resolve: async ref => values.has(ref) ? { value: values.get(ref), source: "fixture" } : undefined,
  describe: async () => ({ configured: false, writable: true }),
  set: async (ref, value) => { values.set(ref, value); await root.parallel("credentials/updated", ref); },
  unset: async ref => { values.delete(ref); await root.parallel("credentials/updated", ref); },
};
let session = Session.create("starry-native-session");
session.requestContext = () => ({ contextWindow: 10000 });
const agent = { id: session.id, ctx: root, session };
const selection = { version: 2, title: "Ada", backendId: backend, accountId: "1001",
  assetLocators: [accountLibrary("1001") + "#character/20000000-0000-4000-8000-000000000001"], expectedVersions: {} };
const config = { injectRatio: 0.7 };
try {
  await root.plugin(SessionProjectionRegistry);
  if (withSkills) {
    const { SkillRegistry } = await import(host + "dsh-skill/lib/index.js");
    await root.plugin(SkillRegistry);
  }
  const plugin = await root.plugin(ctx => {
    apply(ctx.extend({ baseUrl: pathToFileURL(join(scratch, "different-plugin-directory") + "/").href }), config);
  });
  assert.equal(root.get("commands"), undefined, "optional command service must not block seam registration");
  const services = await root.plugin(ctx => {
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
    ctx.provide("sessions", { get: id => id === session.id ? session : undefined });
    ctx.provide("connection", { fetch: { register(route) {
      fetchRoutes.set(route.path, route);
      return () => fetchRoutes.delete(route.path);
    } } });
  });
  const commandService = await root.plugin(CommandRuntime);
  assert.equal(root.commands.find(agent, "starry-role").recordInput, false);
  // The official rc.3 misses hidden metadata; the plugin still rejects manual
  // input below. Hosts which understand hidden must also omit it from discovery.
  const registeredRole = root.commands.find(agent, "starry-role");
  assert.equal(
    root.commands.list(agent).some(command => command.name === "starry-role"),
    registeredRole.hidden !== true,
  );
  const handler = async ({ rawInput, agent }) => {
    const execution = await root.commands.execute(agent, "/starry-role " + rawInput, [], new AbortController().signal);
    return execution.result;
  };
  const manual = await handler({ agent, rawInput: "帮我准备角色" });
  assert.equal(manual.kind, "error");
  assert.match(manual.text, /角色详情开始对话/);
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
  const command = async action => {
    const result = await handler({ agent, rawInput: JSON.stringify({
      version: 2, requestId: "native-request", action, role: selection,
    }) });
    assert.equal(result.kind, "success", result.text);
    return JSON.parse(result.text);
  };
  let finished;
  const ready = new Promise(resolve => { finished = resolve; });
  // Wait on progress from the API transport rather than polling an external service.
  const fetcher = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    const response = await fetcher(...args);
    if (String(args[0]).includes("/use-access") || response.status >= 400) setImmediate(finished);
    return response;
  };
  assert.equal((await command("submit")).status, "preparing");
  await ready;
  // Commit deliberately waits until the owned prepare has published its immutable snapshot.
  let status;
  for (let attempt = 0; attempt < 500; attempt++) {
    status = await command("status");
    if (status.status !== "preparing") break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(status.status, "ready", status.message);
  await Promise.all([command("commit"), command("commit")]);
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
    assert.deepEqual((await selected.json()).role, { ...selection, assetLocators: role.assetLocators });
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
  const assembly = signal => root.waterfall("system-prompt/assemble", {}, { agent, signal }, async () => ({
    sections: [{ name: "host:base", text: "Host prompt" }], variables: { model: "current-host-model" },
  }));
  const first = await assembly();
  assert.match(first.sections.find(section => section.name === "starry:character-card").text, /PERSONA_LOCAL_ONLY/);
  const configRoute = fetchRoutes.get("/api/starry.conversation-config");
  assert.ok(configRoute);
  const configUrl = `http://localhost/api/starry.conversation-config?session=${session.id}`;
  const localConfigView = await (await configRoute.fetch(new Request(configUrl))).json();
  const localConfig = { persona: { name: "第一人设", description: "{{user}} 的本地人设" },
    preset: { name: "本地预设", blocks: [{ name: "演绎", text: "{{char}} 与 {{user}}。{{unknown-dsh-macro}}", enabled: true }] },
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
  const turn = new AbortController().signal;
  const rendered = renderPrompt(await assembly(turn));
  assert.match(rendered, /第一人设 的本地人设/);
  assert.match(rendered, /\{\{unknown-dsh-macro\}\}/, "literal plugin sections bypass official strict interpolation");
  localConfig.persona.name = "下一轮人设";
  await applyConfig(configured.sessionRevision);
  assert.match(renderPrompt(await assembly(turn)), /第一人设/);
  assert.match(renderPrompt(await assembly(new AbortController().signal)), /下一轮人设/);
  const repairSession = Session.create("starry-repair-session");
  appendPluginRecord(repairSession, ROLE_RECORD, {
    version: 1, title: "Unprepared", assetLocators: ["local#character/old"],
  });
  assert.throws(() => conversationRole(repairSession), /重新准备/);
  const unavailable = root.sessionProjections.restore(
    {}, repairSession.snapshotEvents(), 0, repairSession.header, repairSession.inheritedEventCount,
  );
  assert.match(unavailable.snapshot.values[ROLE_PROJECTION], /重新准备/);
  assert.equal(unavailable.snapshot.values["starry.role-appearance"], null);
  appendPluginRecord(repairSession, ROLE_RECORD, role);
  const repairedProjection = root.sessionProjections.restore(
    {}, repairSession.snapshotEvents(), 0, repairSession.header, repairSession.inheritedEventCount,
  );
  assert.equal(repairedProjection.snapshot.values[ROLE_PROJECTION], role.title);
  assert.deepEqual(repairedProjection.snapshot.values["starry.role-appearance"], {
    id: "20000000-0000-4000-8000-000000000001", library: accountLibrary("1001"),
  });
  assert.deepEqual(conversationRole(repairSession), role);
  measured = 10000;
  config.injectRatio = 0;
  const claimed = [createUserMessage({
    content: [{ type: "text", text: "星河 PRIVATE_CHAT" }], source: { kind: "user" },
  })];
  const preStep = messages => root.waterfall("agent/pre-step", { agent, messages }, async () => ({
    kind: "enter", messages: [...messages],
  }));
  const decision = await preStep(claimed);
  assert.equal(decision.messages.length, withSkills ? 3 : 2, "both seams share the assembly budget despite later meter changes");
  if (withSkills) {
    assert.match(JSON.stringify(decision.messages), /SKILL_FIXED_LOCAL_ONLY/);
    assert.equal((await root.skills.list({ scope: agent })).length, 1);
    assert.equal((await root.skills.list({ scope: { id: "ordinary" } })).length, 0);
  }
  const lore = decision.messages.find(item => item.source?.kind === "starry");
  assert.match(lore.content[0].text, /WORLD_LOCAL_ONLY/);
  assert.equal(lore.source.kind, "starry");
  for (const message of decision.messages) session.append("user/message", message, { surfaceOp: "append" });
  assert.match(JSON.stringify(session.deriveMessages()), /WORLD_LOCAL_ONLY/, "injection survives the host's real log projection");
  const restored = Session.create(session.id, session.snapshotEvents());
  assert.deepEqual(conversationRole(restored), role);
  assert.deepEqual(restored.deriveMessages(), session.deriveMessages(), "all injected messages survive full session restore");
  if (withSkills) {
    const skillMessages = restored.deriveMessages().filter(message => message.source.kind === "skill-invocation");
    assert.equal(skillMessages.length, 1);
    assert.match(skillMessages[0].id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  }
  config.injectRatio = 0.7;
  measured = 100;
  await assembly();
  assert.equal((await preStep([])).messages.length, 0, "tool continuation adds no worldbook events");
  await assembly();
  assert.equal((await preStep(claimed)).messages.length, withSkills ? 2 : 1, "restored book/uid identity prevents duplicates");
  await plugin.dispose();
  assert.equal(root.commands.find(agent, "starry-role"), undefined);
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
    session = restored;
    session.requestContext = () => ({ contextWindow: 10000 });
    agent.session = session;
    const reloadedPlugin = await root.plugin(ctx => apply(ctx, config));
    const originalResolve = credentials.resolve, originalFetch = globalThis.fetch;
    try {
      credentials.resolve = async () => assert.fail("Reloaded background cache must work without OAuth");
      globalThis.fetch = async () => assert.fail("Reloaded background cache must work offline");
      const response = await fetchRoutes.get("/api/starry.role-background").fetch(new Request(
        `http://localhost/api/starry.role-background?session=${session.id}&cache=1`));
      assert.equal(response.status, 200);
      assert.ok(downloadedBackground.equals(Buffer.from(await response.arrayBuffer())),
        "a new plugin/controller restores disk bytes through the actual host route");
      credentials.resolve = originalResolve;
      globalThis.fetch = originalFetch;
      const offlineTurns = ["星河", "星河 黄昏"];
      for (const [index, text] of offlineTurns.entries()) {
        const header = await assembly(new AbortController().signal);
        assert.equal(header.sections[0].name, "host:base");
        assert.match(renderPrompt(header), /PERSONA_LOCAL_ONLY/);
        assert.match(renderPrompt(header), /下一轮人设/);
        const messages = [createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } })];
        const decision = await preStep(messages);
        const lore = decision.messages.filter(item => item.source.kind === "starry");
        assert.equal(lore.length, index, "existing lore stays deduplicated; second turn adds one new entry");
        if (index) assert.match(lore[0].content[0].text, /WORLD_NEW_ON_SECOND_TURN/);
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
  await commandService.dispose();
  await services.dispose();
  const untouched = await assembly();
  assert.equal(untouched.sections.length, 1, "unloading removes production listeners");
  const report = { verified: ["real Cordis services", "profile identity", "credential events",
    "actual plugin record", "session replay", "two local seams", "frozen budget", "tool continuation", "deduplication", "unload", ...verifiedOffline] };
  if (process.send) process.send(report);
  else console.log(JSON.stringify(report));
  await auth.disconnect("1001");
} finally {
  await root.fiber.dispose();
  await rm(scratch, { recursive: true, force: true });
}
