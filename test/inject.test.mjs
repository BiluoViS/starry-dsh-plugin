/**
 * Injection-helper tests: the rules that are easy to get subtly wrong.
 *
 * Node's built-in runner (`node --test`) so the plugin gains no dev dependency.
 * Runs against the compiled `lib/` output, which is also what DSH loads — a test
 * passing here means the shipped artifact behaves, not just the TypeScript.
 *
 * The emphasis is deliberate: every case below pins a rule whose violation is
 * SILENT in production. A `{{char}}` left in card text throws inside the host's
 * prompt assembly (killing every later step of that agent), a dedupe token keyed
 * on the wrong field re-injects the same entry forever, and a wrong insertion
 * index reorders the prompt without any error.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  STARRY_SOURCE_KIND,
  USER_PLACEHOLDER_VALUE,
  entryToUserMessage,
  flattenText,
  insertionIndex,
  sanitizeCardText,
  scanInjectedKeys,
  wrapEntryText,
} from "../lib/dsh/inject.js";

/** Minimal stand-in for a host session: an append-only event array. */
function fakeSession(events = []) {
  return { snapshotEvents: () => events, append(type, data) { events.push({ type, data }); return { type, data }; } };
}

/** One entry as `/v1/injections:resolve` returns it. */
function entry(overrides = {}) {
  return { book: "klbq-collapse", key: "崩溃症", uid: 3, insertionOrder: 1, content: "内容", ...overrides };
}

// ---------------------------------------------------------------- card text

test("sanitizeCardText: {{char}} and {{user}} are substituted, not left to throw", () => {
  const { text, warnings } = sanitizeCardText("{{char}} 看着 {{user}}。", "米雪儿");
  assert.equal(text, `米雪儿 看着 ${USER_PLACEHOLDER_VALUE}。`);
  // Known placeholders are the expected case, so they must not produce noise.
  assert.deepEqual(warnings, []);
});

test("sanitizeCardText: placeholder spelling variants cards actually use are handled", () => {
  // The host's variable grammar is lowercase-only, so {{Char}} would throw just
  // like an unknown name — case-insensitive matching is load-bearing, not polish.
  const { text } = sanitizeCardText("{{Char}} / {{ char }} / {{USER}}", "米雪儿");
  assert.equal(text, `米雪儿 / 米雪儿 / ${USER_PLACEHOLDER_VALUE}`);
});

test("sanitizeCardText: an unknown placeholder degrades to its own text and is reported", () => {
  const { text, warnings } = sanitizeCardText("你在 {{location}}。", "米雪儿");
  // The point: NOTHING that still looks like a reference may survive, or the
  // host throws "unknown prompt variable" and the whole prompt fails.
  assert.equal(text, "你在 location。");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /location/);
});

test("sanitizeCardText: nested braces collapse fully instead of leaving a stray pair", () => {
  // `{{a{{b}}}}` — an innermost-first pass is what prevents a leftover `{{...}}`
  // that would still throw at render time.
  const { text } = sanitizeCardText("{{a{{b}}}}", "米雪儿");
  assert.ok(!text.includes("{{"), `still contains a reference group: ${text}`);
});

test("sanitizeCardText: unbalanced braces degrade to single braces", () => {
  // A lone `{{` with a later `}}` is MALFORMED to the host (it throws); single
  // braces are never special, so degrading is what keeps assembly alive.
  const { text, warnings } = sanitizeCardText("{{ 开始 }} 结尾 }}", "米雪儿");
  assert.ok(!text.includes("{{"), `still contains "{{": ${text}`);
  assert.ok(warnings.length >= 1);
});

test("sanitizeCardText: ordinary text passes through untouched", () => {
  const { text, warnings } = sanitizeCardText("米雪儿·李，18 岁，搜查官。", "米雪儿");
  assert.equal(text, "米雪儿·李，18 岁，搜查官。");
  assert.deepEqual(warnings, []);
});

// ------------------------------------------------------------------- dedupe

test("scanInjectedKeys: collects book:uid for our own injected messages", () => {
  const session = fakeSession();
  session.append("user/message", entryToUserMessage(entry()));
  session.append("user/message", entryToUserMessage(entry({ book: "klbq-factions", uid: 7 })));
  assert.deepEqual([...scanInjectedKeys(session)], ["klbq-collapse:3", "klbq-factions:7"]);
});

test("scanInjectedKeys: the token is keyed on uid, NOT on the matched keyword", () => {
  // Same entry (uid 3) matched through a different keyword. Keying on `key`
  // would produce two tokens, the exclusion set would miss it, and the entry
  // would be injected again on every later step.
  const session = fakeSession();
  session.append("user/message", entryToUserMessage(entry({ key: "崩溃症" })));
  session.append("user/message", entryToUserMessage(entry({ key: "记忆超载" })));
  assert.deepEqual([...scanInjectedKeys(session)], ["klbq-collapse:3"]);
});

test("scanInjectedKeys: ignores the host's own and other plugins' messages", () => {
  const session = fakeSession([
    { type: "user/message", data: { id: "m1", role: "user", content: [], source: { kind: "user" } } },
    { type: "user/message", data: { id: "m2", role: "user", content: [], source: { kind: "plugin", plugin: "other" } } },
    { type: "assistant/message", data: { message: { id: "m3", role: "assistant", content: [] } } },
    { type: "turn/start", data: { turn: 1 } },
  ]);
  assert.deepEqual([...scanInjectedKeys(session)], []);
});

test("scanInjectedKeys: a malformed source is skipped, never crashes the step", () => {
  // Defensive because this runs inside pre-step: a throw here would fail a chat
  // step, which fail-open (CONTRACT.md §7) forbids.
  const session = fakeSession([
    { type: "user/message", data: { source: { kind: STARRY_SOURCE_KIND } } },
    { type: "user/message", data: { source: { kind: STARRY_SOURCE_KIND, book: "b" } } },
    { type: "user/message", data: { source: null } },
    { type: "user/message", data: undefined },
    { type: "user/message", data: { source: { kind: STARRY_SOURCE_KIND, book: "b", uid: 0 } } },
  ]);
  // uid 0 must survive: a falsy-but-valid uid is exactly what a naive
  // truthiness check would drop.
  assert.deepEqual([...scanInjectedKeys(session)], ["b:0"]);
});

test("scanInjectedKeys: reads the raw log, so a compacted entry stays excluded", () => {
  // An entry shown to the model once must not come back after compaction hides
  // it from the surface — re-injecting it would undo the host's compaction.
  const session = fakeSession();
  session.append("user/message", entryToUserMessage(entry()));
  session.append("session/compact", { replaced: [0] });
  assert.deepEqual([...scanInjectedKeys(session)], ["klbq-collapse:3"]);
});

test("versioned history recovers a complete old body and retains an unknown old identity", () => {
  const session = fakeSession();
  const complete = entryToUserMessage(entry());
  session.append("user/message", complete);
  session.append("user/message", { source: { ...complete.source, uid: 0 }, content: [] });
  session.append("user/message", entryToUserMessage(entry({ uid: 42, key: "旧】\n关键词" })));
  assert.deepEqual([...scanInjectedKeys(session, true)].map(JSON.parse), [
    [complete.source.book, String(complete.source.uid), "cfa7a6844e450d81"],
    [complete.source.book, "0", null],
    [complete.source.book, "42", "cfa7a6844e450d81"],
  ]);
});

// ------------------------------------------------------------------ message

test("entryToUserMessage: carries the marker text and a durable identity", () => {
  const message = entryToUserMessage(entry());
  assert.equal(message.role, "user");
  assert.equal(message.content[0].text, wrapEntryText(entry()));
  assert.match(message.content[0].text, /^【世界书:klbq-collapse:崩溃症】\n/);
  assert.equal(message.source.kind, STARRY_SOURCE_KIND);
  // A real UUID, not a positional placeholder: these become durable log entries.
  assert.match(message.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(entryToUserMessage(entry()).id, message.id);
});

test("entryToUserMessage: the source survives a JSON round trip", () => {
  // `Session.append` rejects non-JSON-serializable data outright, so an
  // unserializable source would fail the append and lose the injection.
  const message = entryToUserMessage(entry());
  assert.deepEqual(JSON.parse(JSON.stringify(message)).source, {
    kind: STARRY_SOURCE_KIND, book: "klbq-collapse", entryKey: "崩溃症", uid: 3,
  });
});

// -------------------------------------------------------- constant entries

test("wrapEntryText: a constant entry gets a named marker, not an empty segment", () => {
  // Constant entries match no keyword, so `key` is absent. Interpolating it
  // straight in would render `【世界书:book:】` — or worse, `undefined` — which
  // reads to both a human and the model as a defect in the transcript.
  const text = wrapEntryText(entry({ key: undefined }));
  assert.match(text, /^【世界书:klbq-collapse:常驻】\n/);
  assert.ok(!text.includes("undefined"), text);
  assert.ok(!text.includes("::"), text);
});

test("wrapEntryText: an empty-string key is treated as constant too", () => {
  // A service that sends `""` instead of omitting the field must not produce a
  // bare `:】`.
  assert.match(wrapEntryText(entry({ key: "" })), /^【世界书:klbq-collapse:常驻】\n/);
});

test("entryToUserMessage: a constant entry still yields a serializable source", () => {
  const message = entryToUserMessage(entry({ key: undefined }));
  // `entryKey` must be a string: `undefined` would silently vanish in the JSON
  // round trip that `Session.append` performs.
  assert.equal(typeof message.source.entryKey, "string");
  assert.deepEqual(JSON.parse(JSON.stringify(message)).source, {
    kind: STARRY_SOURCE_KIND, book: "klbq-collapse", entryKey: "常驻", uid: 3,
  });
});

test("scanInjectedKeys: a constant entry dedupes on uid like any other", () => {
  // Constant means "always applicable", NOT "append every turn": once it is in
  // the durable log, re-injecting is duplication.
  const session = fakeSession();
  session.append("user/message", entryToUserMessage(entry({ key: undefined })));
  assert.deepEqual([...scanInjectedKeys(session)], ["klbq-collapse:3"]);
});

// ---------------------------------------------------------------- insertion

test("insertionIndex: entries land immediately before the user's prompt", () => {
  const prompt = { id: "p" };
  const context = { id: "c" };
  // The loop's default decision is `[...claimed, context]`, so the runtime
  // context snapshot sits after the prompt.
  assert.equal(insertionIndex([prompt, context], [prompt]), 0);
});

test("insertionIndex: with several claimed messages, entries precede the last one", () => {
  const a = { id: "a" };
  const b = { id: "b" };
  assert.equal(insertionIndex([a, b, { id: "c" }], [a, b]), 1);
});

test("insertionIndex: falls back to the tail when the batch was replaced", () => {
  // Another listener may have rewritten the decision; appending is the safe
  // reading of "still this step's context".
  assert.equal(insertionIndex([{ id: "x" }, { id: "y" }], [{ id: "gone" }]), 2);
});

// ------------------------------------------------------------------- probing

test("flattenText: joins text blocks and ignores non-text ones", () => {
  assert.equal(flattenText({ content: [{ type: "text", text: "一" }, { type: "text", text: "二" }] }), "一\n二");
  // Matching keywords against a tool result would fire entries on the model's
  // own output rather than on what the user said.
  assert.equal(flattenText({ content: [{ type: "tool-result", callId: "c", content: [] }] }), "");
});

test("flattenText: tolerates any malformed message shape", () => {
  for (const value of [undefined, null, {}, { content: "not-an-array" }, { content: [null, 42] }]) {
    assert.equal(flattenText(value), "");
  }
});
