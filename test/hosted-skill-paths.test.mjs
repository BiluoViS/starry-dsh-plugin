import test from "node:test";
import assert from "node:assert/strict";
import { boundSkill, hostedSkillFiles, hostedSkillPaths } from "../lib/dsh/skill-package.js";

const characterId = "00000000-0000-4000-8000-000000000001";
const skillId = "00000000-0000-4000-8000-000000000002";
const bindingId = "00000000-0000-4000-8000-000000000003";
const file = (path, text) => ({ path, content: Buffer.from(text).toString("base64"), media_type: "text/markdown" });
const snapshot = () => ({
  files: [
    file("SKILL.md", "---\nname: role\ndescription: Role\n---\nCARD CORE IN ENTRY"),
    file("core.md", "CARD CORE"), file("behavior.md", "BEHAVIOR"),
    file("branch.md", "LOCKED BRANCH"),
  ],
  eager_paths: ["core.md", "behavior.md"],
  hosted_eager_paths: ["behavior.md"],
  conditional_paths: { ready: { requires_condition: "ready", files: ["branch.md"] } },
});
const bind = (skill_snapshot = snapshot(), config = {}) => boundSkill(bindingId, {
  character_id: characterId, skill_id: skillId, skill_snapshot, ...config,
}, characterId);

test("hosted role exposes incremental files and a scoped entrypoint", () => {
  const binding = bind();
  assert.deepEqual(hostedSkillPaths(binding), ["behavior.md"]);
  const files = hostedSkillFiles(binding);
  assert.deepEqual(files.map(file => file.path), ["SKILL.md", "behavior.md"]);
  assert.doesNotMatch(files.map(file => Buffer.from(file.content, "base64").toString()).join("\n"), /CARD CORE|LOCKED BRANCH/);
});

test("explicit empty list and conditional-only retain no default behavior", () => {
  assert.deepEqual(hostedSkillPaths(bind({ ...snapshot(), hosted_eager_paths: [] })), []);
  const binding = bind(snapshot(), { recommended_config: { load_mode: "conditional_only" } });
  assert.equal(binding.load_mode, "conditional_only");
  assert.deepEqual(hostedSkillFiles(binding).map(file => file.path), ["SKILL.md"]);
});

test("invalid metadata cannot become unrestricted file access", () => {
  assert.throws(() => bind({ ...snapshot(), hosted_eager_paths: null }));
  assert.throws(() => bind({ ...snapshot(), hosted_eager_paths: ["missing.md"] }));
  assert.throws(() => bind({ ...snapshot(), hosted_eager_paths: ["branch.md"] }));
  assert.throws(() => bind(snapshot(), { load_mode: "guess" }));
});

test("authored loading declarations cannot be omitted from the snapshot", () => {
  const skill = snapshot();
  skill.files[0] = file("SKILL.md", "---\nname: role\ndescription: Role\n" +
    'conditional_paths: {"ready":{"requires_condition":"ready","files":["branch.md"]}}\n---\nRole');
  delete skill.hosted_eager_paths;
  delete skill.conditional_paths;
  assert.throws(() => hostedSkillFiles(bind(skill)), /声明/);
});

test("equivalent empty prerequisites and object key order remain valid", () => {
  const skill = snapshot();
  skill.files[0] = file("SKILL.md", "---\nname: role\ndescription: Role\n" +
    'hosted_eager_paths: ["behavior.md"]\n' +
    'conditional_paths: {"ready":{"files":["branch.md"],"requires_conditions":[],"requires_condition":"ready"}}\n---\nRole');
  assert.deepEqual(hostedSkillFiles(bind(skill)).map(file => file.path), ["SKILL.md", "behavior.md"]);
});

test("scoped entrypoint preserves valid spaced frontmatter boundaries", () => {
  for (const newline of ["\n", "\r\n"]) {
    const header = ["", "  ---  ", "name: role", "description: Role",
      "hosted_eager_paths: []", "\t--- \t", ""].join(newline);
    const skill = snapshot();
    skill.hosted_eager_paths = [];
    skill.files[0] = file("SKILL.md", header + "STANDALONE BODY");
    const files = hostedSkillFiles(bind(skill));
    assert.deepEqual(files.map(file => file.path), ["SKILL.md"]);
    assert.equal(Buffer.from(files[0].content, "base64").toString(), header);
  }
});
