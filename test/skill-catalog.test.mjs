import assert from "node:assert/strict";
import test from "node:test";
import { serveSkillCatalog, listHostSessionSkills } from "../lib/dsh/skill-catalog.js";
import { ROLE_RECORD } from "../lib/dsh/role.js";
import { accountLibrary } from "../lib/dsh/catalog-reader.js";

const role = { version: 2, title: "Ada", assetLocators: [
  accountLibrary("1001") + "#character/11111111-1111-4111-8111-111111111111",
], snapshot: { profileId: "desktop", backendId: "https://api.starry.example",
  accountId: "1001", id: "a".repeat(64) } };
const request = (query = "?session=own-session", method = "GET") =>
  new Request("http://localhost/api/starry.skills" + query, { method });
const invocation = { modelInvocable: true, userInvocable: true };

function fixture(events = [{ type: ROLE_RECORD, data: role }]) {
  const session = { snapshotEvents: () => events };
  return { events, services: {
    findSession: () => session,
    configured: async selected => {
      assert.deepEqual(selected, role);
      return [{ name: "same", description: "Role", source: "role", enabled: true, mounted: false, path: "/role/SKILL.md" }];
    },
    cli: async () => [{ name: "starry-character", description: "CLI", source: "cli",
      enabled: true, mounted: true, path: "/cli/SKILL.md" }],
    host: async () => [{ name: "same", description: "Workspace", source: "project-dsh",
      provider: "filesystem", path: "/project/SKILL.md", invocation },
    { name: "starry-character", description: "CLI", source: "starry-cli",
      provider: "starry-cli", path: "/cli/SKILL.md", invocation }],
  } };
}

test("catalog distinguishes configured cold roles, native winners and shared CLI without chat writes", async () => {
  const { services, events } = fixture();
  const response = await serveSkillCatalog(request(), services);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const result = await response.json();
  assert.equal(result.skills.length, 3);
  assert.equal(result.skills[0].effective, false);
  assert.equal(result.skills[0].shadowedBy.source, "project-dsh");
  assert.equal(result.skills[1].effective, true);
  assert.equal(result.skills[2].source, "workspace");
  assert.equal(result.skills[2].effective, true);
  assert.equal(events.length, 1);
});

test("catalog reports actual mounted role winner and retains the overridden CLI source", async () => {
  const { services } = fixture();
  services.configured = async () => [{ name: "starry-character", description: "Role", source: "role",
    enabled: true, mounted: true, path: "/role/SKILL.md", activation: "always" }];
  services.host = async () => [{ name: "starry-character", description: "Role",
    source: "starry", provider: "starry", path: "/role/SKILL.md", invocation }];
  const result = await (await serveSkillCatalog(request(), services)).json();
  assert.equal(result.skills.length, 2);
  assert.equal(result.skills[0].effective, true);
  assert.equal(result.skills[1].effective, false);
  assert.equal(result.skills[1].shadowedBy.provider, "starry");
});

test("ordinary sessions never load configured role metadata", async () => {
  const { services } = fixture([]);
  services.configured = async () => assert.fail("ordinary session must not guess a role");
  const result = await (await serveSkillCatalog(request(), services)).json();
  assert.equal(result.role, null);
  assert.equal(result.skills.some(item => item.source === "role"), false);
});

test("catalog rejects a changed role during asynchronous listing and corrupt latest records", async () => {
  const { services, events } = fixture();
  services.host = async () => {
    events.push({ type: ROLE_RECORD, data: { ...role, snapshot: { ...role.snapshot, id: "b".repeat(64) } } });
    return [];
  };
  const changed = await serveSkillCatalog(request(), services);
  assert.equal(changed.status, 409);
  assert.match((await changed.json()).message, /已变化/);
  events.push({ type: ROLE_RECORD, data: { version: 1 } });
  services.cli = async () => assert.fail("corrupt role must not fall back to ordinary listing");
  assert.equal((await serveSkillCatalog(request(), services)).status, 409);
});

test("catalog validation runs before lookup, and partial failures remain explicit", async () => {
  const { services } = fixture();
  const forbidden = { ...services, findSession: () => assert.fail("invalid lookup") };
  for (const query of ["", "?session=../other", "?session=" + "a".repeat(129)]) {
    assert.equal((await serveSkillCatalog(request(query), forbidden)).status, 400);
  }
  assert.equal((await serveSkillCatalog(request("?session=own", "POST"), forbidden)).status, 405);
  assert.equal((await serveSkillCatalog(request(), { ...services, findSession: () => undefined })).status, 404);
  services.configured = async () => { throw new Error("local snapshot missing"); };
  services.host = async () => { throw new Error("host unavailable"); };
  const result = await (await serveSkillCatalog(request(), services)).json();
  assert.equal(result.warnings.length, 2);
  assert.equal(result.skills[0].effective, false, "unverified CLI is not reported as callable");
});

test("host directory uses cold preset and live agent scopes, releasing observations and leases on failure", async () => {
  let live, calls = [], released = 0, disposed = 0;
  const signal = new AbortController().signal;
  const standing = {}, agent = {};
  const registry = { list: async options => { calls.push(options); return []; } };
  const services = {
    skills: registry, agents: { get: () => live },
    sessionQuery: { observeSession: async () => ({
      projections: { values: { workingDirectory: "/project", agentPreset: "chosen" } },
      header: { cwd: "/header" }, [Symbol.dispose]() { disposed++; },
    }) },
    workingDirectory: { defaultDirectory: "/default" },
  };
  const presets = {
    acquireScope: async id => {
      assert.equal(id, "chosen");
      return { key: standing, [Symbol.asyncDispose]: async () => { released++; } };
    },
    serviceFor: owner => { assert.equal(owner, agent); return registry; },
  };
  await listHostSessionSkills(services, presets, "cold-session", signal);
  assert.equal(calls[0].scope, standing);
  assert.equal(calls[0].cwd, "/project");
  assert.equal(calls[0].signal, signal);
  assert.equal(released, 1);
  live = agent;
  await listHostSessionSkills(services, presets, "live-session", signal);
  assert.equal(calls[1].scope, agent);
  assert.equal(released, 1, "live composition does not acquire another preset");
  live = undefined;
  registry.list = async () => { throw new Error("list failed"); };
  await assert.rejects(listHostSessionSkills(services, presets, "failed", signal), /list failed/);
  assert.equal(released, 2);
  assert.equal(disposed, 3);
});
