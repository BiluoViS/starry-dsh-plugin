import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConversationConfig } from "../lib/dsh/conversation-config.js";
import { accountLibrary } from "../lib/dsh/catalog-reader.js";
import { ROLE_RECORD } from "../lib/dsh/role.js";

const profile = "/profile/";
const role = (accountId = "1001") => ({
  version: 2, title: "Ada", assetLocators: [`${accountLibrary(accountId)}#character/20000000-0000-4000-8000-000000000001`],
  snapshot: { profileId: profile, backendId: "https://example.test", accountId, id: "0".repeat(64) },
});
const config = {
  preset: { name: "叙事", blocks: [
    { name: "场景", text: "{{char}} 与 {{user}}：{{getvar::region}}/{{getvar::weather}}/{{time}}", enabled: true },
    { name: "停用", text: "勿发送", enabled: false },
  ] },
  persona: { name: "旅人", description: "{{user}} 造访 {{char}}" },
  rules: [{ name: "改写", pattern: "造访| 与 ", flags: "g", replacement: "／", enabled: true }],
  replies: [], variables: [{ name: "region", value: "" }],
};

async function usingStore(operation) {
  const home = await mkdtemp(join(tmpdir(), "starry-config-test-"));
  const store = new ConversationConfig(home, profile);
  try { await operation(store, home); }
  finally { store.dispose(); await rm(home, { recursive: true, force: true }); }
}

test("本地库、默认预设和会话版本分别保存，重启后恢复且不串账号", async () => {
  await usingStore(async (store, home) => {
    const identity = role();
    const first = store.view(identity, "first");
    const saved = store.update(identity, "first", { action: "apply", revision: first.sessionRevision, value: config });
    assert.throws(() => store.update(identity, "first", { action: "apply", revision: null, value: config }), /另一窗口/);
    const local = store.update(identity, "first", { action: "save-preset", revision: saved.libraryRevision, value: config.preset });
    const starter = store.update(identity, "first", { action: "starter", revision: local.libraryRevision, sessionRevision: saved.sessionRevision });
    store.initialize(identity, "new");
    assert.deepEqual(store.view(identity, "new").applied, { ...first.applied, preset: config.preset });
    assert.deepEqual(store.view(identity, "old").applied, first.applied);
    assert.deepEqual(store.view(role("1002"), "first").library.presets, []);
    store.update(identity, "first", { action: "delete-preset", revision: starter.libraryRevision, value: local.library.presets[0].id });
    const reopened = new ConversationConfig(home, profile);
    try {
      assert.deepEqual(reopened.view(identity, "first").applied, config);
      assert.deepEqual(reopened.view(identity, "new").applied.preset, config.preset);
    } finally { reopened.dispose(); }
  });
});

test("真实 Dart worker 展开人设和变量，保留未知宏，并只对启用的预设分段应用正则", async () => {
  await usingStore(async store => {
    const preview = await store.compile(config, [{ name: "region", value: "旧值" }, { name: "weather", value: "晴" }], "Ada");
    assert.equal(preview.description, "旅人 造访 Ada");
    assert.deepEqual(preview.blocks, [{ name: "场景", text: "Ada／旅人：/晴/{{time}}" }]);
    assert.deepEqual(preview.warnings, ["{{time}}"]);
  });
});

test("配置路由拒绝普通会话、过期选择和无效规则；预览与试跑不写入会话", async () => {
  await usingStore(async store => {
    const sessions = new Map([["role", { snapshotEvents: () => [{ type: ROLE_RECORD, data: role() }] }],
      ["ordinary", { snapshotEvents: () => [] }]]);
    const serve = (id, body) => store.serve(new Request(`https://dsh.example/api/starry.conversation-config?session=${id}`,
      body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    id => sessions.get(id), async () => ({ name: "Ada", description: "只复制描述" }));
    assert.equal((await serve("ordinary")).status, 404);
    const response = await serve("role");
    assert.equal(response.status, 200);
    const view = await response.json();
    assert.equal((await serve("role", { action: "apply", selection: "wrong", revision: null, value: config })).status, 409);
    const invalid = structuredClone(config);
    invalid.rules[0].pattern = "[";
    assert.equal((await serve("role", { action: "apply", selection: view.selection, revision: null, value: invalid })).status, 400);
    const result = await serve("role", { action: "test", selection: view.selection, rule: config.rules[0], sample: "Ada 与 旅人" });
    assert.deepEqual(await result.json(), { text: "Ada／旅人" });
    const preview = await serve("role", { action: "preview", selection: view.selection, value: config });
    assert.equal((await preview.json()).user, "旅人");
    const converted = await serve("role", { action: "convert", selection: view.selection, cardId: "" });
    assert.deepEqual(await converted.json(), { persona: { name: "Ada", description: "只复制描述" } });
    assert.equal((await (await serve("role")).json()).sessionRevision, null);
  });
});
