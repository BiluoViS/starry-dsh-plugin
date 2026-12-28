import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConversationConfig, builtInRolePresets, defaultRolePreset, promptEnvironment } from "../lib/dsh/conversation-config.js";
import { fixedCompileBody, FixedCompileError } from "../lib/dsh/fixed-compile.js";
import { ROLE_RECORD } from "../lib/dsh/role.js";
import { selectionRecord } from "./role-fixtures.mjs";

const profile = "/profile/";
const role = (accountId = "1001") => selectionRecord({ profileId: profile, accountId,
  backendId: "https://example.test", id: "0".repeat(64), characterId: "20000000-0000-4000-8000-000000000001" });
const authoredBlocks = [
  { name: "场景", text: "{{char}} 与 {{user}}：{{getvar::region}}/{{getvar::weather}}/{{time}}", enabled: true },
  { name: "停用", text: "勿发送", enabled: false },
];
function structuredPreset(name, authored) {
  const materials = builtInRolePresets().find(item => item.id === "scene-roleplay").value.blocks
    .filter(block => block.kind !== "custom");
  return { schemaVersion: 1, name, blocks: [
    ...materials.filter(block => block.kind !== "history"),
    ...authored.map(block => ({ kind: "custom", ...block })),
    ...materials.filter(block => block.kind === "history"),
  ] };
}
const config = {
  preset: structuredPreset("叙事", authoredBlocks),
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

test("四个分发预设已是V1，原实际升级结果的完整顺序、署名文本和合法字段不变", () => {
  // Digests of the original runtime's normalized result before deleting its
  // self-owned legacy path. Include kind, name, every text byte, enabled, role.
  const before = {
  "scene-roleplay": "3fa235355ed488ffd175dfd72c73c4055ca0174f24d7204d02876b4150769635",
  "longform-interactive": "8517a6ecc5cdd3b19d82f0bb360977657b2a964128df61c4155331aa0f6e80f5",
  "novel-writing": "ad5c3f1ac5b3bf0731021cfba7a18ea6fa2f3c9aee5c6948a8fdfa3dccc6e784",
  "screenplay-writing": "a379a48669f6cc9dc2ca76192e7a9036a0e0f986d9ba85d7516110ba1ded2ead"
};
  let verified = 0;
  for (const { id, value } of builtInRolePresets()) {
    assert.equal(value.schemaVersion, 1);
    if (!(id in before)) continue;
    verified++;
    assert.equal(value.blocks.length, 13);
    assert.equal(value.blocks.filter(block => block.kind === "custom").length, 6);
    const digest = createHash("sha256").update(JSON.stringify([value.name,
      value.blocks.map(block => [block.kind, block.name, block.text, block.enabled, block.role])
    ])).digest("hex");
    assert.equal(digest, before[id], id);
  }
  assert.equal(verified, Object.keys(before).length);
});

test("旧无版本自家预设显式拒绝且不改已应用预设或库", async () => {
  await usingStore(async store => {
    const selected = role();
    const before = store.view(selected, "legacy-rejected");
    const unversioned = { name: "旧预设", blocks: authoredBlocks };
    assert.throws(() => store.update(selected, "legacy-rejected", {
      action: "apply", revision: before.sessionRevision, value: { ...config, preset: unversioned },
    }), /不支持此预设版本/);
    assert.throws(() => store.update(selected, "legacy-rejected", {
      action: "save-preset", revision: before.libraryRevision, value: unversioned,
    }), /不支持此预设版本/);
    const after = store.view(selected, "legacy-rejected");
    assert.deepEqual(after.applied, before.applied);
    assert.deepEqual(after.library, before.library);
    assert.equal(after.sessionRevision, before.sessionRevision);
    assert.equal(after.libraryRevision, before.libraryRevision);
  });
});

test("本地库、默认预设和会话版本分别保存，重启后恢复且不串账号", async () => {
  await usingStore(async (store, home) => {
    const identity = role();
    const first = store.view(identity, "first");
    const saved = store.update(identity, "first", { action: "apply", revision: first.sessionRevision, value: config });
    assert.throws(() => store.update(identity, "first", { action: "apply", revision: null, value: config }), /另一窗口/);
    const local = store.update(identity, "first", { action: "save-preset", revision: saved.libraryRevision, value: config.preset });
    const starter = store.update(identity, "first", { action: "starter", revision: local.libraryRevision, sessionRevision: saved.sessionRevision });
    store.initialize(identity, "new");
    assert.deepEqual(store.view(identity, "new").applied, { ...first.applied, preset: saved.applied.preset });
    assert.deepEqual(store.view(identity, "old").applied, first.applied);
    assert.deepEqual(store.view(role("1002"), "first").library.presets, []);
    store.update(identity, "first", { action: "delete-preset", revision: starter.libraryRevision, value: local.library.presets[0].id });
    const reopened = new ConversationConfig(home, profile);
    try {
      assert.deepEqual(reopened.view(identity, "first").applied, saved.applied);
      assert.deepEqual(reopened.view(identity, "new").applied.preset, saved.applied.preset);
      assert.deepEqual(saved.applied.preset.blocks.filter(block => block.kind === "custom")
        .map(({ kind: _kind, ...block }) => block), authoredBlocks, "V1 authored text is retained exactly");
    } finally { reopened.dispose(); }
  });
});

test("本地提示适配层展开人设和变量，保留未知宏，并只对启用的预设分段应用正则", async () => {
  await usingStore(async store => {
    const preview = await store.compile(config, [{ name: "region", value: "旧值" }, { name: "weather", value: "晴" }], "Ada",
      { now: "2030-01-02T03:04:05", chat: {} });
    assert.equal(preview.description, "旅人 造访 Ada");
    assert.equal(preview.blocks.find(block => block.kind === "custom").text, "Ada／旅人：/晴/03:04");
    assert.match(preview.blocks.find(block => block.kind === "role").text, /Ada/);
    assert.match(preview.blocks.find(block => block.kind === "persona").text, /旅人 ／ Ada/);
    assert.deepEqual(preview.warnings, []);
  });
});

test("变量目录与本地适配层解析角色全字段、别名、子字段及当前版本一致", async () => {
  await usingStore(async store => {
    const fields = { name: "Ada", description: "{{user}}的朋友", personality: "冷静", nickname: "",
      alternate_greetings: ["欢迎", "再见"], depth_prompt: { text: "{{char}}的口吻", depth: 0 },
      tags: ["星空"], talkativeness: 0, character_version: "作者版本", __snapshotVersion: "12" };
    const value = { ...config, rules: [], preset: structuredPreset("字段", [{ name: "字段", enabled: true,
      text: "{{description}}/{{char.personality}}/{{char.alternate_greetings.1}}/{{char.depth_prompt.depth}}/{{snapshot_version}}/{{version}}" }]) };
    const result = await store.compile(value, [], fields);
    assert.match(result.blocks.find(block => block.kind === "role").text, /旅人的朋友/);
    assert.equal(result.blocks.find(block => block.kind === "custom").text, "旅人的朋友/冷静/再见/0/12/作者版本");
    assert.equal(result.variables.find(entry => entry.name === "char.description").value, "旅人的朋友");
    assert.equal(result.variables.find(entry => entry.name === "char.nickname").status, "empty");
    assert.equal(result.variables.find(entry => entry.name === "original").status, "unavailable");
  });
});

test("五套内置预设可选，新会话实际使用原版七段自然聊天，已应用副本保持独立", async () => {
  await usingStore(async store => {
    const selected = role();
    store.initialize(selected, "first");
    const first = store.view(selected, "first");
    assert.deepEqual(first.builtInPresets.map(({ value }) => value.name),
      ["自然聊天", "场景演绎", "长篇叙事互动", "小说协作", "影视剧本创作"]);
    assert.deepEqual(first.applied.preset, first.defaultPreset);
    assert.deepEqual(first.applied.preset.blocks.map(block => block.name),
      ["全局契约与媒介路由", "认知边界与接话逻辑", "分歧留白与情绪惯性", "语言质感与弹性篇幅",
        "角色核心", "角色扮演 Skill", "动态感知与系统侧防漂移"]);
    const compiled = await store.compile({ ...first.applied, persona: { name: "旅人", description: "人设正文" } },
      [], { name: "Ada", description: "角色正文", personality: "冷静" },
      { now: "2030-01-02T03:04:05", chat: { idle_duration: 10 } });
    assert.deepEqual(compiled.messages.map(message => message.delivery), Array(7).fill("system"));
    assert.match(compiled.systemText, /Ada/);
    assert.match(compiled.systemText, /角色正文/);
    assert.match(compiled.systemText, /人设正文/);
    assert.doesNotMatch(compiled.systemText, /\{\{/);
    const scene = first.builtInPresets[1].value;
    assert.throws(() => store.update(selected, "first", { action: "save-preset", revision: null, value: scene }), /已内置/);
    const customized = structuredClone(scene);
    customized.blocks.find(block => block.kind === "custom").text += "\n本地补充";
    const saved = store.update(selected, "first", { action: "save-preset", revision: null, value: customized });
    assert.deepEqual(saved.library.presets.map(entry => entry.value), [customized]);
    const appliedScene = store.update(selected, "first", { action: "apply", revision: first.sessionRevision,
      value: { ...first.applied, preset: scene } });
    store.initialize(selected, "second");
    assert.deepEqual(store.runtime(selected, "first").config.preset, appliedScene.applied.preset);
    assert.deepEqual(store.runtime(selected, "second").config.preset, first.defaultPreset);
  });
});

test("独立材料分段保留投递位置；可选块独立停用且角色核心不能被移除或正则清空", async () => {
  await usingStore(async store => {
    const selected = role();
    const first = store.view(selected, "first");
    const structured = first.builtInPresets[1].value;
    const value = { ...first.applied, preset: structuredClone(structured), persona: { name: "旅人", description: "人设唯一正文" },
      rules: [{ name: "清空可选项", pattern: "[\\s\\S]+", flags: "g", replacement: "", enabled: true }] };
    const fields = { name: "Ada", description: "角色唯一正文", personality: "冷静",
      scenario: "场景唯一正文", example_messages: "<START>\n{{user}}: 示例提问\n{{char}}: 示例回复\n续行", system_prompt: "系统唯一正文",
      depth_prompt: { text: "深度唯一正文", role: "assistant", depth: 2 }, post_history_instructions: "尾部唯一正文" };
    const assembled = await store.compile({ ...value, rules: [] }, [], fields);
    for (const marker of ["角色", "人设", "场景", "系统"]) {
      assert.equal(assembled.systemText.split(marker + "唯一正文").length - 1, 1);
    }
    assert.deepEqual(assembled.messages.filter(part => part.delivery === "unsupported")
      .map(({ role, position, depth, text }) => [role, position, depth, text]), [
      ["user", "beforeHistory", undefined, "示例提问"],
      ["assistant", "beforeHistory", undefined, "示例回复\n续行"],
      ["assistant", "atDepth", 2, "【角色提示】\n深度唯一正文"],
      ["system", "afterHistory", undefined, "尾部唯一正文"],
    ]);
    assert.doesNotMatch(assembled.systemText, /示例|深度唯一正文|尾部唯一正文/);
    const ambiguous = await store.compile({ ...value, rules: [] }, [], { ...fields, example_messages: "没有说话者的示例" });
    assert.equal(ambiguous.blocks.find(block => block.kind === "examples").unparsed, true);
    assert.doesNotMatch(ambiguous.systemText, /没有说话者/);
    const filtered = await store.compile(value, [], fields);
    assert.match(filtered.systemText, /角色唯一正文/);
    assert.doesNotMatch(filtered.systemText, /人设唯一正文/);
    value.preset.blocks.find(block => block.kind === "persona").enabled = false;
    const disabled = await store.compile({ ...value, rules: [] }, [], fields);
    assert.doesNotMatch(disabled.systemText, /人设唯一正文/);
    const empty = await store.compile({ ...first.applied, preset: structured }, [], { name: "Ada", description: "role", personality: "" });
    assert.equal(empty.states.find(block => block.kind === "persona").status, "empty");
    assert.equal(empty.states.find(block => block.kind === "scenario").status, "empty");
    const invalid = structuredClone(value);
    invalid.preset.blocks = invalid.preset.blocks.filter(block => block.kind !== "role");
    assert.throws(() => store.update(selected, "first", { action: "apply", revision: null, value: invalid }), /角色核心/);
    invalid.preset = defaultRolePreset();
    invalid.preset.blocks.find(block => block.kind === "role").enabled = false;
    assert.throws(() => store.update(selected, "first", { action: "apply", revision: null, value: invalid }), /角色核心/);
    const restored = store.update(selected, "first", { action: "apply", revision: null, value: { ...value, preset: null } });
    assert.deepEqual(restored.applied.preset, defaultRolePreset());
  });
});

test("会话变量排除工具、注入和无来源正文，不回退到原始日志", () => {
  const user = { id: "u", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "你好" }] };
  const assistant = { id: "a", role: "assistant", source: { kind: "model" }, content: [{ type: "text", text: "欢迎" }] };
  const events = [
    { type: "user/message", time: 1000, data: user },
    { type: "assistant/message", time: 61000, data: { message: assistant } },
  ];
  const session = {
    snapshotEvents: () => events,
    surface: { nodes: [0, 1] },
    deriveMessages: () => [
      user, assistant,
      { ...user, source: { kind: "starry" } },
      { ...user, source: undefined },
      { ...assistant, content: [{ type: "tool-call" }] },
      { ...assistant, role: "tool" },
    ],
  };
  assert.deepEqual(promptEnvironment(session, "session", new Date(121000)).chat, {
    chat_id: "session", message_count: 2, idle_duration: 1, last_message: "欢迎",
    last_user_message: "你好", last_char_message: "欢迎",
  });
  assert.deepEqual(promptEnvironment({ snapshotEvents: session.snapshotEvents }, "session").chat, {
    chat_id: "session", message_count: 0,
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
    assert.equal(view.fixedEdition, false);
    assert.equal(view.variables.find(entry => entry.name === "char.name").value, "Ada");
    const draftCatalogue = await serve("role", { action: "variables", selection: view.selection,
      value: config, defaults: [{ name: "weather", value: "{{char.name}}的天气" }] });
    const draftResult = await draftCatalogue.json();
    assert.equal(draftResult.variables.find(entry => entry.name === "weather").value, "Ada的天气");
    assert.equal(draftResult.variables.find(entry => entry.name === "user").value, "旅人");
    assert.equal(draftResult.sessionRevision, null, "reading draft values does not apply the draft");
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

test("保存回执不依赖预览，预览失败后仍可用新修订号继续保存", async () => {
  await usingStore(async store => {
    const identity = role();
    const session = { snapshotEvents: () => [{ type: ROLE_RECORD, data: identity }] };
    const initial = store.view(identity, "role");
    const serve = body => store.serve(new Request("https://dsh.example/api/starry.conversation-config?session=role", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ selection: initial.selection, ...body }),
    }), () => session, async () => ({ name: "Ada" }));
    let compiled = 0;
    store.compile = async () => { compiled++; throw new Error("Starry core timed out"); };
    const saved = await serve({ action: "apply", revision: initial.sessionRevision, value: config });
    assert.equal(saved.status, 200);
    const view = await saved.json();
    assert.ok(view.sessionRevision);
    assert.equal(compiled, 0);
    assert.equal((await serve({ action: "variables" })).status, 503);
    assert.equal(compiled, 1);
    const next = await serve({ action: "apply", revision: view.sessionRevision,
      value: { ...view.applied, variables: [{ name: "region", value: "north" }] } });
    assert.equal(next.status, 200);
    assert.deepEqual(store.view(identity, "role").applied.variables, [{ name: "region", value: "north" }]);
  });
});

test("未观测原生分段时可独立回放实际请求，不读取角色资源", async () => {
  await usingStore(async store => {
    const identity = role();
    const session = { snapshotEvents: () => [{ type: ROLE_RECORD, data: identity }] };
    const { selection } = store.view(identity, "role");
    const request = new Request("https://dsh.example/api/starry.conversation-config?session=role", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "inspect-request", selection }),
    });
    const actual = { system: "DSH 与 Starry 已发送的合并正文", model: "sent-model", messageCount: 2,
      tools: [], runtime: [], injections: [] };
    let resourceReads = 0;
    const response = await store.serve(request, () => session, async () => {
      resourceReads++;
      throw new Error("角色资源不可用");
    }, undefined, async (target, id) => {
      assert.equal(target, session);
      assert.equal(id, "role");
      return actual;
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { actual, actualError: null });
    assert.equal(resourceReads, 0);
    assert.equal(store.view(identity, "role").sessionRevision, null);
  });
});

test("固定版完整预览和回合共用编译结果，离线可编辑但绝不降级到本地展开", async () => {
  await usingStore(async store => {
    const installed = { schema: "starry.installed-role", schemaVersion: 1, pairingId: "2".repeat(64),
      editionId: "1".repeat(64), titleAtSelection: "Ada", operationId: "test-preview" };
    const session = { snapshotEvents: () => [{ type: ROLE_RECORD, data: installed }], deriveMessages: () => [
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "hello" }, { type: "image", text: "private" }] },
      { role: "assistant", source: { kind: "model" }, content: [{ type: "text", text: "bye" }, { type: "tool-call", text: "private" }] },
      { role: "user", source: { kind: "skill-invocation" }, content: [{ type: "text", text: "private" }] },
    ] };
    const request = (body, open) => store.serve(new Request("https://dsh.example/api/starry.conversation-config?session=role",
      body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    () => session, async () => { throw new Error("offline"); }, undefined, undefined, open);
    const view = await (await request()).json();
    const selection = view.selection;
    assert.ok(selection);
    assert.equal(view.fixedEdition, true);
    const localTest = await request({ action: "test", selection, rule: config.rules[0], sample: "Ada 与 旅人" },
      async () => assert.fail("editor rule test must not open a paired Host"));
    assert.equal(localTest.status, 200);
    assert.deepEqual(await localTest.json(), { text: "Ada／旅人" });
    const value = structuredClone(config);
    const customBlocks = value.preset.blocks.filter(block => block.kind === "custom");
    assert.equal(customBlocks.length, 2);
    customBlocks[0].text = "{{lastCharMessage}}";
    customBlocks[1].text = "{{lastUserMessage}}";
    value.rules.push({ ...value.rules[0], name: "停用", enabled: false });
    const body = { action: "preview", selection, value };
    const offline = await request(body);
    assert.equal(offline.status, 503);
    assert.match((await offline.json()).message, /离线编辑保存/);
    assert.equal((await request({ action: "variables", selection, value })).status, 200);
    const seen = [];
    const resource = { name: "Ada", __snapshotVersion: installed.editionId };
    const compile = async input => {
      seen.push(JSON.parse(fixedCompileBody(input, installed.editionId)));
      return { texts: input.blocks.map(({ kind }) => "Rust 造访 " + kind), description: "Rust 人设", warnings: ["提示"] };
    };
    const response = await request(body, async role => {
      assert.deepEqual(role, installed);
      return { resource, compile };
    });
    assert.equal(response.status, 200);
    const preview = await response.json();
    const turn = await store.compile(value, [], resource, promptEnvironment(session, "role"), false, compile);
    assert.equal(preview.systemText, turn.systemText);
    assert.match(preview.systemText, /Rust 造访 custom/);
    assert.equal(preview.description, "Rust 人设");
    assert.deepEqual(preview.warnings, ["提示"]);
    assert.equal(seen.length, 2);
    for (const payload of seen) {
      assert.deepEqual(payload.chat, { last_char_message: "bye" });
      assert.equal(payload.rules.length, 1);
      assert.deepEqual(payload.variables, {});
      assert.doesNotMatch(JSON.stringify(payload), /lastUserMessage|private|hello/);
    }
    const failed = await request(body, async () => ({ resource,
      compile: async () => { throw new FixedCompileError("本机 Rust 编译组件不可用"); } }));
    assert.equal(failed.status, 503);
    assert.match((await failed.json()).message, /Rust 编译组件不可用/);
  });
});
