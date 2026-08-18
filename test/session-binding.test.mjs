/**
 * Data-layer tests: the per-session binding fold.
 *
 * Node's built-in runner (`node --test`) so the plugin gains no dev dependency.
 * Runs against the compiled `lib/` output, which is also what DSH loads — a test
 * passing here means the shipped artifact behaves, not just the TypeScript.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isEmptyBinding,
  readBinding,
  resolveBinding,
  writeBinding,
} from "../lib/dsh/session-binding.js";

/** Minimal stand-in for a host session: an append-only event array. */
function fakeSession(events = []) {
  return {
    events,
    append(type, data) {
      // Structured-clone to mirror the host, which snapshots event data on
      // append; a test that shared the object would hide aliasing bugs.
      events.push({ type, data: JSON.parse(JSON.stringify(data)) });
      return { type, data };
    },
  };
}

test("readBinding: a session with no binding event is unbound", () => {
  assert.equal(readBinding(fakeSession()), undefined);
  assert.equal(readBinding(fakeSession([{ type: "turn/start", data: { turn: 1 } }])), undefined);
});

test("readBinding: the newest binding event wins", () => {
  const session = fakeSession();
  writeBinding(session, { characterCardId: "card-a", worldbookIds: ["wb-1"] });
  writeBinding(session, { characterCardId: "card-b", worldbookIds: ["wb-2", "wb-3"] });
  assert.deepEqual(readBinding(session), {
    characterCardId: "card-b",
    worldbookIds: ["wb-2", "wb-3"],
  });
});

test("readBinding: unrelated events between bindings do not shadow the fold", () => {
  const session = fakeSession();
  writeBinding(session, { characterCardId: "card-a", worldbookIds: [] });
  session.append("turn/start", { turn: 7 });
  assert.deepEqual(readBinding(session), { characterCardId: "card-a", worldbookIds: [] });
});

test("writeBinding: empty worldbook ids are dropped, order preserved", () => {
  const session = fakeSession();
  writeBinding(session, { characterCardId: "c", worldbookIds: ["wb-2", "", "wb-1", ""] });
  assert.deepEqual(readBinding(session).worldbookIds, ["wb-2", "wb-1"]);
});

test("readBinding: a malformed payload degrades instead of throwing", () => {
  assert.equal(readBinding(fakeSession([{ type: "starry/binding", data: null }])), undefined);
  assert.deepEqual(
    readBinding(fakeSession([{ type: "starry/binding", data: { worldbookIds: "not-an-array" } }])),
    { characterCardId: "", worldbookIds: [] },
  );
  assert.deepEqual(
    readBinding(fakeSession([{ type: "starry/binding", data: { worldbookIds: ["ok", 42, null] } }])),
    { characterCardId: "", worldbookIds: ["ok"] },
  );
});

test("resolveBinding: an unbound session inherits the defaults", () => {
  const defaults = { characterCardId: "default-card", worldbookIds: ["default-wb"] };
  assert.deepEqual(resolveBinding(fakeSession(), defaults), defaults);
  assert.deepEqual(resolveBinding(undefined, defaults), defaults);
});

test("resolveBinding: a deliberately cleared binding does NOT fall back to defaults", () => {
  // The regression this guards: editing the defaults later must not silently
  // re-arm a session the user explicitly unbound.
  const session = fakeSession();
  writeBinding(session, { characterCardId: "", worldbookIds: [] });
  assert.deepEqual(
    resolveBinding(session, { characterCardId: "default-card", worldbookIds: ["default-wb"] }),
    { characterCardId: "", worldbookIds: [] },
  );
});

test("resolveBinding: a bound session ignores the defaults", () => {
  const session = fakeSession();
  writeBinding(session, { characterCardId: "own", worldbookIds: ["own-wb"] });
  assert.deepEqual(
    resolveBinding(session, { characterCardId: "default-card", worldbookIds: ["default-wb"] }),
    { characterCardId: "own", worldbookIds: ["own-wb"] },
  );
});

test("isEmptyBinding: only both-dimensions-empty counts as empty", () => {
  assert.equal(isEmptyBinding({ characterCardId: "", worldbookIds: [] }), true);
  assert.equal(isEmptyBinding({ characterCardId: "c", worldbookIds: [] }), false);
  assert.equal(isEmptyBinding({ characterCardId: "", worldbookIds: ["wb"] }), false);
});
