import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFixedTestSource } from "../scripts/verify-release-inputs.mjs";
import { createInterface } from "node:readline";
import { withEmptyOwnerDomain } from "./gateway-owner-fixture.mjs";

import { apply } from "../lib/dsh/index.js";

const hostBinary = process.env.STARRY_WORKSPACE_HOST_TEST_EXECUTABLE;
const mainRepo = hostBinary ? checkFixedTestSource("Workspace Host fixture", process.env.STARRY_WORKSPACE_HOST_TEST_SOURCE,
  process.env.STARRY_WORKSPACE_HOST_TEST_REVISION, ["lib/core/model_catalog/models_dev_upstream_full.json", "assets/identity"]) : undefined;
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

test("current Workspace Host feeds production seams and applies binding changes next step", {
  skip: hostBinary ? false : "Requires explicit AOT Workspace Host executable, Rust runtime and fixed App source/revision",
  timeout: 30_000,
}, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "starry-host-plugin-"));
  const workspace = join(scratch, "workspace");
  const discovery = join(scratch, "endpoint.json");
  const processHost = spawn(hostBinary, [
    "--workspace", workspace,
    "--runtime", process.env.STARRY_HOST_DESKTOP_PATH ?? join(mainRepo, "rust/target/debug/starry-host-desktop"),
    "--model-catalog", join(mainRepo, "lib/core/model_catalog/models_dev_upstream_full.json"),
    "--identity-assets", join(mainRepo, "assets/identity"),
    "--injection-port", "0",
    "--injection-discovery", discovery,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  const exit = once(processHost, "exit");
  let exited = false;
  processHost.on("exit", () => { exited = true; });
  const errors = [];
  processHost.stderr.on("data", (chunk) => errors.push(chunk.toString()));
  t.after(async () => {
    if (!exited) {
      processHost.kill("SIGTERM");
      const timer = setTimeout(() => processHost.kill("SIGKILL"), 5000);
      try { await exit; } finally { clearTimeout(timer); }
    }
    rmSync(scratch, { recursive: true, force: true });
  });
  const lines = createInterface({ input: processHost.stdout });
  const firstLine = await Promise.race([
    once(lines, "line").then(([line]) => line),
    exit.then(() => { throw new Error(`Host exited before readiness: ${errors.join("")}`); }),
  ]);
  lines.close();
  const identity = JSON.parse(firstLine);
  const components = JSON.parse(readFileSync(join(mainRepo, "docs/contracts/workspace-components-v1.json"), "utf8"));
  const digest = createHash("sha256").update(JSON.stringify(canonical(components))).digest("hex");
  let grant;
  async function request(method, route, body) {
    const response = await fetch(new URL(`/api/workspace/v1/${route}`, identity.origin), {
      method,
      headers: {
        "X-Starry-Workspace-Components": digest,
        "Content-Type": "application/json",
        ...(grant ? { Authorization: `Bearer ${grant}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const result = await response.json();
    assert.equal(response.status, 200, `${route}: ${JSON.stringify(result)}`);
    return result;
  }
  grant = (await request("POST", "pair", {
    ticket: readFileSync(join(workspace, "runtime/admin-pairing-ticket"), "utf8"),
    workspace_id: identity.workspace_id,
  })).grant;
  const cardA = randomUUID();
  const cardB = randomUUID();
  const book = randomUUID();
  const entry = randomUUID();
  const stamp = new Date().toISOString();
  function row(id, resource_type, data) {
    return {
      id, resource_type, schema_version: 1, expected_revision: 0,
      data: { id, owner_user_id: "[device-library]", created_at: stamp, updated_at: stamp, ...data },
    };
  }
  await request("PUT", "library/graph", {
    operation_id: randomUUID(),
    writes: [
      row(cardA, "character", { name: "Host Ada", payload: { description: "PERSONA_ALPHA" } }),
      row(cardB, "character", { name: "Host Bea", payload: { description: "PERSONA_BETA" } }),
      row(book, "worldbook", { name: "Host lore", payload: { scan_depth: 1 } }),
      row(entry, "worldbook_entry", { worldbook_id: book, entry_uid: "island-lore", keys: ["island"], content: "HOST_ISLAND_LORE", constant: true }),
    ],
  });
  let revision = 0;
  async function bind(card, enabled = true) {
    const result = await request("PUT", "gateway", {
      operation_id: randomUUID(), expected_revision: revision,
      profiles: enabled ? [{
        id: "host-profile", name: "Host profile", isDefault: false,
        assets: [
          { locator: `local#character/${card}`, role: "card" },
          { locator: `local#worldbook/${book}`, role: "worldbook" },
        ],
      }] : [],
      workspaces: enabled ? [{
        normalizedPath: "/projects/alpha", displayPath: "/projects/alpha", profileId: "host-profile",
      }] : [],
    });
    revision = result.revision;
  }
  await bind(cardA);
  const endpoint = JSON.parse(readFileSync(discovery, "utf8"));
  const resolved = await fetch(`http://127.0.0.1:${endpoint.port}/v1/injections:resolve`, {
    method: "POST",
    headers: { Host: "127.0.0.1", Authorization: `Bearer ${endpoint.apiKey}`, "X-Starry-Api-Version": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ workspacePath: "/projects/alpha/child", workspaceId: "project-alpha", model: "current-step-model" }),
  });
  const plan = await resolved.json();
  assert.equal(resolved.status, 200, JSON.stringify(plan));
  assert.equal(typeof plan.card?.systemText, "string", JSON.stringify(plan));
  const seams = new Map();
  const warnings = [];
  const wire = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = await originalFetch(input, init);
    if (String(input).endsWith("/v1/injections:resolve")) {
      wire.push({ request: JSON.parse(init.body), response: await response.clone().json() });
    }
    return response;
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const ctx = {
    on(event, listener) { seams.set(event, listener); },
    inject(services, callback) {
      if (services.every(service => this[service] !== undefined)) callback(this);
    },
    logger: { info() {}, debug() {}, warn(line) { warnings.push(line); }, error(line) { warnings.push(line); } },
    workspaces: { list: { get: () => ({ items: [{
      workspaceId: "project-alpha", path: "/projects/alpha/child", sessionIds: ["agent"],
    }] }) } },
  };
  const owner = withEmptyOwnerDomain(ctx, scratch);
  t.after(() => owner.close());
  apply(ctx, { endpointFile: discovery });
  await owner.ready();
  const agent = { id: "agent", session: { events: [], snapshotEvents() { return this.events; }, read: () => ({ messages: [] }) } };
  async function assemble() {
    return await seams.get("system-prompt/assemble")({}, { agent }, async () => ({
      sections: [{ name: "host:base", text: "base" }],
      variables: { model: "current-step-model" },
    }));
  }
  assert.match(JSON.stringify((await assemble()).sections), /PERSONA_ALPHA/, JSON.stringify({ warnings, wire }));
  const claimed = [{ role: "user", content: [{ type: "text", text: "island" }] }];
  const decision = await seams.get("agent/pre-step")({ agent, messages: claimed }, async () => ({
    kind: "enter", messages: [...claimed],
  }));
  assert.match(JSON.stringify(decision.messages), /HOST_ISLAND_LORE/);
  const loreMessage = decision.messages.find((message) => message.source?.kind === "starry");
  assert.equal(loreMessage.source.book, `local#worldbook/${book}`);
  // The host appends the returned messages to its durable session log.
  for (const message of decision.messages) {
    agent.session.events.push({ type: "user/message", data: JSON.parse(JSON.stringify(message)) });
  }
  assert.match(JSON.stringify(agent.session.events), /HOST_ISLAND_LORE/);
  assert.match(JSON.stringify(agent.session.events), /"kind":"starry"/);
  await assemble();
  const repeated = await seams.get("agent/pre-step")({ agent, messages: claimed }, async () => ({
    kind: "enter", messages: [...claimed],
  }));
  assert.deepEqual(repeated.messages, claimed);
  assert.deepEqual(wire.at(-1).request.alreadyInjected, [
    `local#worldbook/${book}:island-lore`,
  ]);
  await bind(cardB);
  const changed = JSON.stringify((await assemble()).sections);
  assert.match(changed, /PERSONA_BETA/);
  assert.doesNotMatch(changed, /PERSONA_ALPHA/);
  await bind(cardB, false);
  assert.deepEqual((await assemble()).sections.map((section) => section.name), ["host:base"]);
  // Unprepared records must fail before reaching the workspace Gateway.
  agent.session.events.push({ type: "plugin:starry/role", data: {
    version: 1, title: "Host Ada",
    assetLocators: [`local#character/${cardA}`, `local#worldbook/${book}`],
  } });
  const beforeLegacy = wire.length;
  assert.deepEqual((await assemble()).sections.map(section => section.name), ["host:base"]);
  assert.equal(wire.length, beforeLegacy, "legacy roles cannot fall back to the workspace Gateway");
  const roleDecision = await seams.get("agent/pre-step")({
    agent, messages: [{ role: "user", content: [{ type: "text", text: "island again" }] }],
  }, async () => ({ kind: "enter", messages: [] }));
  // An unprepared role rejects the turn without emitting messages or using Gateway.
  assert.deepEqual(roleDecision, { kind: "reject" });
  assert.equal(wire.length, beforeLegacy);
  assert.ok(warnings.some(line => line.includes("历史角色快照未认证")), warnings.join("\n"));
});
