import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { checkFixedTestSource } from "../scripts/verify-release-inputs.mjs";

test("integration fixture requires an explicit own clean Git root and exact producer revision", t => {
  const temp = realpathSync(tmpdir()), root = realpathSync(mkdtempSync(join(temp, "starry-fixed-source-")));
  t.after(() => { assert.ok(root.startsWith(temp + sep + "starry-fixed-source-")); rmSync(root, { recursive: true, force: true }); });
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet"); mkdirSync(join(root, "bin"));
  const file = join(root, "bin", "serve.dart"); writeFileSync(file, "fixed source\n");
  git("add", "--", "bin/serve.dart"); git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture");
  const revision = git("rev-parse", "HEAD"), required = ["bin/serve.dart"];
  const check = (dir = root, pin = revision, paths = required) => checkFixedTestSource("fixture", dir, pin, paths);
  assert.equal(check(), root); assert.equal(check(root, revision, ["bin"]), root);
  assert.throws(() => checkFixedTestSource("fixture", undefined, revision, required), /explicit absolute/);
  assert.throws(() => check(root, "short"), /explicit 40-hex/);
  assert.throws(() => check(root, "0".repeat(40)), /revision differs/);
  assert.throws(() => check(join(root, "bin")), /Missing repository|worktree/);
  assert.throws(() => check(root, revision, ["../bin"]), /Invalid required producer path/);
  assert.throws(() => check(root, revision, ["missing.dart"]), /missing required producer path/);
  writeFileSync(file, "changed\n"); assert.throws(() => check(), /dirty producer input/); writeFileSync(file, "fixed source\n");
  writeFileSync(join(root, "untracked"), "generated only"); assert.throws(() => check(), /dirty producer input/);
});
