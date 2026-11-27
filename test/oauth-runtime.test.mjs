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
import { RoleBackgroundCache } from "../lib/dsh/background-cache.js";
import { serveRoleBackground } from "../lib/dsh/role-background.js";
import { ROLE_RECORD } from "../lib/dsh/role.js";
import { archiveBytes } from "./role-fixtures.mjs";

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
    ...input, graph: { manifestDigest: input.snapshot },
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
    requests: [], tokens: [], pkce: null, refreshes: 0, revoked: false, access: true, version: "6", grantVersion: 1,
    snapshots: new Map() };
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
        if (state.refreshError) {
          res.statusCode = 400;
          return json({ error: state.refreshError });
        }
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
    if (req.method === "POST" && url.pathname.endsWith("/role-snapshots")) {
      const { characterId, worldbookIds, expectedVersions } = JSON.parse(raw);
      assert.equal(characterId, cardId);
      const current = { [`character/${cardId}`]: "5", [`worldbook/${bookId}`]: state.version };
      if (expectedVersions.some(item => current[`${item.type}/${item.id}`] !== item.version)) {
        res.statusCode = 409;
        return json({ success: false, error: { code: "content_changed" } });
      }
      const binding = { id: bindingId, character_id: cardId, worldbook_id: bookId, enabled: true, reference_type: "embedded" };
      const bytes = archiveBytes({
        backendId: state.origin, accountId: state.account, title: "Ada", worldbookIds, bindings: [binding],
        background: { hash: createHash("sha256").update(backgroundPNG).digest("hex"), assetId: "media-item" },
        assets: [{ type: "character", id: cardId, version: "5", content: {
          id: cardId, name: "Ada", description: "PERSONA_LOCAL_ONLY", bindings: [binding],
        } }, { type: "worldbook", id: bookId, version: state.version, content: { id: bookId, name: "World",
          entries: [{ id: entryId, worldbook_id: bookId, entry_uid: "star",
            content: "WORLD_LOCAL_ONLY", keys: ["星河"], use_probability: false, position: "at_depth", role: 2, depth: 1 },
          ...(state.desktopOffline ? [{ id: offlineEntryId, worldbook_id: bookId, entry_uid: "day-seven",
            content: "WORLD_NEW_ON_SECOND_TURN", keys: ["黄昏"], use_probability: false, position: "at_depth", role: 2, depth: 0 },
          { worldbook_id: bookId, entry_uid: "system-before", content: "WORLD_SYSTEM_BEFORE", keys: ["prior-history-key"], use_probability: false },
          { worldbook_id: bookId, entry_uid: "system-after", content: "WORLD_SYSTEM_AFTER", keys: ["prior-history-key"], use_probability: false, position: "after_char" },
          { worldbook_id: bookId, entry_uid: "assistant", content: "WORLD_UNSUPPORTED_ASSISTANT", keys: ["prior-history-key"],
            use_probability: false, position: "at_depth", role: 1, depth: 0 },
          { worldbook_id: bookId, entry_uid: "negative", content: "WORLD_INVALID_DEPTH", keys: ["prior-history-key"],
            use_probability: false, position: "at_depth", role: 2, depth: -1 },
          { worldbook_id: bookId, entry_uid: "synthetic", content: "WORLD_WRONG_SYNTHETIC", keys: ["injected-only-key"], use_probability: false }] : [])],
        } }],
        skills: [{ id: skillBindingId, character_id: cardId, skill_id: skillId, enabled: true,
          recommended_config: { activation: "always" },
          skill_snapshot: { display_name: "Native test", files: [{ path: "SKILL.md", media_type: "text/markdown",
            content: Buffer.from("---\nname: native-test\ndescription: Native test skill\n---\n" +
              (state.desktopOffline && state.version === "7" ? "SKILL_FIXED_CUTOVER" : "SKILL_FIXED_LOCAL_ONLY")).toString("base64"),
          }] },
        }],
      });
      const summary = { id: bytes.id, characterId: cardId, characterVersion: "5", title: "Ada",
        createdAt: new Date(state.now?.() ?? Date.now()).toISOString() };
      state.snapshots.set(bytes.id, { ...bytes, summary });
      return envelope(summary);
    }
    if (req.method === "POST" && url.pathname.endsWith("/role-snapshot-use")) {
      const snapshot = state.snapshots.get(JSON.parse(raw).snapshot);
      if (!state.access || state.useDenied || !snapshot) {
        res.statusCode = snapshot ? 403 : 404;
        return json({ success: false, error: { code: snapshot ? "permission_denied" : "not_found" } });
      }
      return envelope(snapshot.summary);
    }
    if (req.method === "GET" && url.pathname.endsWith(`/characters/${cardId}/role-snapshots`)) {
      if (!state.access) { res.statusCode = 403; return json({ success: false }); }
      return envelope({ items: [...state.snapshots.values()].map(item => item.summary),
        page: { hasMore: false, nextCursor: "" } });
    }
    const chunk = /\/role-snapshots\/([a-f0-9]{64})$/.exec(url.pathname);
    if (chunk) {
      const snapshot = state.snapshots.get(chunk[1]);
      if (!snapshot || !state.access) {
        res.statusCode = snapshot ? 403 : 404;
        return json({ success: false });
      }
      const offset = Number(url.searchParams.get("offset"));
      return envelope({ id: snapshot.id, total: snapshot.bytes.length, offset,
        bytes: snapshot.bytes.subarray(offset, offset + (512 << 10)).toString("base64") });
    }
    if (/\/role-snapshots\/[a-f0-9]{64}\/background$/.test(url.pathname)) {
      return envelope({ role: "background", hash: createHash("sha256").update(backgroundPNG).digest("hex"),
        href: state.origin + "/fixture/background" });
    }
    if (url.pathname.endsWith(`/characters/${cardId}/media/cover`)) {
      return envelope({ role: "cover", hash: createHash("sha256").update(backgroundPNG).digest("hex"),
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
    if (url.pathname.endsWith("/characters/" + cardId)) return envelope({
      ...content(cardId, { name: "Ada", description: "PERSONA_LOCAL_ONLY" }, "5"),
      title: state.version === "7" ? "改名后的源角色" : "Ada",
    });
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

test("only an invalid refresh grant asks for consent and lets the same role request complete", async t => {
  const state = await fixture(t), credentials = memoryCredentials();
  const root = await mkdtemp(join(tmpdir(), "starry-refresh-consent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const commands = new RoleCommands(root, "desktop", credentials, "starry-dsh", async (_, type, data) => {
    events.push({ type, data });
  });
  t.after(() => commands.dispose());
  const { auth } = commands.runtime(state.origin);
  await auth.authorize(state.open, "1001");
  for (const [ref, raw] of credentials.values) {
    if (raw.startsWith("{")) credentials.values.set(ref, JSON.stringify({ ...JSON.parse(raw), expiresAt: 0 }));
  }
  const agent = { id: "test-session", session: { snapshotEvents: () => events } };
  const role = { version: 2, title: "Refresh recovery", backendId: state.origin, accountId: "1001",
    assetLocators: [card], expectedVersions: {} };
  const requestId = "refresh-consent";
  const signal = new AbortController().signal;

  state.refreshError = "invalid_request";
  await assert.rejects(commands.prepare(role, requestId, signal, (_, url) => assert.equal(url, undefined)), /Starry API 400/);
  assert.equal(events.length, 0);

  state.refreshError = "invalid_grant";
  let markOpened;
  const opened = new Promise(resolve => { markOpened = resolve; });
  const task = commands.prepare(role, requestId, signal, (_, url) => { if (url) markOpened(url); });
  const url = await Promise.race([opened, task.then(() => assert.fail("expected consent"))]);
  await state.open(url);
  await commands.applySelection(agent, await task, signal, () => undefined);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "plugin:starry/role");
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
  const downloads = () => state.requests.filter(req => /\/role-snapshots\/[a-f0-9]{64}$/.test(req.path)).length;
  assert.equal(downloads(), 1);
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
  const known = await runtime.resolve(frozen, { probe: "星河", alreadyInjectedContent: [] });
  const entry = known.entries[0];
  assert.ok(entry.contentDigest);
  for (const digest of [entry.contentDigest, null]) {
    const once = await runtime.resolve(frozen, { probe: "星河",
      alreadyInjectedContent: [JSON.stringify([entry.book, String(entry.uid), digest])] });
    assert.deepEqual(once.entries, []);
  }
  assert.equal(state.requests.length, before, "both core resolves are local, without repeated auth or payload reads");
  const restarted = new LocalRoleRuntime(root, auth);
  t.after(() => restarted.dispose());
  assert.match((await restarted.resolve(await restarted.beginStep(role), {})).card.systemText, /PERSONA_LOCAL_ONLY/);
  assert.deepEqual((await runtime.prepare(selection)).snapshot, role.snapshot);
  assert.equal(downloads(), 1, "cache reuse does not re-download the archive");
  await writeFile(join(new SnapshotCache(root, role.snapshot).directory, "snapshots", role.snapshot.id, "package.json"), "{}");
  await runtime.beginStep(role);
  const repaired = await runtime.prepare(selection);
  assert.match((await runtime.resolve(await runtime.beginStep(repaired), {})).card.systemText, /PERSONA_LOCAL_ONLY/);
  assert.equal(downloads(), 2, "corruption requires a complete authenticated re-download");
  assert.ok(state.requests.every(req => !JSON.stringify(req).includes("PRIVATE_CHAT") && !JSON.stringify(req).includes("alreadyInjected")));
  state.version = "7";
  const edited = await runtime.prepare(selection);
  assert.notEqual(edited.snapshot.id, role.snapshot.id);
  assert.equal((await runtime.beginStep(role)).role.snapshot.id, role.snapshot.id);
  state.version = "6";
  state.access = false;
  await assert.rejects(runtime.beginStep(role), /资源读取或使用权限不足/);
  state.access = true;
  auth.invalidate();
  await assert.rejects(runtime.resolve(frozen, {}), /状态已变化/);
  await runtime.disconnect("1001");
  await assert.rejects(runtime.beginStep(role), /停用/);
  await assert.rejects(runtime.configuredGraph(role), /停用/);
});

test("cancelled role authorization clears the pending grant before a later preparation", async t => {
  const state = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "starry-cancel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const commands = new RoleCommands(root, "desktop", memoryCredentials(), "starry-dsh", async () => {
    assert.fail("cancelled request must not write a session record");
  });
  t.after(() => commands.dispose());
  let opened;
  const ready = new Promise(resolve => { opened = resolve; });
  const role = { version: 2, title: "Ada", backendId: state.origin, accountId: "1001", assetLocators: [card], expectedVersions: {} };
  const controller = new AbortController();
  const preparing = commands.prepare(role, "cancel-request", controller.signal, (_, url) => { if (url) opened(url); });
  const rejected = assert.rejects(preparing, /授权取消或超时/);
  assert.ok(await Promise.race([ready, preparing]));
  controller.abort();
  await rejected;
  await assert.rejects(commands.runtime(state.origin).auth.operation("1001"), /请先为当前账号授权/);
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
  await runtime.beginStep(role);
  assert.equal(clear.mock.callCount(), 3);
  const fresh = await runtime.prepare(selection);
  assert.match((await runtime.resolve(await runtime.beginStep(fresh), {})).card.systemText, /PERSONA_LOCAL_ONLY/);
  assert.equal(state.requests.filter(req => /\/role-snapshots\/[a-f0-9]{64}$/.test(req.path)).length, 2);
});

test("version listing preserves the authorization failure and can resume after consent", async t => {
  const state = await fixture(t), credentials = memoryCredentials();
  const root = await mkdtemp(join(tmpdir(), "starry-version-consent-"));
  const runtime = new LocalRoleRuntime(root, new PluginOAuth("desktop", state.origin, credentials));
  t.after(async () => { runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  const selection = { version: 2, title: "Ada", backendId: state.origin,
    accountId: "1001", assetLocators: [card], expectedVersions: {} };
  const list = () => runtime.listVersions(selection, "", new AbortController().signal);
  const initialGeneration = runtime.auth.generation;
  await assert.rejects(list(), /请先为当前账号授权 DSH 插件/);
  assert.ok(runtime.auth.generation > initialGeneration, "failed grants still invalidate frozen work");
  await runtime.auth.authorize(state.open, "1001");
  await runtime.prepare(selection);
  assert.equal((await list()).mode, "online");
  for (const [ref, value] of credentials.values) {
    if (!value.startsWith("{")) continue;
    const token = JSON.parse(value);
    token.expiresAt = 0;
    credentials.values.set(ref, JSON.stringify(token));
  }
  state.refreshError = "invalid_grant";
  await assert.rejects(list(), /重新授权/);
  state.refreshError = undefined;
  await runtime.auth.authorize(state.open, "1001");
  assert.equal((await list()).items.length, 1);
  state.revoked = true;
  await assert.rejects(list(), /Starry API 401/);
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
  const selection = { version: 2, title: "Ada", backendId: state.origin,
    accountId: "1001", assetLocators: [card], expectedVersions: {} };
  const role = await runtime.prepare(selection);
  const requests = () => state.requests.filter(req => req.path.endsWith("/role-offline-lease")).length;
  await runtime.beginStep(role, true);
  assert.equal(requests(), 1);
  now += day - 1000;
  await runtime.beginStep(role);
  assert.equal(requests(), 1, "a healthy step does not renew before the daily interval");
  now += 1000;
  await runtime.beginStep(role);
  assert.equal(requests(), 2);
  state.version = "99";
  const unleased = await runtime.prepare(selection);
  assert.notEqual(unleased.snapshot.id, role.snapshot.id);
  const online = await runtime.listVersions(selection, "", new AbortController().signal);
  assert.equal(online.mode, "online");
  assert.equal(online.sourceVersion, "5");
  assert.equal(online.items.length, 2);
  assert.ok(online.items.every(item => item.cached));
  state.access = false;
  await assert.rejects(runtime.listVersions(selection, "", new AbortController().signal), /403/);
  state.access = true;
  runtime.dispose();

  state.unavailable = true;
  const restarted = reopen();
  t.after(() => restarted.dispose());
  now += 7 * day;
  const offline = await restarted.listVersions(selection, "", new AbortController().signal);
  assert.equal(offline.mode, "offline");
  assert.equal(offline.sourceVersion, undefined, "cache age cannot identify the current source");
  assert.deepEqual(offline.items.map(item => [item.id, item.offlineUntil]), [[role.snapshot.id, now + day]]);
  assert.equal((await restarted.prepare({ ...selection, snapshotId: role.snapshot.id })).snapshot.id, role.snapshot.id);
  await assert.rejects(restarted.prepare(selection), /503/);
  const first = await restarted.beginStep(role);
  assert.equal(first.offlineUntil, now + day);
  const cardPlan = await restarted.resolve(first, { model: "test-model" });
  assert.match(cardPlan.card.systemText, /PERSONA_LOCAL_ONLY/);
  const second = await restarted.beginStep(role);
  const worldPlan = await restarted.resolve(second, { model: "test-model", probe: "星河" });
  assert.ok(worldPlan.entries.some(entry => JSON.stringify(entry).includes("WORLD_LOCAL_ONLY")));
  assert.equal(await restarted.beginStep(role, true).then(() => true, () => false), false, "cannot commit a new role offline");
  now += day;
  assert.deepEqual((await restarted.listVersions(selection, "", new AbortController().signal)).items, []);
  await assert.rejects(restarted.beginStep(role), /离线授权已到期/);
  await assert.rejects(restarted.resolve(second, { model: "test-model" }), /离线授权已到期/);
});

test("proxy connection failure preserves the offline lease across restart, but API denial still revokes it", async t => {
  const state = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "starry-offline-proxy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credentials = memoryCredentials();
  let mode = "";
  const fetcher = (url, init) => {
    if (mode === "proxy") return Promise.reject(new TypeError("fetch failed", { cause: { code: "UND_ERR_PRX_CONN" } }));
    if (mode === "proxy-rejected") {
      const cause = Object.assign(new DOMException("Request was cancelled.", "Error"), {
        cause: Object.assign(new Error("Proxy response (502) !== 200 when HTTP Tunneling"), { code: "UND_ERR_ABORTED" }),
      });
      return Promise.reject(new TypeError("fetch failed", { cause }));
    }
    if (mode === "denied") return Promise.resolve(new Response("denied", { status: 403 }));
    return fetch(url, init);
  };
  const reopen = () => new LocalRoleRuntime(root, new PluginOAuth("desktop", state.origin, credentials, "starry-dsh", fetcher));
  const runtime = reopen();
  await runtime.auth.authorize(state.open, "1001");
  const role = await runtime.prepare({ version: 2, title: "Ada", backendId: state.origin,
    accountId: "1001", assetLocators: [card], expectedVersions: {} });
  await runtime.beginStep(role, true);
  mode = "proxy";
  assert.ok((await runtime.beginStep(role)).offlineUntil);
  assert.equal(runtime.roleAvailability(role).state, "offline");
  runtime.dispose();
  const restarted = reopen();
  t.after(() => restarted.dispose());
  assert.ok((await restarted.beginStep(role)).offlineUntil);
  mode = "proxy-rejected";
  assert.match((await restarted.resolve(await restarted.beginStep(role), {})).card.systemText, /PERSONA_LOCAL_ONLY/);
  assert.ok(await new SnapshotCache(root, role.snapshot).readLease(role.snapshot));
  mode = "denied";
  await assert.rejects(restarted.beginStep(role), /Starry API 403/);
  assert.equal(await new SnapshotCache(root, role.snapshot).readLease(role.snapshot), undefined);
  mode = "proxy";
  await assert.rejects(restarted.beginStep(role), /连接 Starry 服务失败/);
});

test("edits preserve the old lease, but permission denial removes it before outage or restart", async t => {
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
  const cache = new SnapshotCache(root, role.snapshot);
  state.unavailable = true;
  const stillValid = await runtime.beginStep(role);
  state.unavailable = false;
  state.version = "7";
  await runtime.beginStep(role);
  runtime.assertStep(stillValid);
  state.access = false;
  await assert.rejects(runtime.beginStep(role), /权限不足/);
  assert.throws(() => runtime.assertStep(stillValid), /权限不足/);
  assert.equal(await cache.readLease(role.snapshot), undefined);
  assert.ok(await cache.find(role.snapshot.id), "a resource denial removes the lease without evicting the immutable package");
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
  state.useDenied = true;
  await assert.rejects(runtime.beginStep(role), /权限不足/);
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
  const role = { ...await runtime.prepare(selection), operationId: "background-recovery" };
  const frozen = await runtime.beginStep(role);
  const cache = new SnapshotCache(root, role.snapshot);
  const backgrounds = new RoleBackgroundCache(root, role.snapshot.profileId);
  const backgroundHash = createHash("sha256").update(backgroundPNG).digest("hex");
  await backgrounds.store(role, backgroundPNG, backgroundHash,
    new AbortController().signal, backgrounds.generation(role));
  const session = { snapshotEvents: () => [{ type: ROLE_RECORD, data: role }] };
  const local = new Request("http://localhost/api/starry.role-background?session=role&cache=1");
  const noNetwork = () => assert.fail("Restoring a downloaded background must not request authorization or media");
  const restoreBackground = async () => {
    const restarted = new RoleBackgroundCache(root, role.snapshot.profileId);
    const pinnedHash = async selected => (await runtime.configuredGraph(selected)).backgroundHash;
    const response = await serveRoleBackground(local, () => session, restarted, noNetwork, pinnedHash, noNetwork);
    assert.equal(response.status, 200, "background survives cleared role content in a new cache instance");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), backgroundPNG);
    const conditional = new Request(local.url, { headers: { "if-none-match": `"${backgroundHash}"` } });
    const unchanged = await serveRoleBackground(conditional, () => session, restarted, noNetwork, pinnedHash, noNetwork);
    assert.equal(unchanged.status, 304);
  };
  state.grantVersion++;
  await assert.rejects(runtime.beginStep(role), /授权范围/);
  await runtime.cleanup;
  await assert.rejects(access(cache.directory), { code: "ENOENT" });
  await restoreBackground();
  await assert.rejects(runtime.resolve(frozen, {}), /状态已变化/);
  await runtime.prepare(selection);
  state.revoked = true;
  await assert.rejects(runtime.beginStep(role), /401/);
  await runtime.cleanup;
  await assert.rejects(access(cache.directory), { code: "ENOENT" });
  await restoreBackground();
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

const desktopElectron = "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness";
async function runDesktopRoleFixture(t, state, ...args) {
  const child = spawn(desktopElectron,
    [new URL("./desktop-role-runner.mjs", import.meta.url).pathname, state.origin, "skills", ...args], {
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
    if (message.version) { state.version = message.version; child.send({ version: message.version }); }
    if (message.verified) verified = message.verified;
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exit = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  return { ...exit, output, verified };
}

test("installed desktop runs the owner route with native session services and local seams", {
  skip: !existsSync(desktopElectron), timeout: 45000,
}, async t => {
  const state = await fixture(t);
  state.desktopOffline = true;
  const { code, output, verified } = await runDesktopRoleFixture(t, state);
  assert.equal(code, 0, output);
  assert.ok(verified.includes("native settings redact, retain and reset the saved Key"));
  assert.ok(verified.includes("native surface replacement does not leak into Dart preset variables"));
  assert.ok(verified.includes("source cover is authorized and separate from session selection"));
  assert.ok(verified.includes("native fork preserves the history, workspace and snapshot at its cut"));
  assert.ok(verified.includes("native preview, durable cutover, preserved config and updated Skill"));
  assert.ok(verified.includes("day-seven, two real host seams after reload, no duplicate injection, expired lease"));
  assert.equal(state.requests.filter(req => /\/role-snapshots\/[a-f0-9]{64}$/.test(req.path)).length, 2);
  assert.equal(state.requests.filter(request => request.path === "/fixture/background").length, 3);
  assert.ok(state.requests.every(request => !/PRIVATE_CHAT|prior-history-key|alreadyInjected/.test(JSON.stringify(request))));
});

test("installed desktop recovers a role cutover after process death between log and journal commits", {
  skip: !existsSync(desktopElectron), timeout: 45000,
}, async t => {
  const state = await fixture(t);
  state.desktopOffline = true;
  const scratch = await mkdtemp(join(tmpdir(), "starry-desktop-crash-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const stopped = await runDesktopRoleFixture(t, state, "crash", scratch);
  assert.equal(stopped.signal, "SIGKILL", stopped.output);
  const resumed = await runDesktopRoleFixture(t, state, "resume", scratch);
  assert.equal(resumed.code, 0, resumed.output);
  assert.deepEqual(resumed.verified, ["cold boot completes persisted selection once and restores the matching Skill"]);
});
