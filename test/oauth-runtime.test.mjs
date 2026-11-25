import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginOAuth } from "../lib/dsh/oauth.js";
import { LocalRoleRuntime } from "../lib/dsh/local-runtime.js";
import { accountLibrary } from "../lib/dsh/catalog-reader.js";
import { RoleCommands } from "../lib/dsh/role-commands.js";
import { SnapshotCache } from "../lib/dsh/snapshot-cache.js";

const cardId = "20000000-0000-4000-8000-000000000001";
const bookId = "20000000-0000-4000-8000-000000000002";
const entryId = "20000000-0000-4000-8000-000000000003";
const offlineEntryId = "20000000-0000-4000-8000-000000000007";
const bindingId = "20000000-0000-4000-8000-000000000004";
const skillId = "20000000-0000-4000-8000-000000000005";
const skillBindingId = "20000000-0000-4000-8000-000000000006";
const card = accountLibrary("1001") + "#character/" + cardId;
const book = accountLibrary("1001") + "#worldbook/" + bookId;
const complete = { hasMore: false, nextCursor: "", endReason: "complete" };
const backgroundPNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR1sAAAAASUVORK5CYII=", "base64");
const resources = [{ type: "character", id: cardId }, { type: "worldbook", id: bookId }];
const readScopes = ["identity.read", "catalog.character.read", "catalog.worldbook.read",
  "catalog.skill.read",
  "assets.character.read", "assets.character.package.read",
  "assets.worldbook.read", "assets.worldbook.package.read",
  "assets.skill.read", "assets.skill.package.read"];
const leaseKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const spki = leaseKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
const day = 24 * 60 * 60 * 1000;

function offlineLease(state, input) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor((state.now?.() ?? Date.now()) / 1000);
  const prefix = `${encode({ alg: "RS256", kid: "test", typ: "JWT" })}.${encode({
    iss: state.origin, aud: "starry-dsh:offline-role-use", sub: state.account,
    token_type: "role_offline_lease", iat: now, exp: now + 8 * day / 1000,
    integration_id: "integration", credential_id: "credential", grant_version: state.grantVersion,
    ...input,
  })}`;
  return { token: `${prefix}.${sign("sha256", Buffer.from(prefix), leaseKeys.privateKey).toString("base64url")}`, publicKey: spki };
}

function content(id, fields, version) {
  const items = Object.entries(fields).map(([path, value]) => {
    const encoding = typeof value === "string" ? "text" : "json";
    const text = encoding === "text" ? value : JSON.stringify(value);
    return { path, encoding, text, length: [...text].length, offset: 0 };
  });
  return { id, readingVersion: version, version: 1, page: complete,
    fields: items.map(({ path, encoding, length }) => ({ path, encoding, length })), items };
}

function memoryCredentials() {
  const values = new Map(), calls = [];
  return { values, calls,
    resolve: async ref => { calls.push(["resolve", ref]); return values.has(ref) ? { value: values.get(ref), source: "file" } : undefined; },
    describe: async () => ({ configured: false, writable: true }),
    set: async (ref, value) => { calls.push(["set", ref]); values.set(ref, value); },
    unset: async ref => { calls.push(["unset", ref]); values.delete(ref); },
  };
}

async function fixture(t) {
  const state = { origin: "", account: "1001", scopes: [...readScopes],
    requests: [], tokens: [], pkce: null, refreshes: 0, revoked: false, access: true, version: "6", grantVersion: 1 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, state.origin);
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const raw = Buffer.concat(body).toString();
    state.requests.push({ path: url.pathname, query: url.search, body: raw });
    res.setHeader("Content-Type", "application/json");
    const json = data => res.end(JSON.stringify(data));
    const envelope = data => json({ success: true, data });
    if (state.unavailable) {
      res.statusCode = 503;
      return json({ success: false });
    }
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return json({ resource: state.origin + "/mcp", authorization_servers: [state.origin] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json({ issuer: state.origin, authorization_endpoint: state.origin + "/oauth/authorize",
        token_endpoint: state.origin + "/oauth/token", revocation_endpoint: state.origin + "/oauth/revoke",
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
    }
    if (url.pathname === "/oauth/token") {
      const form = new URLSearchParams(raw);
      assert.equal(form.get("client_id"), "starry-dsh", "never impersonates starry-cli");
      assert.equal(form.get("resource"), state.origin + "/mcp");
      if (form.get("grant_type") === "authorization_code") {
        assert.equal(form.get("redirect_uri"), state.pkce.get("redirect_uri"));
        assert.equal(createHash("sha256").update(form.get("code_verifier")).digest("base64url"), state.pkce.get("code_challenge"));
      } else {
        state.refreshes++;
        assert.equal(form.get("grant_type"), "refresh_token");
        assert.equal(form.get("refresh_token"), state.tokens.at(-1).refresh_token);
      }
      const token = { token_type: "Bearer", access_token: "not-a-jwt-access-" + state.tokens.length,
        refresh_token: "refresh-" + state.tokens.length, expires_in: 600 };
      state.tokens.push(token);
      return json(token);
    }
    if (url.pathname === "/oauth/revoke") {
      state.revoked = true;
      return json({});
    }
    if (url.pathname === "/fixture/background") {
      assert.equal(req.headers.authorization, undefined);
      res.setHeader("Content-Type", "image/png");
      return res.end(backgroundPNG);
    }
    if (state.revoked || req.headers.authorization !== "Bearer " + state.tokens.at(-1)?.access_token) {
      res.statusCode = 401;
      return json({ success: false });
    }
    if (url.pathname === "/api/v1/integration-context") {
      return envelope({ principal: { ownerUserId: state.account, credentialKind: "oauth_refresh",
        credentialId: "credential", integrationId: "integration", grantVersion: state.grantVersion, scopes: state.scopes } });
    }
    if (req.method === "POST" && url.pathname === "/api/v1/reading/catalog/role-offline-lease") {
      return envelope(offlineLease(state, JSON.parse(raw)));
    }
    if (url.pathname === `/api/v1/reading/catalog/characters/${cardId}/media/background`) {
      return envelope({ role: "background", hash: createHash("sha256").update(backgroundPNG).digest("hex"),
        href: state.origin + "/fixture/background" });
    }
    if (url.pathname.endsWith("/use-access")) {
      if (state.useDenied) {
        res.statusCode = 403;
        return json({ success: false, error: { code: "permission_denied" } });
      }
      return envelope({ allowed: state.access, purpose: "use", resources });
    }
    if (url.pathname.endsWith("/bindings")) return envelope({ readingVersion: "5", page: complete, items: [
      { id: bindingId, readingVersion: "5", metadata: {
        character_id: cardId, worldbook_id: bookId, enabled: true, reference_type: "embedded" } },
    ] });
    if (url.pathname.endsWith("/skills")) return envelope({ readingVersion: "5", page: complete, items: [
      { id: skillBindingId, readingVersion: "5", metadata: { enabled: true, skill_id: skillId } },
    ] });
    if (url.pathname.endsWith("/skills/" + skillBindingId)) return envelope(content(skillBindingId, {
      character_id: cardId, skill_id: skillId, enabled: true,
      recommended_config: { activation: "always" },
      skill_snapshot: { display_name: "Native test", files: [{
        path: "SKILL.md", media_type: "text/markdown",
        content: Buffer.from("---\nname: native-test\ndescription: Native test skill\n---\nSKILL_FIXED_LOCAL_ONLY").toString("base64"),
      }] },
    }, "5"));
    if (url.pathname.endsWith("/entries")) return envelope({ readingVersion: state.version, page: complete, items: [
      { id: entryId, readingVersion: state.version, metadata: { worldbook_id: bookId } },
      ...(state.desktopOffline ? [{ id: offlineEntryId, readingVersion: state.version, metadata: { worldbook_id: bookId } }] : []),
    ] });
    if (url.pathname.endsWith("/entries/" + entryId)) return envelope(content(entryId, {
      worldbook_id: bookId, entry_uid: "star", content: "WORLD_LOCAL_ONLY", keys: ["星河"], use_probability: false,
    }, state.version));
    if (url.pathname.endsWith("/entries/" + offlineEntryId)) return envelope(content(offlineEntryId, {
      worldbook_id: bookId, entry_uid: "day-seven", content: "WORLD_NEW_ON_SECOND_TURN", keys: ["黄昏"], use_probability: false,
    }, state.version));
    if (url.pathname.endsWith("/characters/" + cardId)) return envelope(content(cardId, {
      name: "Ada", description: "PERSONA_LOCAL_ONLY",
    }, "5"));
    if (url.pathname.endsWith("/worldbooks/" + bookId)) return envelope(content(bookId, {
      name: "World",
    }, state.version));
    res.statusCode = 404;
    return json({});
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  state.origin = "http://127.0.0.1:" + server.address().port;
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  state.open = async raw => {
    const url = new URL(raw);
    state.pkce = url.searchParams;
    assert.deepEqual(url.searchParams.get("scope").split(" ").sort(), [...readScopes].sort(),
      "acquired source verification needs formal read and package scopes, without write or publish permissions");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.has("code_verifier"), false);
    const callback = new URL(url.searchParams.get("redirect_uri"));
    callback.search = new URLSearchParams({ state: url.searchParams.get("state"), iss: state.origin, code: "one-code" }).toString();
    const wrongState = new URL(callback);
    wrongState.searchParams.set("state", "x".repeat(url.searchParams.get("state").length));
    assert.equal((await fetch(wrongState)).status, 400, "unsolicited callback cannot finish consent");
    assert.equal((await fetch(callback)).status, 200);
  };
  return state;
}

test("OAuth uses PKCE and live API identity, keeps secrets in isolated credential refs, rotates refresh", async t => {
  const state = await fixture(t);
  const credentials = memoryCredentials();
  const auth = new PluginOAuth("desktop", state.origin, credentials);
  await auth.authorize(state.open, "1001");
  const operation = await auth.operation("1001");
  assert.equal(operation.accountId, "1001");
  assert.equal(credentials.values.size, 2, "only active-account pointer plus this account's secret");
  assert.ok([...credentials.values.keys()].every(ref => /^[A-Z0-9_]+$/.test(ref)));
  const resolves = credentials.calls.filter(call => call[0] === "resolve").length;
  await auth.operation("1001");
  assert.equal(credentials.calls.filter(call => call[0] === "resolve").length, resolves + 2);
  for (const [ref, raw] of credentials.values) {
    if (!raw.startsWith("{")) continue;
    const token = JSON.parse(raw);
    token.expiresAt = 0;
    credentials.values.set(ref, JSON.stringify(token));
  }
  await Promise.all([auth.operation("1001"), auth.operation("1001")]);
  assert.equal(state.refreshes, 1, "concurrent operations share one rotating refresh");
  await assert.rejects(new PluginOAuth("web", state.origin, credentials).operation("1001"), /授权/);
  await assert.rejects(auth.operation("1002"), /授权/);
  const revoked = await auth.disconnect();
  assert.equal(revoked, "1001");
  assert.equal(credentials.values.size, 0);
  assert.equal(state.revoked, true);
  await assert.rejects(operation.request("/api/v1/integration-context", new AbortController().signal), /状态已变化/);
});

test("corrupt provider credentials invalidate the grant and permit fresh authorization", async t => {
  const state = await fixture(t), credentials = memoryCredentials();
  const auth = new PluginOAuth("desktop", state.origin, credentials);
  await auth.authorize(state.open, "1001");
  for (const [ref, value] of credentials.values) if (value.startsWith("{")) credentials.values.set(ref, "{");
  const before = auth.generation;
  await assert.rejects(auth.operation("1001"), /凭证无效/);
  assert.ok(auth.generation > before);
  await auth.authorize(state.open, "1001");
  assert.equal((await auth.operation("1001")).accountId, "1001");
});

test("catalog-only grants require consent for acquired sources before reading resources", async t => {
  const state = await fixture(t), credentials = memoryCredentials();
  const auth = new PluginOAuth("desktop", state.origin, credentials);
  await auth.authorize(state.open, "1001");
  state.scopes = ["identity.read", "catalog.character.read", "catalog.worldbook.read"];
  await assert.rejects(auth.operation("1001"), /读取权限不完整/);
  assert.equal(state.requests.some(request => request.path.endsWith("/use-access")), false);
  state.scopes = [...readScopes];
  await auth.authorize(state.open, "1001");
  assert.equal((await auth.operation("1001")).accountId, "1001");
});

test("resource use denial reports permission failure instead of asking for the same consent again", async t => {
  const state = await fixture(t);
  const auth = new PluginOAuth("desktop", state.origin, memoryCredentials());
  await auth.authorize(state.open, "1001");
  const operation = await auth.operation("1001");
  state.useDenied = true;
  await assert.rejects(operation.request(`/api/v1/reading/catalog/characters/${cardId}/use-access`,
    new AbortController().signal), error => {
    assert.match(error.message, /资源读取或使用权限不足/);
    assert.doesNotMatch(error.message, /请重新授权/);
    return true;
  });
});

test("wrong account, issuer callback and cancelled consent cannot publish credentials", async t => {
  const state = await fixture(t);
  const credentials = memoryCredentials();
  const auth = new PluginOAuth("desktop", state.origin, credentials);
  state.account = "1002";
  await assert.rejects(auth.authorize(state.open, "1001"), /账号不一致/);
  assert.equal(credentials.values.size, 0);
  state.revoked = false;
  const cancel = new AbortController();
  await assert.rejects(auth.authorize(async raw => {
    const url = new URL(raw), callback = new URL(url.searchParams.get("redirect_uri"));
    callback.search = new URLSearchParams({ state: url.searchParams.get("state"), iss: "https://foreign.example", code: "code" }).toString();
    assert.equal((await fetch(callback)).status, 400);
    cancel.abort();
  }, "1001", cancel.signal), /取消或超时/);
  assert.equal(credentials.values.size, 0);
});

test("snapshot runtime prepares once, freezes both seams, never sends probe or alreadyInjected to API", async t => {
  const state = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "starry-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const auth = new PluginOAuth("desktop", state.origin, memoryCredentials());
  await auth.authorize(state.open, "1001");
  const runtime = new LocalRoleRuntime(root, auth);
  t.after(() => runtime.dispose());
  const selection = { version: 2, title: "Ada", backendId: state.origin, accountId: "1001",
    assetLocators: [card], expectedVersions: { [card]: "5" } };
  const [role, duplicate] = await Promise.all([runtime.prepare(selection), runtime.prepare(selection)]);
  assert.deepEqual(role, duplicate);
  assert.equal(state.requests.filter(req => req.path.endsWith("/bindings")).length, 1);
  const beforeMetadata = state.requests.length;
  const localGraph = await runtime.configuredGraph(role);
  assert.deepEqual(localGraph.assetLocators, role.assetLocators);
  assert.equal(state.requests.length, beforeMetadata, "cold directory metadata makes no API or credential operation");
  await assert.rejects(runtime.configuredGraph({ ...role, assetLocators: [card] }), /快照不一致/);
  assert.equal(state.requests.length, beforeMetadata);
  const frozen = await runtime.beginStep(role);
  const before = state.requests.length;
  const persona = await runtime.resolve(frozen, { model: "host-current-model" });
  const lore = await runtime.resolve(frozen, { model: "host-current-model", probe: "星河 PRIVATE_CHAT",
    alreadyInjected: [], recall: { minScore: 999 } });
  assert.match(persona.card.systemText, /PERSONA_LOCAL_ONLY/);
  assert.equal(lore.entries[0].content, "WORLD_LOCAL_ONLY");
  assert.equal(state.requests.length, before, "both core resolves are local, without repeated auth or payload reads");
  const restarted = new LocalRoleRuntime(root, auth);
  t.after(() => restarted.dispose());
  assert.match((await restarted.resolve(await restarted.beginStep(role), {})).card.systemText, /PERSONA_LOCAL_ONLY/);
  assert.deepEqual((await runtime.prepare(selection)).snapshot, role.snapshot);
  assert.equal(state.requests.filter(req => req.path.endsWith("/bindings")).length, 1, "cache reuse does not re-download正文");
  await writeFile(join(new SnapshotCache(root, role.snapshot).directory, "snapshots", role.snapshot.id, "payload.json"), "{}");
  await assert.rejects(runtime.beginStep(role), /integrity/);
  const repaired = await runtime.prepare(selection);
  assert.match((await runtime.resolve(await runtime.beginStep(repaired), {})).card.systemText, /PERSONA_LOCAL_ONLY/);
  assert.equal(state.requests.filter(req => req.path.endsWith("/bindings")).length, 2, "corruption requires a complete authenticated re-download");
  assert.ok(state.requests.every(req => !JSON.stringify(req).includes("PRIVATE_CHAT") && !JSON.stringify(req).includes("alreadyInjected")));
  state.version = "7";
  await assert.rejects(runtime.beginStep(role), /新版本/);
  state.version = "6";
  state.access = false;
  await assert.rejects(runtime.beginStep(role), /approved/);
  state.access = true;
  auth.invalidate();
  await assert.rejects(runtime.resolve(frozen, {}), /状态已变化/);
  await runtime.disconnect("1001");
  await assert.rejects(runtime.beginStep(role), /停用/);
  await assert.rejects(runtime.configuredGraph(role), /停用/);
});

test("cancelled authorization stays cancelled on retries and removes the consent URL", async t => {
  const state = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "starry-cancel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const commands = new RoleCommands(root, "desktop", memoryCredentials(), "starry-dsh", async () => {
    assert.fail("cancelled request must not write a session record");
  });
  t.after(() => commands.dispose());
  const runtime = commands.runtime(state.origin);
  let opened;
  const ready = new Promise(resolve => { opened = resolve; });
  const authorize = runtime.auth.authorize.bind(runtime.auth);
  runtime.auth.authorize = (open, account, signal) => authorize(async url => { await open(url); opened(); }, account, signal);
  const agent = { id: "cancel-session", session: { snapshotEvents: () => [] } };
  const role = { version: 2, title: "Ada", backendId: state.origin, accountId: "1001", assetLocators: [card], expectedVersions: {} };
  const handle = action => commands.handle({ agent, rawInput: JSON.stringify({ version: 2, requestId: "cancel-request", action, role }) });
  await handle("submit");
  await ready;
  assert.ok(JSON.parse((await handle("status")).text).authorizationUrl);
  await handle("cancel");
  await commands.requests.get(agent.id + "\0cancel-request").task;
  const status = JSON.parse((await handle("submit")).text);
  assert.equal(status.status, "error");
  assert.equal(status.message, "角色准备已取消");
  assert.equal(status.authorizationUrl, undefined);
  assert.equal((await handle("commit")).kind, "error");
});

test("failed snapshot cleanup blocks reuse until a later attempt succeeds", async t => {
  const state = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "starry-cleanup-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const auth = new PluginOAuth("desktop", state.origin, memoryCredentials());
  await auth.authorize(state.open, "1001");
  const runtime = new LocalRoleRuntime(root, auth);
  t.after(() => runtime.dispose());
  const selection = { version: 2, title: "Ada", backendId: state.origin, accountId: "1001",
    assetLocators: [card], expectedVersions: { [card]: "5" } };
  const role = await runtime.prepare(selection);
  const frozen = await runtime.beginStep(role);
  const cache = new SnapshotCache(root, role.snapshot);
  const originalClear = SnapshotCache.prototype.clear;
  let failRemoval = true;
  const clear = t.mock.method(SnapshotCache.prototype, "clear", async function () {
    if (failRemoval) throw new Error("temporary removal failure");
    await originalClear.call(this);
  });
  auth.invalidate();
  const requests = state.requests.length;
  await assert.rejects(runtime.beginStep(role), /temporary removal failure/);
  await assert.rejects(runtime.prepare(selection), /temporary removal failure/);
  await assert.rejects(runtime.resolve(frozen, {}), /状态已变化/);
  await cache.load(role.snapshot);
  assert.equal(state.requests.length, requests);
  assert.equal(clear.mock.callCount(), 2);

  failRemoval = false;
  await assert.rejects(runtime.beginStep(role), /snapshot/i);
  assert.equal(clear.mock.callCount(), 3);
  const fresh = await runtime.prepare(selection);
  assert.match((await runtime.resolve(await runtime.beginStep(fresh), {})).card.systemText, /PERSONA_LOCAL_ONLY/);
  assert.equal(state.requests.filter(req => req.path.endsWith("/bindings")).length, 2);
});

test("a renewed role resumes after restart on outage day seven, then expires", async t => {
  const state = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "starry-offline-restart-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let now = Math.floor(Date.now() / 1000) * 1000;
  state.now = () => now;
  const credentials = memoryCredentials();
  const reopen = () => new LocalRoleRuntime(root, new PluginOAuth("desktop", state.origin, credentials), undefined, () => now);
  const runtime = reopen();
  await runtime.auth.authorize(state.open, "1001");
  const role = await runtime.prepare({ version: 2, title: "Ada", backendId: state.origin,
    accountId: "1001", assetLocators: [card], expectedVersions: {} });
  const requests = () => state.requests.filter(req => req.path.endsWith("/role-offline-lease")).length;
  await runtime.beginStep(role, true);
  assert.equal(requests(), 1);
  now += day - 1000;
  await runtime.beginStep(role);
  assert.equal(requests(), 1, "a healthy step does not renew before the daily interval");
  now += 1000;
  await runtime.beginStep(role);
  assert.equal(requests(), 2);
  runtime.dispose();

  state.unavailable = true;
  const restarted = reopen();
  t.after(() => restarted.dispose());
  now += 7 * day;
  const first = await restarted.beginStep(role);
  assert.equal(first.offlineUntil, now + day);
  const cardPlan = await restarted.resolve(first, { model: "test-model" });
  assert.match(cardPlan.card.systemText, /PERSONA_LOCAL_ONLY/);
  const second = await restarted.beginStep(role);
  const worldPlan = await restarted.resolve(second, { model: "test-model", probe: "星河" });
  assert.ok(worldPlan.entries.some(entry => JSON.stringify(entry).includes("WORLD_LOCAL_ONLY")));
  assert.equal(await restarted.beginStep(role, true).then(() => true, () => false), false, "cannot commit a new role offline");
  now += day;
  await assert.rejects(restarted.beginStep(role), /离线授权已到期/);
  await assert.rejects(restarted.resolve(second, { model: "test-model" }), /离线授权已到期/);
});

test("an observed version mismatch removes the old lease before a later outage or restart", async t => {
  const state = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "starry-offline-denial-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = memoryCredentials();
  const reopen = () => new LocalRoleRuntime(root, new PluginOAuth("desktop", state.origin, credentials));
  const runtime = reopen();
  await runtime.auth.authorize(state.open, "1001");
  const role = await runtime.prepare({ version: 2, title: "Ada", backendId: state.origin,
    accountId: "1001", assetLocators: [card], expectedVersions: {} });
  await runtime.beginStep(role, true);
  state.unavailable = true;
  const stillValid = await runtime.beginStep(role);
  state.unavailable = false;
  state.version = "7";
  await assert.rejects(runtime.beginStep(role), /新版本/);
  assert.throws(() => runtime.assertStep(stillValid), /新版本/);
  runtime.dispose();
  state.unavailable = true;
  const restarted = reopen();
  t.after(() => restarted.dispose());
  await assert.rejects(restarted.beginStep(role), /没有可用的离线授权/);
});

test("denial retires the installation identity when the lease file cannot be removed", async t => {
  const state = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "starry-offline-read-only-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = memoryCredentials();
  const reopen = () => new LocalRoleRuntime(root, new PluginOAuth("desktop", state.origin, credentials));
  const runtime = reopen();
  await runtime.auth.authorize(state.open, "1001");
  const role = await runtime.prepare({ version: 2, title: "Ada", backendId: state.origin,
    accountId: "1001", assetLocators: [card], expectedVersions: {} });
  await runtime.beginStep(role, true);
  const remove = t.mock.method(SnapshotCache.prototype, "revokeLease", async () => { throw new Error("read only"); });
  state.version = "7";
  await assert.rejects(runtime.beginStep(role), /新版本/);
  assert.equal(remove.mock.callCount(), 1);
  remove.mock.restore();
  assert.ok(await new SnapshotCache(root, role.snapshot).readLease(role.snapshot));
  runtime.dispose();
  state.unavailable = true;
  const restarted = reopen();
  t.after(() => restarted.dispose());
  await assert.rejects(restarted.beginStep(role), /没有可用的离线授权/);
});

test("read requests recover one connection failure without retrying permission failures or cancellation", async t => {
  const state = await fixture(t);
  const credentials = memoryCredentials();
  let mode = "", calls = 0;
  const auth = new PluginOAuth("desktop", state.origin, credentials, "starry-dsh", async (url, init) => {
    if (new URL(url).pathname === "/api/v1/integration-context" && mode) {
      calls++;
      if (mode === "cancel") {
        cancel.abort(new Error("user cancelled"));
        throw new TypeError("fetch failed");
      }
      if (mode === "first" && calls === 1 || mode === "always") {
        throw new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
      }
      if (mode === "forbidden") return new Response("denied", { status: 403 });
    }
    return fetch(url, init);
  });
  t.after(() => auth.invalidate());
  await auth.authorize(state.open, "1001");
  mode = "first";
  assert.equal((await auth.operation("1001")).accountId, "1001");
  assert.equal(calls, 2, "one failed GET recovers using the same authorization");
  mode = "always"; calls = 0;
  await assert.rejects(auth.operation("1001"), /连接 Starry 服务失败/);
  assert.equal(calls, 2, "connection failure has a finite retry limit");
  const cancel = new AbortController();
  mode = "cancel"; calls = 0;
  await assert.rejects(auth.operation("1001", cancel.signal), /user cancelled/);
  assert.equal(calls, 1, "cancellation never starts a retry");
  mode = "forbidden"; calls = 0;
  await assert.rejects(auth.operation("1001"), /Starry API 403/);
  assert.equal(calls, 1, "permission errors keep the original authorization behavior");
});

test("Node request state is idempotent and commit writes one session-owned record", async t => {
  const state = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "starry-command-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = memoryCredentials();
  const commands = new RoleCommands(root, "desktop", credentials, "starry-dsh", async (session, type, data) => {
    session.events.push({ type, data });
  });
  t.after(() => commands.dispose());
  await commands.runtime(state.origin).auth.authorize(state.open, "1001");
  const unprepared = { type: "plugin:starry/role", data: {
    version: 1, title: "Unprepared", assetLocators: ["local#character/old"],
    requestId: "request-1",
  } };
  const agent = { id: "normal-session", session: { events: [unprepared], snapshotEvents() { return this.events; } } };
  const role = { version: 2, title: "Ada", backendId: state.origin, accountId: "1001", assetLocators: [card], expectedVersions: {} };
  const handle = async action => {
    const result = await commands.handle({ agent, rawInput: JSON.stringify({ version: 2, requestId: "request-1", action, role }) });
    assert.equal(result.kind, "success", result.text);
    return JSON.parse(result.text);
  };
  assert.equal((await handle("submit")).status, "preparing");
  assert.equal((await handle("submit")).status, "preparing");
  // Wait on the owned task rather than retrying a network operation or using sleeps.
  await commands.requests.get(agent.id + "\0request-1").task;
  assert.equal((await handle("status")).status, "ready");
  assert.deepEqual((await Promise.all([handle("commit"), handle("commit")])).map(result => result.status), ["committed", "committed"]);
  assert.equal(agent.session.events.length, 2);
  assert.equal(agent.session.events[0], unprepared, "preparation preserves durable history");
  assert.equal(agent.session.events[1].data.version, 2);
  assert.equal((await handle("submit")).status, "committed");
  assert.equal(state.requests.filter(req => req.path.endsWith("/bindings")).length, 1);
  assert.equal((await commands.handle({ agent: { id: "other", session: { snapshotEvents: () => [] } },
    rawInput: JSON.stringify({ version: 2, requestId: "request-1", action: "status" }) })).kind, "error");
});

test("revoked or changed grants clear cached content and prevent frozen-step reuse", async t => {
  const state = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "starry-revoke-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = memoryCredentials();
  const auth = new PluginOAuth("desktop", state.origin, credentials);
  await auth.authorize(state.open, "1001");
  const runtime = new LocalRoleRuntime(root, auth);
  t.after(() => runtime.dispose());
  const selection = { version: 2, title: "Ada", backendId: state.origin, accountId: "1001",
    assetLocators: [card], expectedVersions: {} };
  const role = await runtime.prepare(selection);
  const frozen = await runtime.beginStep(role);
  const cache = new SnapshotCache(root, role.snapshot);
  state.grantVersion++;
  await assert.rejects(runtime.beginStep(role), /授权范围/);
  await runtime.cleanup;
  await assert.rejects(access(cache.directory), { code: "ENOENT" });
  await assert.rejects(runtime.resolve(frozen, {}), /状态已变化/);
  await runtime.prepare(selection);
  state.revoked = true;
  await assert.rejects(runtime.beginStep(role), /401/);
  await runtime.cleanup;
  await assert.rejects(access(cache.directory), { code: "ENOENT" });
});

test("logout racing a committed provider write removes token and pointer before a late prepare can publish", async t => {
  const state = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "starry-logout-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = memoryCredentials();
  let release, writing;
  const started = new Promise(resolve => { writing = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const set = credentials.set;
  credentials.set = async (ref, value) => {
    if (value.startsWith("{")) { writing(); await gate; }
    await set(ref, value);
  };
  const auth = new PluginOAuth("desktop", state.origin, credentials);
  const runtime = new LocalRoleRuntime(root, auth);
  t.after(() => runtime.dispose());
  const authorization = auth.authorize(state.open, "1001");
  const rejected = assert.rejects(authorization, /状态已变化/);
  await started;
  const disconnect = runtime.disconnect("1001");
  release();
  await rejected;
  await disconnect;
  assert.equal(credentials.values.size, 0);
  assert.equal(state.revoked, true);
  await assert.rejects(runtime.prepare({ backendId: state.origin }), /重新授权/);
});

test("installed desktop runs the real command lifecycle, durable role record and local seams", {
  skip: !existsSync("/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"),
  timeout: 45000,
}, async t => {
  const state = await fixture(t);
  state.desktopOffline = true;
  const child = spawn("/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
    [new URL("./desktop-role-runner.mjs", import.meta.url).pathname, state.origin, "skills"], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
  let output = "", verified;
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { output += data; });
  child.on("message", message => {
    if (message.authorize) void state.open(message.authorize).catch(error => {
      output += error.stack;
      child.kill();
    });
    if (typeof message.offline === "boolean") {
      state.unavailable = message.offline;
      child.send({ offline: message.offline });
    }
    if (message.verified) verified = message.verified;
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  assert.equal(code, 0, output);
  assert.equal(verified.length, 11);
  assert.ok(verified.includes("day-seven, two real host seams after reload, no duplicate injection, expired lease"));
  assert.equal(state.requests.filter(request => request.path.endsWith("/bindings")).length, 1);
  assert.equal(state.requests.filter(request => request.path === "/fixture/background").length, 1);
  assert.ok(state.requests.every(request => !JSON.stringify(request).includes("PRIVATE_CHAT") &&
    !JSON.stringify(request).includes("alreadyInjected")));
});
