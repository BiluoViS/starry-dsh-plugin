import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ordinaryRoleStorage } from "./ordinary-role-storage.mjs";

import { defaultEndpointFilePaths, EndpointDiscovery } from "../lib/client/discovery.js";
import { checkHealth } from "../lib/client/health.js";
import { fetchBindings, isBindingsFailure } from "../lib/client/bindings.js";
import { resolveInjections } from "../lib/client/resolve-injections.js";
import { apply } from "../lib/dsh/index.js";
import { InjectionCoreWorker } from "../lib/dsh/core-worker.js";
import { WorkspaceEditionReader } from "../lib/dsh/workspace-edition-reader.js";

const v1Read = {
  baseUrl: "http://127.0.0.1:4040/api/workspace/v1/gateway",
  apiKey: "gw1-" + "a".repeat(64),
  protocolVersion: 1,
  contractDigest: "fa54263d29adc322bcc76679dd4a91aeebae789af1dcf63438c6f919f0d36629",
};
const warming = { code: "service_unavailable", retryable: true, side_effect_uncertain: false };

test("DSH discovery leaves a new workspace available for host-start --create and never requests desktop authorization", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-v1-offline-"));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    STARRY_WORKSPACE_ROOT: process.env.STARRY_WORKSPACE_ROOT };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  process.env.HOME = process.env.USERPROFILE = tmp;
  const root = path.join(tmp, "not-initialized");
  const runtime = path.join(root, "runtime");
  const file = path.join(runtime, "dsh-gateway-connection.json");
  const fetches = t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 401 }));
  async function offline(config) {
    const hooks = new Map(), disposers = [];
    try {
      apply({
        ...ordinaryRoleStorage(tmp),
        on(event, fn) { hooks.set(event, fn); },
        inject(names, fn) { if (names.includes("storageDomain") || names.includes("workspaces")) fn(this); },
        effect(fn) { const dispose = fn(); if (typeof dispose === "function") disposers.push(dispose); },
        logger: { info() {}, debug() {}, warn() {}, error() {} },
        workspaces: { list: { get: () => ({ items: [{workspaceId:"w",path:tmp,sessionIds:["agent"]}] }) } },
      }, config);
      await new Promise(setImmediate);
      const agent = {id:"agent", session:{snapshotEvents:()=>[], read:()=>({messages:[]})}};
      const base = [{ name:"host:base", text:"base" }];
      const result = await hooks.get("system-prompt/assemble")({}, {agent}, async () => ({
        sections:base, variables:{model:"mock-model"},
      }));
      assert.deepEqual(result.sections, base);
      assert.equal(fetches.mock.callCount(), 0);
    } finally {
      for (const dispose of disposers.reverse()) dispose();
    }
  }
  process.env.STARRY_WORKSPACE_ROOT = root;
  await offline({});
  assert.equal(fs.existsSync(root), false);
  fs.mkdirSync(runtime, {recursive:true});
  fs.writeFileSync(file, "{}", {mode:0o600});
  await offline({endpointFile:file});
  assert.deepEqual(fs.readdirSync(runtime), ["dsh-gateway-connection.json"]);
  delete process.env.STARRY_WORKSPACE_ROOT;
  fs.mkdirSync(path.join(tmp, ".starry"));
  fs.writeFileSync(path.join(tmp, ".starry", "endpoint.json"), JSON.stringify({port:44777,apiKey:"fixture"}));
  await offline({});
});

test("cold V1 Gateway reads wait for a retryable proxy response within one budget", async () => {
  for (const [read, body, check] of [
    [checkHealth, { status: "ready", assets: { characterCards: 0, worldbooks: 0 } }, value => value.state === "ready"],
    [fetchBindings, { profiles: [], workspaces: [], openLibraries: [] }, value => !isBindingsFailure(value)],
    [opts => resolveInjections({ probe: "fixture" }, opts), { entries: [], diagnostics: { matched: 0 } }, value => value.entries?.length === 0],
  ]) {
    const calls = [];
    const result = await read({ ...v1Read, fetchImpl: async (url, init) => {
      calls.push({url, init});
      if (calls.length < 3) return Response.json(warming, { status: 503 });
      return Response.json({ apiVersion: "1", ...body });
    }});
    assert.ok(check(result));
    assert.equal(calls.length, 3);
    for (const {url,init} of calls) {
      assert.equal(init.redirect, "error");
      assert.equal(url, calls[0].url);
      assert.equal(init.signal, calls[0].init.signal);
      assert.deepEqual(init.headers, calls[0].init.headers);
      assert.equal(init.body, calls[0].init.body);
    }
  }
});

test("Gateway reads stop on authorization, ambiguity, incompatible protocol or budget exhaustion", async () => {
  for (const [status, data, changes] of [
    [401, warming], [403, warming], [409, warming], [502, warming],
    [503, {...warming, retryable:false}], [503, {...warming, side_effect_uncertain:true}],
    [503, {code:"service_unavailable",retryable:true}], [503, {...warming, code:"other"}],
    [503, warming, {contractDigest: "0".repeat(64)}],
    [503, warming, {baseUrl:"http://127.0.0.1:4040",protocolVersion:undefined}],
    [503, warming, {apiKey:"legacy"}],
    [503, warming, {baseUrl:"https://invalid.example/api/workspace/v1/gateway"}],
    [503, warming, {timeoutMs:10}], [0, null],
  ]) {
    let count = 0;
    const result = await resolveInjections({probe:"fixture"}, {
      ...v1Read, ...changes, fetchImpl: async () => {
        count++;
        if (!status) throw new Error("unavailable");
        return Response.json(data, {status});
      },
    });
    assert.ok(result.kind);
    assert.equal(count, 1);
  }
});

test("B3-07: EndpointDiscovery reads V1 dsh-gateway-connection.json, targets /api/workspace/v1/gateway, sends E15 headers, and preserves legacy endpoint.json", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-v1-gateway-test-"));
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      auth: req.headers["authorization"],
      apiVersion: req.headers["x-starry-api-version"],
      protocolVersion: req.headers["x-starry-protocol-version"],
      contractDigest: req.headers["x-starry-contract-digest"],
    });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/workspace/v1/gateway/v1/health") {
      res.end(
        JSON.stringify({
          status: "ready",
          apiVersion: "1",
          account: { displayName: "Synthetic User", accountRef: "acct-synth" },
          assets: { characterCards: 1, worldbooks: 1 },
        }),
      );
      return;
    }
    if (req.url === "/api/workspace/v1/gateway/v1/bindings") {
      res.end(
        JSON.stringify({
          apiVersion: "1",
          profiles: [],
          workspaces: [],
          openLibraries: [],
        }),
      );
      return;
    }
    if (req.url === "/api/workspace/v1/gateway/v1/injections:resolve") {
      res.end(
        JSON.stringify({
          apiVersion: "1",
          entries: [],
          diagnostics: { matched: 0 },
        }),
      );
      return;
    }
    if (req.url === "/api/workspace/v1/gateway/v1/core") {
      res.end(JSON.stringify({ok:true,result:{card:null,entries:[]}}));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not_found" }));
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    const v1File = path.join(tmp, "dsh-gateway-connection.json");
    const scoped = "gw1-" + "b".repeat(64);
    const rotated = "gw1-" + "c".repeat(64);
    fs.writeFileSync(
      v1File,
      JSON.stringify({
        schema_version: 1,
        scopes: ["gateway.inject"],
        workspace_id: "ws-test",
        instance_id: "inst-test",
        expires_at_ms: Date.now() + 60_000,
        origin: `http://127.0.0.1:${port}`,
        bearer_token: scoped,
        protocol_version: 1,
        contract_digest: "fa54263d29adc322bcc76679dd4a91aeebae789af1dcf63438c6f919f0d36629",
      }),
    );

    fs.chmodSync(v1File, 0o600);
    const endpoint = new EndpointDiscovery([v1File]).discover();
    assert.ok(endpoint);
    assert.equal(endpoint.baseUrl, `http://127.0.0.1:${port}/api/workspace/v1/gateway`);
    assert.equal(endpoint.apiKey, scoped);
    assert.equal(endpoint.protocolVersion, 1);
    assert.equal(endpoint.contractDigest, "fa54263d29adc322bcc76679dd4a91aeebae789af1dcf63438c6f919f0d36629");

    const health = await checkHealth(endpoint);
    assert.equal(health.state, "ready");

    const bindings = await fetchBindings(endpoint);
    assert.equal(isBindingsFailure(bindings), false);

    const resolved = await resolveInjections(
      {
        apiVersion: "1",
        workspacePath: tmp,
        messages: [{ role: "user", content: "hello" }],
      },
      endpoint,
    );
    assert.ok(resolved && typeof resolved === "object");

    assert.equal(seen.length, 3);
    assert.deepEqual(
      seen.map((c) => c.url),
      [
        "/api/workspace/v1/gateway/v1/health",
        "/api/workspace/v1/gateway/v1/bindings",
        "/api/workspace/v1/gateway/v1/injections:resolve",
      ],
    );
    for (const call of seen) {
      assert.equal(call.auth, "Bearer " + scoped);
      assert.equal(call.apiVersion, "1");
      assert.equal(call.protocolVersion, "1");
      assert.equal(call.contractDigest, "fa54263d29adc322bcc76679dd4a91aeebae789af1dcf63438c6f919f0d36629");
    }

    const seams = new Map();
    const disposers = [];
    try {
      apply({
        ...ordinaryRoleStorage(tmp),
        on(event, listener) { seams.set(event, listener); },
        inject(names, fn) { if (names.includes("storageDomain") || names.includes("workspaces")) fn(this); },
        effect(fn) { const dispose = fn(); if (typeof dispose === "function") disposers.push(dispose); },
        logger: { info() {}, warn() {}, debug() {}, error() {} },
        workspaces: {list:{get:()=>({items:[{workspaceId:"w",path:tmp,sessionIds:["agent"]}]})}},
      }, {endpointFile:v1File});
      await new Promise(setImmediate);
      const agent = {id:"agent",session:{snapshotEvents:()=>[],read:()=>({messages:[]})}};
      await seams.get("system-prompt/assemble")({}, {agent}, async () => ({
        sections:[], variables:{model:"mock-model"},
      }));
      await new InjectionCoreWorker({endpoint:()=>endpoint}).resolve({schemaVersion:1,assets:[],accountId:"mock"}, {});
      assert.ok(seen.slice(3).some(c=>c.url.endsWith("/injections:resolve")));
      assert.ok(seen.slice(3).some(c=>c.url.endsWith("/v1/core")));
      for (const c of seen.slice(3)) {
        assert.ok([
          "POST /api/workspace/v1/gateway/v1/injections:resolve",
          "POST /api/workspace/v1/gateway/v1/core",
          "GET /api/workspace/v1/gateway/v1/health",
          "GET /api/workspace/v1/gateway/v1/bindings",
        ].includes(c.method + " " + c.url));
        assert.equal(c.auth, "Bearer " + scoped);
        assert.equal(c.protocolVersion, "1");
        assert.equal(c.contractDigest, "fa54263d29adc322bcc76679dd4a91aeebae789af1dcf63438c6f919f0d36629");
      }
    } finally {
      for (const dispose of disposers) dispose();
    }

    // Legacy endpoint.json remains fully compatible.
    const legacyFile = path.join(tmp, "endpoint.json");
    fs.writeFileSync(legacyFile, JSON.stringify({ port, apiKey: "legacy-key" }));
    const legacyEndpoint = new EndpointDiscovery([legacyFile]).discover();
    assert.ok(legacyEndpoint);
    assert.equal(legacyEndpoint.baseUrl, `http://127.0.0.1:${port}`);
    assert.equal(legacyEndpoint.protocolVersion, undefined);
    const both = new EndpointDiscovery([legacyFile, v1File]);
    assert.deepEqual(both.discover(),endpoint);
    const ticket = JSON.parse(fs.readFileSync(v1File));
    const owner = path.join(tmp, "local-connection.json");
    fs.writeFileSync(owner, JSON.stringify({ ...ticket, scopes: ["owner"] }), {mode:0o600});
    assert.equal(new EndpointDiscovery([owner]).discover(), null);
    assert.equal(new EndpointDiscovery([legacyFile, owner]).discover(), null);
    if (process.platform !== "win32") {
      fs.chmodSync(v1File, 0o644);
      assert.equal(both.discover(), null);
      fs.chmodSync(v1File, 0o600);
    }
    fs.writeFileSync(v1File, JSON.stringify({ ...ticket, bearer_token: rotated }));
    assert.equal(both.discover().apiKey, rotated);
    for (const patch of [
      { bearer_token: "owner-fixture" }, { bearer_token: "wr1-" + "b".repeat(64) },
      { bearer_token: scoped + "\n" }, { bearer_token: "gw1-" },
      { scopes: undefined }, { scopes: ["owner"] }, { scopes: ["gateway.inject", "editionRead"] },
      { expires_at_ms: Date.now() - 1 }, { workspace_id: "" }, { instance_id: null },
      { protocol_version: 2 }, { contract_digest: "e".repeat(64) }, { schema_version: 2 },
      { origin: "http://127.0.0.1:3333/secret" }, { origin: "http://localhost:123" },
    ]) {
      fs.writeFileSync(v1File, JSON.stringify({ ...ticket, ...patch }));
      assert.equal(both.discover(), null);
    }
    fs.unlinkSync(v1File);
    assert.equal(both.discover(),null, "missing scoped ticket must not reopen a stale key");
    fs.symlinkSync(owner, v1File);
    assert.equal(both.discover(),null);
    fs.unlinkSync(v1File);
    fs.writeFileSync(v1File,"{}", {mode:0o600});
    assert.equal(both.discover(),null, "invalid V1 must not downgrade to an old API key");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("B3-07.a/.c: defaultEndpointFilePaths discovers V1 dsh-gateway-connection.json and WorkspaceEditionReader forwards E15 headers", async () => {
  const prevRoot = process.env.STARRY_WORKSPACE_ROOT;
  try {
    process.env.STARRY_WORKSPACE_ROOT = "/tmp/starry-v1-ws-test";
    const paths = defaultEndpointFilePaths();
    assert.ok(paths.includes(path.join("/tmp/starry-v1-ws-test", "runtime", "dsh-gateway-connection.json")));
    assert.equal(paths.length, 1);
    delete process.env.STARRY_WORKSPACE_ROOT;
    const defaults = defaultEndpointFilePaths();
    assert.ok(defaults.includes(path.join(os.homedir(), ".starry-v1", "runtime", "dsh-gateway-connection.json")));
    assert.equal(
      defaults.includes(path.join(os.homedir(), ".starry", "runtime", "dsh-gateway-connection.json")),
      false,
      "default V1 discovery must never fall back to legacy ~/.starry runtime directory",
    );
    assert.ok(defaults.every(p => path.basename(p) !== "local-connection.json"));
  } finally {
    if (prevRoot === undefined) delete process.env.STARRY_WORKSPACE_ROOT;
    else process.env.STARRY_WORKSPACE_ROOT = prevRoot;
  }

  const components = { release: "starry-workspace-v1-dev.1", engine: { protocol: "starry-engine-v1" } };
  const crypto = await import("node:crypto");
  const componentsDigest = crypto
    .createHash("sha256")
    .update('{"engine":{"protocol":"starry-engine-v1"},"release":"starry-workspace-v1-dev.1"}')
    .digest("hex");
  const seenHeaders = [];
  const server = http.createServer((req, res) => {
    seenHeaders.push({
      url: req.url,
      proto: req.headers["x-starry-protocol-version"],
      digest: req.headers["x-starry-contract-digest"],
      comp: req.headers["x-starry-workspace-components"],
    });
    res.setHeader("content-type", "application/json");
    res.setHeader("x-starry-workspace-components", componentsDigest);
    if (req.url === "/api/workspace/v1/identity") {
      res.end(JSON.stringify({
        protocol: "starry-workspace",
        version: 1,
        workspace_id: "ws-v1",
        instance_id: "inst-v1",
        components,
      }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const reader = new WorkspaceEditionReader(
      {
        origin: `http://127.0.0.1:${port}`,
        workspaceId: "ws-v1",
        instanceId: "inst-v1",
        componentsDigest,
        protocolVersion: 1,
        contractDigest: "a".repeat(64),
      },
      "read-grant-token",
    );
    await reader.identify();
    assert.equal(seenHeaders.length, 1);
    assert.equal(seenHeaders[0].proto, "1");
    assert.equal(seenHeaders[0].digest, "a".repeat(64));
    assert.equal(seenHeaders[0].comp, componentsDigest);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("edition reader validates direct E15 identity without a legacy component echo", async () => {
  let drift = false;
  const digest = "c".repeat(64);
  const server = http.createServer((req, res) => {
    assert.equal(req.headers["x-starry-contract-digest"], digest);
    assert.equal(req.headers["x-starry-protocol-version"], "1");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ workspace_id: "ws-test", instance_id: "instance-test",
      protocol_version: 1, contract_digest: drift ? "e".repeat(64) : digest }));
  });
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const identity = { origin: `http://127.0.0.1:${server.address().port}`,
      workspaceId: "ws-test", instanceId: "instance-test", componentsDigest: digest,
      protocolVersion: 1, contractDigest: digest };
    const reader = new WorkspaceEditionReader(identity, "mock-read-only");
    await reader.identify();
    drift = true;
    await assert.rejects(reader.identify());
    assert.throws(() => new WorkspaceEditionReader({ ...identity, contractDigest: undefined }, "mock-read-only"));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("B6: HTTP 403 revocation/denial classifies as unauthorized across resolveInjections, fetchBindings, and checkHealth", async () => {
  for (const status of [401, 403]) {
    const fetchImpl = async () =>
      Response.json({ code: status === 403 ? "authorization_revoked" : "unauthorized" }, { status });

    const resolved = await resolveInjections(
      { apiVersion: "1", workspacePath: "/tmp/synthetic", messages: [{ role: "user", content: "hi" }] },
      { ...v1Read, fetchImpl },
    );
    assert.equal(resolved.kind, "unauthorized", `resolveInjections status=${status}`);

    const bindings = await fetchBindings({ ...v1Read, fetchImpl });
    assert.equal(isBindingsFailure(bindings), true, `fetchBindings status=${status}`);
    assert.equal(bindings.kind, "unauthorized", `fetchBindings kind status=${status}`);

    const health = await checkHealth({ ...v1Read, fetchImpl });
    assert.equal(health.state, "unauthorized", `checkHealth state status=${status}`);
  }
});

test("A1: default V1 discovery reads ~/.starry-v1/runtime/dsh-gateway-connection.json and never falls back to legacy ~/.starry or endpoint.json", () => {
  const prevHome = process.env.HOME;
  const prevRoot = process.env.STARRY_WORKSPACE_ROOT;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-a1-default-home-"));
  const writeTicket = (filePath, token) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        schema_version: 1,
        scopes: ["gateway.inject"],
        workspace_id: "ws-default",
        instance_id: "inst-v1",
        expires_at_ms: Date.now() + 60_000,
        origin: "http://127.0.0.1:45123",
        bearer_token: token,
        protocol_version: 1,
        contract_digest: v1Read.contractDigest,
      }),
      { mode: 0o600 },
    );
    if (process.platform !== "win32") fs.chmodSync(filePath, 0o600);
  };
  try {
    delete process.env.STARRY_WORKSPACE_ROOT;
    delete process.env.XDG_CONFIG_HOME;
    process.env.HOME = tmpHome;

    // 1. Legacy ~/.starry/runtime ticket alone MUST NOT be discovered by default.
    const oldRuntimeTicket = path.join(tmpHome, ".starry", "runtime", "dsh-gateway-connection.json");
    writeTicket(oldRuntimeTicket, "gw1-" + "1".repeat(64));
    assert.equal(
      new EndpointDiscovery().discover(),
      null,
      "default discovery must not fall back to legacy ~/.starry/runtime/dsh-gateway-connection.json",
    );

    // 2. Valid ~/.starry-v1/runtime ticket IS discovered by default without env override.
    const v1Token = "gw1-" + "2".repeat(64);
    const v1Ticket = path.join(tmpHome, ".starry-v1", "runtime", "dsh-gateway-connection.json");
    writeTicket(v1Ticket, v1Token);
    const discovered = new EndpointDiscovery().discover();
    assert.ok(discovered);
    assert.equal(discovered.apiKey, v1Token);
    assert.equal(discovered.baseUrl, "http://127.0.0.1:45123/api/workspace/v1/gateway");
    assert.equal(discovered.protocolVersion, 1);
    assert.equal(discovered.contractDigest, v1Read.contractDigest);

    // 2b. Underscore custom workspace_id / instance_id in V1 gateway ticket also succeeds.
    const underscoreTicket = path.join(tmpHome, "custom-underscore", "runtime", "dsh-gateway-connection.json");
    fs.mkdirSync(path.dirname(underscoreTicket), { recursive: true });
    fs.writeFileSync(
      underscoreTicket,
      JSON.stringify({
        schema_version: 1,
        scopes: ["gateway.inject"],
        workspace_id: "ws_custom_1",
        instance_id: "inst_v1_01",
        expires_at_ms: Date.now() + 60_000,
        origin: "http://127.0.0.1:45124",
        bearer_token: "gw1-" + "3".repeat(64),
        protocol_version: 1,
        contract_digest: v1Read.contractDigest,
      }),
      { mode: 0o600 },
    );
    if (process.platform !== "win32") fs.chmodSync(underscoreTicket, 0o600);
    const underscoreDiscovered = new EndpointDiscovery([underscoreTicket]).discover();
    assert.ok(underscoreDiscovered);
    assert.equal(underscoreDiscovered.baseUrl, "http://127.0.0.1:45124/api/workspace/v1/gateway");

    // 3. Even if legacy endpoint.json files exist, corrupt or stopped V1 node.db fails closed.
    const legacyPaths = [
      path.join(tmpHome, "Library", "Application Support", "Starry", "endpoint.json"),
      path.join(tmpHome, ".config", "Starry", "endpoint.json"),
      path.join(tmpHome, ".starry", "endpoint.json"),
    ];
    for (const lp of legacyPaths) {
      fs.mkdirSync(path.dirname(lp), { recursive: true });
      fs.writeFileSync(lp, JSON.stringify({ port: 44777, apiKey: "legacy-should-not-win" }), { mode: 0o600 });
    }
    fs.writeFileSync(v1Ticket, "{corrupt", { mode: 0o600 });
    assert.equal(
      new EndpointDiscovery().discover(),
      null,
      "corrupt ~/.starry-v1 ticket must fail closed and never fall back to legacy endpoint.json",
    );

    fs.unlinkSync(v1Ticket);
    fs.writeFileSync(path.join(tmpHome, ".starry-v1", "node.db"), "v1-node-marker", { mode: 0o600 });
    assert.equal(
      new EndpointDiscovery().discover(),
      null,
      "initialized ~/.starry-v1 node.db without live ticket must not fall back to legacy endpoint.json",
    );
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevRoot === undefined) delete process.env.STARRY_WORKSPACE_ROOT;
    else process.env.STARRY_WORKSPACE_ROOT = prevRoot;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
