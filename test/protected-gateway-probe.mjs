// Driven by protected_dsh_plugin_live.dart. Keep one real plugin and agent
// alive across authorization changes. Observe actual fetches without stubbing.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { apply } from "../lib/dsh/index.js";
import { EndpointDiscovery, isScopedGateway } from "../lib/client/discovery.js";
import { ordinaryRoleStorage } from "./ordinary-role-storage.mjs";

assert.equal(process.env.STARRY_CLI_TEST_MODE, "isolated-mock");
assert.equal(process.env.STARRY_VAULT_MODE, "locked");
const root = process.argv[2];
const endpointFile = join(root, "runtime", "dsh-gateway-connection.json");
const endpoint = new EndpointDiscovery([endpointFile]).discover();
assert.ok(endpoint && isScopedGateway(endpoint));
const marker = "SYNTHETIC_CARD_ORCHID_73";
const agent = { id: "agent", session: { snapshotEvents: () => [], read: () => ({ messages: [] }) } };
const hooks = new Map();
const disposers = [];
const requests = [];
const original = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const headers = new Headers(init.headers);
  assert.ok(url.startsWith(endpoint.baseUrl + "/v1/"));
  assert.ok(headers.get("authorization") === "Bearer " + endpoint.apiKey);
  assert.equal(headers.get("x-starry-contract-digest"), endpoint.contractDigest);
  assert.equal(headers.get("x-starry-protocol-version"), "1");
  const response = await original(url, init);
  if (url.endsWith("/injections:resolve")) {
    assert.equal(init.method, "POST");
    const request = JSON.parse(init.body);
    assert.equal(request.workspacePath, root);
    assert.equal(request.model, "mock-model");
    assert.ok(!("characterCardId" in request));
    const raw = await response.clone().text();
    const body = JSON.parse(raw);
    requests.push({
      status: response.status,
      code: body.error ?? body.code,
      card: Boolean(body.card?.systemText?.includes(marker)),
      hasPayload: Boolean(body.card || body.entries?.length || raw.includes(marker)),
    });
  }
  return response;
};

try {
  apply({
    ...ordinaryRoleStorage(root),
    on(name, listener) { hooks.set(name, listener); },
    inject(names, fn) { if (names.includes("storageDomain") || names.includes("workspaces")) fn(this); },
    effect(fn) { const dispose = fn(); if (typeof dispose === "function") disposers.push(dispose); },
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    workspaces: { list: { get: () => ({ items: [{ workspaceId: "w", path: root, sessionIds: [agent.id] }] }) } },
  }, { endpointFile });
  await new Promise(setImmediate);
  const assemble = hooks.get("system-prompt/assemble");
  assert.equal(typeof assemble, "function");
  for await (const phase of createInterface({ input: process.stdin })) {
    requests.length = 0;
    const result = await assemble({}, { agent }, async () => ({
      sections: [{ name: "host:base", text: "base" }], variables: { model: "mock-model" },
    }));
    const cards = result.sections.filter(s => s.name === "starry:character-card");
    const base = result.sections.filter(s => s.name === "host:base" && s.text === "base");
    assert.equal(base.length, 1);
    assert.equal(requests.length, 1);
    process.stdout.write(JSON.stringify({
      phase, ...requests[0], cards: cards.length,
      injected: cards.length === 1 && cards[0].text.includes(marker),
      onlyBase: result.sections.length === 1 && !JSON.stringify(result).includes(marker),
    }) + "\n");
  }
} finally {
  globalThis.fetch = original;
  for (const dispose of disposers.reverse()) await dispose();
}
