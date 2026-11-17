import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

test("fixed role Skills load through the installed DSH parser and scoped native registry", {
  skip: !existsSync("/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"),
  timeout: 30000,
}, async t => {
  const child = spawn("/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
    [new URL("./native-skills-runner.mjs", import.meta.url).pathname], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "pipe"],
    });
  let output = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { output += data; });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  assert.equal(code, 0, output);
  assert.match(output, /verified native DSH/);
});
