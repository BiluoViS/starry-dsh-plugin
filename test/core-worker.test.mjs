import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { InjectionCoreWorker } from "../lib/dsh/core-worker.js";
import { builtCoreSource, describeLocalCoreSources, verifyPinnedSources } from "../scripts/core-source.mjs";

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
        { worldbook_id: "book", entry_uid: "selective", keys: ["gate"], secondary_keys: ["ready"], selective: true, content: "双条件", use_probability: false },
        { worldbook_id: "book", entry_uid: "chain-start", keys: ["启动星链"], content: "连锁星链", use_probability: false },
        { worldbook_id: "book", entry_uid: "chain-end", keys: ["连锁星链"], content: "递归设定", use_probability: false },
        { worldbook_id: "book", entry_uid: "targeted", keys: ["星河"], content: "角色限定",
          use_probability: false, character_filter: { type: "include", character_ids: ["card"] } },
        { worldbook_id: "book", entry_uid: "excluded", keys: ["星河"], content: "排除角色",
          use_probability: false, character_filter: { type: "exclude", character_ids: ["card"] } },
      ],
    } },
  ],
};
const base = { assetLocators: [card, book], recall: { minScore: 999 } };

test("official worker accepts dynamic snapshots and matches Dart VM for matching, ordering and budgets", async t => {
  const worker = new InjectionCoreWorker(10_000);
  const directory = mkdtempSync(join(tmpdir(), "starry-core-vm-"));
  try {
    const service = builtCoreSource();
    const dart = process.env.STARRY_TEST_DART ?? "dart";
    const captureSource = () => describeLocalCoreSources(service,
      JSON.parse(readFileSync(join(service, ".dart_tool/package_config.json"), "utf8")).packages);
    const source = captureSource();
    const manifest = JSON.parse(readFileSync(new URL("../core/manifest.json", import.meta.url), "utf8"));
    if (manifest.source.kind === "local") {
      assert.deepEqual(source, manifest.source, "VM and worker must use the same built core source");
    } else {
      verifyPinnedSources(dirname(service), manifest.source.packages);
    }
    const kernel = join(directory, "injection_core_vm.dill");
    const started = performance.now();
    const compiled = spawnSync(dart, [
      "compile", "kernel", "--packages=.dart_tool/package_config.json",
      "tool/injection_core_vm.dart", "-o", kernel,
    ], { cwd: service, encoding: "utf8", timeout: 180_000 });
    assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout || String(compiled.error));
    assert.deepEqual(captureSource(), source, "Core source changed during VM fixture compilation");
    t.diagnostic(`VM fixture compiled in ${Math.round(performance.now() - started)} ms`);
    for (const request of [
      { ...base },
      { ...base, probe: "星河 Orbit cat" },
      { ...base, probe: "orbit concatenate gate" },
      { ...base, probe: "gate ready" },
      { ...base, probe: "启动星链" },
      { ...base, probe: "星河", alreadyInjected: [book + ":unicode"] },
      { ...base, probe: "星河", budget: { contextWindow: 32, currentEstimate: 20 } },
      { ...base, probe: "orbit concatenate", recall: { minScore: 0 } },
    ]) {
      const vm = spawnSync(dart, [kernel], {
        cwd: service,
        input: JSON.stringify({ snapshot, request }), encoding: "utf8", timeout: 30_000,
      });
      assert.equal(vm.status, 0, vm.stderr);
      const expected = JSON.parse(vm.stdout);
      assert.equal(expected.ok, true);
      assert.deepEqual(await worker.resolve(snapshot, request), expected.result);
    }
    const result = await worker.resolve(snapshot, { ...base, probe: "星河 Orbit cat" });
    assert.match(result.card.systemText, /角色正文😀/);
    assert.equal(result.entries.find(entry => entry.uid === "unicode").content, "星河😀 {{user}} /raw/ ");
    assert.ok(result.entries.some(entry => entry.uid === "word"));
    assert.ok(result.entries.some(entry => entry.uid === "targeted"));
    assert.ok(!result.entries.some(entry => entry.uid === "excluded"));
    const changed = structuredClone(snapshot);
    changed.assets[0].content.description = "新的动态正文";
    assert.match((await worker.resolve(changed, base)).card.systemText, /新的动态正文/);
    await assert.rejects(worker.resolve(snapshot, { ...base, budget: { contextWindow: -1, currentEstimate: 0 } }), /invalid_input/);
    assert.equal(Object.hasOwn(globalThis, "self"), false, "Dart globals stay inside the worker");
    assert.deepEqual(captureSource(), source, "Core source changed during VM comparison");
  } finally {
    worker.reset();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("invalid and incomplete snapshots cannot return an empty success", async () => {
  const worker = new InjectionCoreWorker(10_000);
  try {
    for (const mutate of [
      s => { s.assets[1].content.entries.push(s.assets[1].content.entries[0]); },
      s => { delete s.assets[1].content.entries; },
      s => { s.assets[1].content.entries[0].worldbook_id = "foreign"; },
      s => { s.assets[0].content.id = "foreign"; },
      s => { s.assets[1].content.entries[0].position = "invented-position"; },
    ]) {
      const invalid = structuredClone(snapshot);
      mutate(invalid);
      await assert.rejects(worker.resolve(invalid, base), /invalid_/);
    }
    await assert.rejects(worker.resolve(snapshot, { assetLocators: [card, "account:other#worldbook/book"] }), /invalid_input/);
  } finally {
    worker.reset();
  }
});

test("worker timeout terminates pending work and later requests start a fresh worker", async () => {
  const worker = new InjectionCoreWorker(1);
  await assert.rejects(worker.resolve(snapshot, base), /timed out/);
  worker.reset();
  const healthy = new InjectionCoreWorker(10_000);
  try {
    assert.match((await healthy.resolve(snapshot, base)).card.systemText, /角色正文/);
  } finally {
    healthy.reset();
  }
});
