import assert from "node:assert/strict";
import test from "node:test";
import { InjectionCoreWorker } from "../lib/dsh/core-worker.js";
import { startCoreFixture } from "./core-fixture-server.mjs";

const card = "account:fixture#character/card";
const book = "account:fixture#worldbook/book";
const snapshot = {
  schemaVersion: 1, accountId: "1001",
  assets: [
    { locator: card, content: { id: "card", name: "测试角色", description: "角色正文😀", system_prompt: "{{char}} /raw/" } },
    { locator: book, content: {
      id: "book", name: "测试世界书", recursive_scanning: true,
      entries: [
        { worldbook_id: "book", entry_uid: "constant", constant: true, content: "固定设定", use_probability: false },
        { worldbook_id: "book", entry_uid: "unicode", keys: ["星河"], content: "星河😀 {{user}} /raw/ ", use_probability: false },
        { worldbook_id: "book", entry_uid: "case", keys: ["Orbit"], case_sensitive: true, content: "大小写", use_probability: false },
        { worldbook_id: "book", entry_uid: "word", keys: ["cat"], match_whole_words: true, content: "完整词", use_probability: false },
      ],
    } },
  ],
};
const base = { assetLocators: [card, book], recall: { minScore: 999 } };

test("resolve posts the snapshot envelope to /v1/core and validates the result", async (t) => {
  const fixture = await startCoreFixture(t);
  const worker = new InjectionCoreWorker({ endpoint: () => fixture.endpoint, timeoutMs: 10_000 });
  t.after(() => worker.reset());

  const result = await worker.resolve(snapshot, { ...base, probe: "星河 Orbit cat" });
  assert.equal(result.card.name, "测试角色");
  assert.match(result.card.systemText, /角色正文😀/);
  assert.equal(result.entries.find((entry) => entry.uid === "unicode").content, "星河😀 {{user}} /raw/ ");
  assert.ok(result.entries.some((entry) => entry.uid === "word"));
  assert.ok(result.entries.some((entry) => entry.uid === "case"));

  const sent = JSON.parse(fixture.requests.at(-1).body);
  assert.deepEqual(sent.snapshot, snapshot);
  assert.deepEqual(sent.request, { ...base, probe: "星河 Orbit cat" });
  const headers = fixture.requests.at(-1).headers;
  assert.equal(headers.authorization, "Bearer fixture-key");
  assert.equal(headers["x-starry-api-version"], "1");
  assert.equal(headers["content-type"], "application/json");
  assert.equal(fixture.requests.at(-1).method, "POST");
  assert.equal(fixture.requests.at(-1).url, "/v1/core");

  const changed = structuredClone(snapshot);
  changed.assets[0].content.description = "新的动态正文";
  assert.match((await worker.resolve(changed, base)).card.systemText, /新的动态正文/);
});

test("invalid and incomplete snapshots cannot return an empty success", async (t) => {
  const fixture = await startCoreFixture(t);
  const worker = new InjectionCoreWorker({ endpoint: () => fixture.endpoint, timeoutMs: 10_000 });
  t.after(() => worker.reset());
  for (const mutate of [
    s => { s.assets[1].content.entries.push(s.assets[1].content.entries[0]); },
    s => { delete s.assets[1].content.entries; },
    s => { s.assets[1].content.entries[0].worldbook_id = "foreign"; },
    s => { s.assets[0].content.id = "foreign"; },
  ]) {
    const invalid = structuredClone(snapshot);
    mutate(invalid);
    await assert.rejects(worker.resolve(invalid, base), /invalid_/);
  }
  await assert.rejects(worker.resolve(snapshot, { assetLocators: [card, "account:other#worldbook/book"] }), /invalid_input/);
  await assert.rejects(worker.resolve({ ...snapshot, editionId: "e" }, base), /invalid_snapshot/);
});

test("transport failures and timeouts surface as errors", async (t) => {
  const fixture = await startCoreFixture(t);
  const timed = new InjectionCoreWorker({ endpoint: () => fixture.endpoint, timeoutMs: 1 });
  t.after(() => timed.reset());
  await assert.rejects(timed.resolve(snapshot, base), /timed out/);

  const offline = new InjectionCoreWorker({ endpoint: () => null, timeoutMs: 1_000 });
  t.after(() => offline.reset());
  await assert.rejects(offline.resolve(snapshot, base), /endpoint unavailable/);

  const broken = await startCoreFixture(t, { handler: () => ({ ok: false, error: { kind: "invalid_snapshot" } }) });
  const rejected = new InjectionCoreWorker({ endpoint: () => broken.endpoint, timeoutMs: 1_000 });
  t.after(() => rejected.reset());
  await assert.rejects(rejected.resolve(snapshot, base), /invalid_snapshot/);
});

test("prompt and preset expand locally and reject malformed input", async (t) => {
  const worker = new InjectionCoreWorker({ endpoint: () => null, timeoutMs: 1_000 });
  t.after(() => worker.reset());

  const prompt = await worker.prompt({ texts: ["{{char}}/{{unknown}}"], card: { name: "Ada" },
    description: "", variables: {}, chat: {} });
  assert.deepEqual(prompt.texts, ["Ada/{{unknown}}"]);
  assert.deepEqual(prompt.warnings, ["{{unknown}}"]);
  const preset = await worker.preset({ blocks: [
    { kind: "system", text: "system block" },
    { kind: "role", text: "role block", role: "user" },
  ], character: "Ada", user: "User" });
  assert.equal(preset.messages.length, 2);
  assert.deepEqual(preset.messages.map((message) => message.blockIndex), [0, 1]);

  const unparsed = await worker.preset({ blocks: [
    { kind: "examples", text: "没有说话者的示例" } ], character: "Ada", user: "User" });
  assert.deepEqual(unparsed.unparsed, [0]);
  await assert.rejects(worker.prompt({ texts: ["x".repeat(24_001)] }), /exceeds limit/);
  assert.deepEqual((await worker.prompt({ texts: ["Ada Ada"], rule: { pattern: "Ada", flags: "g", replacement: "Keeper" } })).texts, ["Keeper Keeper"]);
  const bounded = new InjectionCoreWorker({ endpoint: () => null, timeoutMs: 1 });
  t.after(() => bounded.reset());
  await assert.rejects(bounded.prompt({ texts: ["Ada"], rule: { pattern: "Ada", flags: "g", replacement: "Keeper" } }), /timed out/);
  assert.deepEqual((await worker.prompt({ texts: ["Ada"], rule: { pattern: "Ada", flags: "g", replacement: "Keeper" } })).texts, ["Keeper"]);
});
