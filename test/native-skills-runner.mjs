import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeSkills } from "../lib/dsh/native-skills.js";
import { SnapshotCache } from "../lib/dsh/snapshot-cache.js";
import { accountLibrary } from "../lib/dsh/catalog-reader.js";
import { boundSkill } from "../lib/dsh/skill-package.js";

const host = "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/";
const { Context } = await import(host + "cordis/lib/index.js");
const { SkillRegistry, renderSkillContent } = await import(host + "dsh-skill/lib/index.js");
const root = new Context();
const scratch = await mkdtemp(join(tmpdir(), "starry-native-skills-"));
const char = "30000000-0000-4000-8000-000000000001";
const locator = accountLibrary("1001") + "#character/" + char;
const agent = { id: "character-session" }, other = { id: "ordinary-session" };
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
  const snapshot = await cache.publish(graph, controller.signal);
  const role = { version: 2, snapshot, assetLocators: [locator], title: "Character" };
  const step = { graph, role, authorization: { accountId: "1001", signal: controller.signal } };
  const runtime = {
    auth: { invalidationSignal: controller.signal },
    skillDirectory: (_, id) => cache.skillDirectory(snapshot, id),
    beginStep: async () => { checks++; if (!valid) throw new Error("revoked"); await cache.load(snapshot); return step; },
  };
  let bridge;
  const plugin = await root.plugin({ inject: ["skills"], apply(ctx) {
    bridge = new NativeSkills(ctx, specifier => import(host + specifier.split("/")[1] + "/lib/index.js"),
      name => name === "skill" && permitted);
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
  assert.equal(checks > 0, true, "provider loading revalidates grants and bytes");
  valid = false;
  await assert.rejects(root.skills.get("test-on-demand", { scope: agent }), /revoked/);
  valid = true;
  controller.abort();
  await bridge.remove(agent);
  assert.equal((await root.skills.list({ scope: agent })).length, 0);
  await bridge.dispose();
  await plugin.dispose();
  const missingController = new AbortController();
  step.authorization.signal = missingController.signal;
  runtime.auth.invalidationSignal = missingController.signal;
  permitted = false;
  await root.plugin({ inject: ["skills"], apply(ctx) {
    bridge = new NativeSkills(ctx, specifier => import(host + specifier.split("/")[1] + "/lib/index.js"), () => false);
  } });
  await assert.rejects(bridge.mount(other, step, runtime), /未提供的工具：skill/);
  assert.equal((await root.skills.list({ scope: other })).length, 0, "failed preparation publishes no partial skills");
  await bridge.dispose();
  console.log("verified native DSH SkillRegistry, YAML parser, scopes, activation, eager files, grants and cleanup");
} finally {
  await root.fiber.dispose();
  await rm(scratch, { recursive: true, force: true });
}
