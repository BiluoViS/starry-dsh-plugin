import assert from "node:assert/strict";
import test from "node:test";
import { RoleCommands } from "../lib/dsh/role-commands.js";

test("manual role command misuse gives guidance without creating a preparation task", async t => {
  const commands = new RoleCommands("", "desktop", {}, "starry-dsh", async () => {
    assert.fail("invalid input must not write a role record");
  });
  t.after(() => commands.dispose());
  const agent = { id: "manual", session: { snapshotEvents: () => [] } };
  for (const rawInput of ["", " 帮我准备角色", "{bad-json", "null", "[]", '"角色名"', "42"]) {
    const result = await commands.handle({ agent, rawInput });
    assert.equal(result.kind, "error");
    assert.match(result.text, /网页自动使用/);
    assert.match(result.text, /角色详情开始对话/);
    assert.doesNotMatch(result.text, /SyntaxError|Unexpected|JSON/);
    assert.equal(commands.requests.size, 0);
    assert.equal(commands.runtimes.size, 0);
  }
});

test("structured requests retain protocol and resource errors", async t => {
  const commands = new RoleCommands("", "desktop", {}, "starry-dsh", async () => {
    assert.fail("invalid request must not write a role record");
  });
  t.after(() => commands.dispose());
  const agent = { id: "invalid", session: { snapshotEvents: () => [] } };
  const handle = input => commands.handle({ agent, rawInput: JSON.stringify(input) });
  assert.deepEqual(await handle({ version: 1 }), { kind: "error", text: "请更新 Starry 网页并重新准备角色" });
  assert.deepEqual(await handle({ version: 2, requestId: "missing", action: "status" }),
    { kind: "error", text: "准备请求不存在，请重新提交" });
  assert.deepEqual(await handle({ version: 2, requestId: "invalid-account", action: "disconnect", accountId: "bad" }),
    { kind: "error", text: "账号标识无效" });
});
