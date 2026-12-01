import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeSkills } from "../lib/dsh/native-skills.js";
import { SnapshotCache } from "../lib/dsh/snapshot-cache.js";
import { accountLibrary } from "../lib/dsh/catalog-reader.js";
import { boundSkill } from "../lib/dsh/skill-package.js";
import { publishGraph, selectionRecord } from "./role-fixtures.mjs";

const host = "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/";
const { Context } = await import(host + "cordis/lib/index.js");
const { SkillRegistry, renderSkillContent } = await import(host + "dsh-skill/lib/index.js");
const root = new Context();
const scratch = await mkdtemp(join(tmpdir(), "starry-native-skills-"));
const char = "30000000-0000-4000-8000-000000000001";
const locator = accountLibrary("1001") + "#character/" + char;
const agent = { id: "character-session" }, other = { id: "ordinary-session" }, second = { id: "second-character" };
const selected = new Map();
const controller = new AbortController();
let checks = 0, permitted = true, valid = true;
const file = (path, text) => ({ path, media_type: "text/markdown", content: Buffer.from(text).toString("base64") });
const graph = {
  payload: { schemaVersion: 1, accountId: "1001", assets: [{ locator, content: { id: char, name: "Character" } }] },
  assetLocators: [locator], versions: { [locator]: "1" }, bindings: [],
  accessResources: [{ type: "character", id: char }],
  skills: ["always", "on_demand", "manual"].map((activation, index) => boundSkill(
    `30000000-0000-4000-8000-00000000000${index + 2}`,
    { character_id: char, skill_id: `30000000-0000-4000-8000-00000000001${index}`,
      activation, enabled: true, skill_snapshot: { display_name: activation,
        files: [file("SKILL.md", `---\nname: test-${activation.replace("_", "-")}\ndescription: >-\n  Native YAML folded description\nmetadata:\n  unknown: retained\n---\nBODY_${activation}`),
          file("references/detail.md", "REFERENCE_FIXED_BYTES"), file("references/eager.md", "EAGER_BODY")],
        eager_paths: ["references/eager.md"], required_tools: [] } }, char)),
};
const cache = new SnapshotCache(scratch, { profileId: "native", backendId: "https://fixture", accountId: "1001" });
try {
  await root.plugin(SkillRegistry);
  const snapshot = await publishGraph(cache, graph, controller.signal);
  const role = selectionRecord({ ...snapshot, characterId: char, characterVersion: "1" });
  const step = { graph, role, authorization: { accountId: "1001", signal: controller.signal } };
  const runtime = {
    auth: { invalidationSignal: controller.signal },
    skillDirectory: (_, id) => cache.skillDirectory(snapshot, id),
    beginStep: async () => { checks++; if (!valid) throw new Error("revoked"); await cache.load(snapshot); return step; },
    assertStep: step => step.authorization.signal.throwIfAborted(),
    configuredGraph: async () => await cache.load(snapshot),
    configuredSkillDirectory: (_, id) => cache.skillDirectory(snapshot, id),
  };
  selected.set(agent, role);
  let bridge;
  const plugin = await root.plugin({ inject: ["skills"], apply(ctx) {
    bridge = new NativeSkills(ctx, specifier => import(host + specifier.split("/")[1] + "/lib/index.js"),
      name => (name === "skill" || name === "starry_cli") && permitted, agent => selected.get(agent) ?? null);
  } });
  await bridge.mount(agent, step, runtime);
  assert.equal((await root.skills.list()).length, 0, "no global registration");
  assert.equal((await root.skills.list({ scope: other })).length, 0, "ordinary sessions cannot see role skills");
  const catalog = await root.skills.list({ scope: agent });
  assert.equal(catalog.length, 3);
  assert.equal(catalog.find(item => item.name === "test-manual").invocation.modelInvocable, false);
  assert.equal(catalog.find(item => item.name === "test-manual").invocation.userInvocable, true);
  const loaded = await root.skills.get("test-on-demand", { scope: agent });
  assert.match(loaded.content, /BODY_on_demand/);
  assert.match(loaded.content, /EAGER_BODY/);
  assert.doesNotMatch(loaded.content, /REFERENCE_FIXED_BYTES/, "non-eager resource is not injected");
  assert.equal(await readFile(join(loaded.resourceBase.path, "references/detail.md"), "utf8"), "REFERENCE_FIXED_BYTES");
  assert.match(renderSkillContent(loaded), /Base directory for this skill/);
  assert.equal(loaded.metadata.unknown, "retained", "DSH's YAML parser preserves unknown metadata");
  assert.match((await bridge.renderAlways(agent))[0].text, /BODY_always/);
  const cold = await bridge.configuredRole(role, runtime);
  assert.equal(cold.length, 3);
  assert.equal(cold.every(item => !item.mounted), true, "cold metadata never activates an agent");
  const mountedRows = await bridge.configuredRole(role, runtime, agent);
  assert.equal(mountedRows.every(item => item.mounted), true, JSON.stringify({ mountedRows, loadedPath: loaded.path }));
  assert.equal(checks > 0, true, "provider loading revalidates grants and bytes");
  valid = false;
  const beforeRevoked = checks;
  assert.equal(await root.skills.get("test-on-demand", { scope: agent }), undefined,
    "revocation removes the candidate before get can expose content");
  assert.equal(checks > beforeRevoked, true, "catalog cache cannot bypass a fresh rights check");
  valid = true;
  const cliRoot = join(scratch, "cli");
  for (const name of ["starry-character", "starry-worldbook", "starry-assets", "starry-community"]) {
    await mkdir(join(cliRoot, name, "references"), { recursive: true });
    await writeFile(join(cliRoot, name, "SKILL.md"), `---\nname: ${name}\ndescription: Shared CLI\n---\nCLI_BODY`);
    await writeFile(join(cliRoot, name, "references", "detail.md"), "CLI_REFERENCE");
  }
  await bridge.registerCli(join(cliRoot, "starry-cli"));
  const globalPlugin = await root.plugin({ inject: ["skills"], apply(ctx) {
    ctx.skills.register({ name: "test-manual", description: "Shared", source: "runtime", content: "GENERAL_BODY" });
    ctx.skills.registerProvider(() => ({
      name: "workspace-fixture",
      list: async options => options.cwd === "/fixture/workspace" ? [{
        name: "workspace-only", description: "Workspace", source: "project-dsh",
        rank: 100, provider: "workspace-fixture", locator: "workspace",
      }] : [],
      get: async () => ({ name: "workspace-only", description: "Workspace",
        source: "project-dsh", provider: "workspace-fixture", content: "WORKSPACE_BODY",
        invocation: { modelInvocable: true, userInvocable: true } }),
    }));
  } });
  const graphTwo = structuredClone(graph);
  graphTwo.skills[0].skill_snapshot.files[0] = file("SKILL.md",
    "---\nname: test-always\ndescription: Second character\n---\nSECOND_CHARACTER_BODY");
  const snapshotTwo = await publishGraph(cache, graphTwo, controller.signal);
  const roleTwo = { ...role, snapshot: snapshotTwo, titleAtSelection: "Same display name, separate snapshot" };
  const stepTwo = { ...step, role: roleTwo, graph: graphTwo };
  selected.set(second, roleTwo);
  const runtimeTwo = { ...runtime, skillDirectory: (_, id) => cache.skillDirectory(snapshotTwo, id),
    beginStep: async () => stepTwo };
  await bridge.mount(second, stepTwo, runtimeTwo);
  assert.match((await root.skills.get("test-always", { scope: second })).content, /SECOND_CHARACTER_BODY/);
  assert.doesNotMatch((await root.skills.get("test-always", { scope: agent })).content, /SECOND_CHARACTER_BODY/);
  const hostedAgent = { id: "hosted-role" };
  const hostedGraph = structuredClone(graph);
  hostedGraph.skills = [hostedGraph.skills[0]];
  const hostedSnapshot = hostedGraph.skills[0].skill_snapshot;
  hostedSnapshot.hosted_eager_paths = ["references/eager.md"];
  hostedSnapshot.conditional_paths = {
    ready: { requires_condition: "ready", files: ["references/locked.md"] },
  };
  hostedSnapshot.files.push(file("references/locked.md", "LOCKED_BRANCH"));
  const hostedRef = await publishGraph(cache, hostedGraph, controller.signal);
  const hostedRole = { ...role, snapshot: hostedRef };
  const hostedStep = { ...step, role: hostedRole, graph: hostedGraph };
  selected.set(hostedAgent, hostedRole);
  const hostedRuntime = { ...runtime,
    skillDirectory: (_, id) => cache.skillDirectory(hostedRef, id),
    beginStep: async () => { await cache.load(hostedRef); return hostedStep; },
  };
  await bridge.mount(hostedAgent, hostedStep, hostedRuntime);
  const hostedDefinition = await root.skills.get("test-always", { scope: hostedAgent });
  assert.match(hostedDefinition.content, /EAGER_BODY/);
  assert.doesNotMatch(hostedDefinition.content, /BODY_always|LOCKED_BRANCH|REFERENCE_FIXED_BYTES/);
  await assert.rejects(readFile(join(hostedDefinition.resourceBase.path, "references/locked.md")), { code: "ENOENT" });
  await assert.rejects(readFile(join(hostedDefinition.resourceBase.path, "references/detail.md")), { code: "ENOENT" });
  await bridge.remove(hostedAgent);
  assert.match((await root.skills.get("test-manual", { scope: agent })).content, /BODY_manual/);
  assert.equal((await root.skills.get("test-manual", { scope: other })).content, "GENERAL_BODY");
  assert.equal(await root.skills.get("workspace-only", { scope: agent }), undefined);
  assert.equal((await root.skills.get("workspace-only", { scope: agent, cwd: "/fixture/workspace" })).content, "WORKSPACE_BODY");
  for (const owner of [agent, second, other]) {
    const cli = await root.skills.get("starry-character", { scope: owner });
    assert.match(cli.content, /必须通过 starry_cli/);
    assert.match(cli.content, /不得从角色名称或角色记录推断 CLI 身份/);
    assert.equal(await readFile(join(cli.resourceBase.path, "references/detail.md"), "utf8"), "CLI_REFERENCE");
  }
  selected.set(agent, roleTwo);
  assert.equal(await root.skills.get("test-on-demand", { scope: agent }), undefined,
    "a replaced durable selection cannot retain the old role's skill");
  await assert.rejects(bridge.renderAlways(agent), /会话角色已变化/);
  selected.set(agent, role);
  permitted = false;
  assert.equal(await root.skills.get("starry-character", { scope: agent }), undefined,
    "tool revocation removes shared CLI candidates");
  assert.equal(await root.skills.get("test-on-demand", { scope: agent }), undefined,
    "missing native skill tool removes the role's on-demand candidate");
  assert.equal((await root.skills.list({ scope: agent })).some(item => item.name === "test-on-demand"), false);
  permitted = true;
  controller.abort();
  await bridge.remove(agent);
  assert.equal((await root.skills.list({ scope: agent })).some(item => item.source === "starry"), false);
  await bridge.dispose();
  assert.equal(await root.skills.get("starry-character", { scope: other }), undefined);
  await globalPlugin.dispose();
  await plugin.dispose();
  const missingController = new AbortController();
  step.authorization.signal = missingController.signal;
  runtime.auth.invalidationSignal = missingController.signal;
  permitted = false;
  await root.plugin({ inject: ["skills"], apply(ctx) {
    bridge = new NativeSkills(ctx, specifier => import(host + specifier.split("/")[1] + "/lib/index.js"), () => false);
  } });
  const optional = await bridge.stage(other, step, runtime);
  assert.deepEqual(optional.unavailable.map(item => item.id), [graph.skills[1].id]);
  await optional.dispose();
  await bridge.mount(other, step, runtime);
  assert.deepEqual((await root.skills.list({ scope: other })).map(item => item.name).sort(), ["test-always", "test-manual"]);
  const required = structuredClone(graph);
  required.skills[1].required = true;
  const blocked = { ...step, graph: required };
  await assert.rejects(bridge.stage(agent, blocked, runtime), /必要 Skill.*未提供的工具：skill/);
  assert.equal((await root.skills.list({ scope: agent })).length, 0, "failed preparation publishes no partial skills");
  await bridge.dispose();
  console.log("verified native DSH SkillRegistry, YAML parser, scopes, activation, eager files, grants and cleanup");
} finally {
  await root.fiber.dispose();
  await rm(scratch, { recursive: true, force: true });
}
