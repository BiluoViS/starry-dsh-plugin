/**
 * The resolve client's failure matrix (CONTRACT.md §7).
 *
 * Every branch here ends in fail-open — the host request is never broken — but
 * the *classification* matters, because the adapter decides from it whether to
 * warn the user (a bad key needs re-authorization; a stalled service does not).
 * A response that is a 200 but structurally wrong is the subtlest case and the
 * reason these tests exist: treated as success, the plugin would inject
 * `undefined` text or write `"undefined:undefined"` into the durable dedupe set,
 * and the failure would be invisible.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveInjections } from "../lib/client/index.js";

const OPTIONS = { baseUrl: "http://127.0.0.1:44777", apiKey: "sk-starry-test" };

/** A fetch stub returning one canned response. */
function respondWith({ status = 200, body = "", json = undefined, statusText = "" }) {
  const text = json === undefined ? body : JSON.stringify(json);
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => JSON.parse(text),
    text: async () => text,
  });
}

/** A well-formed minimal plan. */
function validPlan(entries = []) {
  return { card: null, entries };
}

function entry(overrides = {}) {
  return {
    book: "book-a",
    uid: "3",
    content: "lore",
    insertionOrder: -1,
    ...overrides,
  };
}

test("a well-formed 200 is returned as a plan", async () => {
  const got = await resolveInjections(
    {},
    { ...OPTIONS, fetchImpl: respondWith({ json: validPlan([entry()]) }) },
  );
  assert.deepEqual(got, { card: null, entries: [entry()] });
});

test("an absent card is read as no card", async () => {
  // A service that omits the key rather than sending null still works.
  const got = await resolveInjections(
    {},
    { ...OPTIONS, fetchImpl: respondWith({ json: { entries: [] } }) },
  );
  assert.deepEqual(got, { card: null, entries: [] });
});

test("a fully-formed card survives verbatim", async () => {
  const card = { name: "米雪儿·李", systemText: "【角色描述】…" };
  const got = await resolveInjections(
    {},
    { ...OPTIONS, fetchImpl: respondWith({ json: { card, entries: [] } }) },
  );
  assert.deepEqual(got.card, card);
});

test("a symbolic uid is preserved, not coerced", async () => {
  // uid is an identity, and hand-authored books use slugs. Coercing it to a
  // number would collapse distinct entries into one dedupe token.
  const got = await resolveInjections(
    {},
    {
      ...OPTIONS,
      fetchImpl: respondWith({ json: validPlan([entry({ uid: "intro-a" })]) }),
    },
  );
  assert.equal(got.entries[0].uid, "intro-a");
});

test("HTTP statuses map onto the documented kinds", async () => {
  const cases = [
    [400, "bad-request"],
    [401, "unauthorized"],
    [404, "not-found"],
    [409, "bad-request"],
    [500, "unavailable"],
    [503, "unavailable"],
  ];
  for (const [status, kind] of cases) {
    const got = await resolveInjections(
      {},
      { ...OPTIONS, fetchImpl: respondWith({ status, body: "nope" }) },
    );
    assert.equal(got.kind, kind, `status ${status}`);
    assert.equal(got.status, status);
  }
});

test("a network error is unavailable, never a throw", async () => {
  const got = await resolveInjections(
    {},
    {
      ...OPTIONS,
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    },
  );
  assert.equal(got.kind, "unavailable");
  assert.match(got.message, /ECONNREFUSED/);
});

test("a timeout is unavailable", async () => {
  // The call sits inside a synchronous host waterfall, so a stalled service must
  // surface as a failure rather than holding the turn open. Driven off the real
  // signal the client passes, but resolved deterministically so the test cannot
  // hang if the abort wiring regresses.
  const got = await resolveInjections(
    {},
    {
      ...OPTIONS,
      timeoutMs: 10,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          if (init.signal.aborted) {
            reject(init.signal.reason ?? new Error("aborted"));
            return;
          }
          init.signal.addEventListener("abort", () =>
            reject(init.signal.reason ?? new Error("aborted")),
          );
          // Backstop: never leave the promise pending.
          setTimeout(() => reject(new Error("timed out without abort")), 2000);
        }),
    },
  );
  assert.equal(got.kind, "unavailable");
});

test("the client passes an abort signal to fetch", async () => {
  // Without a signal there is no timeout at all, and a hung service would stall
  // the host waterfall indefinitely.
  let seenSignal;
  await resolveInjections(
    {},
    {
      ...OPTIONS,
      fetchImpl: async (_url, init) => {
        seenSignal = init.signal;
        return await respondWith({ json: validPlan() })();
      },
    },
  );
  assert.ok(seenSignal, "fetch must receive a signal");
  assert.equal(typeof seenSignal.addEventListener, "function");
});

test("a 200 that is not valid JSON is bad-request", async () => {
  const got = await resolveInjections(
    {},
    { ...OPTIONS, fetchImpl: respondWith({ body: "<html>oops</html>" }) },
  );
  assert.equal(got.kind, "bad-request");
  assert.equal(got.status, 200);
});

test("malformed 200 bodies are bad-request, not silently empty", async () => {
  const malformed = [
    { name: "not an object", json: 42 },
    { name: "null body", json: null },
    { name: "entries missing", json: { card: null } },
    { name: "entries not an array", json: { entries: "none" } },
    { name: "null entry element", json: { entries: [null] } },
    { name: "entry missing book", json: validPlan([{ uid: "1", content: "x", insertionOrder: 0 }]) },
    { name: "entry missing uid", json: validPlan([{ book: "b", content: "x", insertionOrder: 0 }]) },
    { name: "empty uid", json: validPlan([entry({ uid: "" })]) },
    { name: "numeric uid", json: validPlan([entry({ uid: 3 })]) },
    { name: "content not a string", json: validPlan([entry({ content: 42 })]) },
    { name: "insertionOrder missing", json: validPlan([{ book: "b", uid: "1", content: "x" }]) },
    { name: "insertionOrder not a number", json: validPlan([entry({ insertionOrder: "-1" })]) },
    { name: "insertionOrder not finite", json: validPlan([entry({ insertionOrder: null })]) },
    { name: "key wrong type", json: validPlan([entry({ key: 7 })]) },
    { name: "card missing systemText", json: { card: { name: "A" }, entries: [] } },
    { name: "card not an object", json: { card: "Aria", entries: [] } },
  ];

  for (const { name, json } of malformed) {
    const got = await resolveInjections(
      {},
      { ...OPTIONS, fetchImpl: respondWith({ json }) },
    );
    assert.equal(got.kind, "bad-request", name);
    assert.equal(got.status, 200, name);
    assert.equal(got.entries, undefined, `${name} must not look like a plan`);
  }
});

test("a null key is tolerated (constant entries carry none)", async () => {
  const got = await resolveInjections(
    {},
    { ...OPTIONS, fetchImpl: respondWith({ json: validPlan([entry({ key: null })]) }) },
  );
  assert.equal(got.entries.length, 1);
});

test("an unconfigured endpoint returns null rather than calling out", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
  };
  assert.equal(
    await resolveInjections({}, { baseUrl: "", apiKey: "k", fetchImpl }),
    null,
  );
  assert.equal(
    await resolveInjections({}, { baseUrl: "http://x", apiKey: "", fetchImpl }),
    null,
  );
  assert.equal(called, false);
});

test("the request carries the contract's headers and path", async () => {
  let seenUrl;
  let seenInit;
  await resolveInjections(
    { probe: "hello", worldbookIds: ["book-a"] },
    {
      ...OPTIONS,
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenInit = init;
        return (await respondWith({ json: validPlan() })());
      },
    },
  );

  assert.equal(seenUrl, "http://127.0.0.1:44777/v1/injections:resolve");
  assert.equal(seenInit.method, "POST");
  assert.equal(seenInit.headers["Authorization"], `Bearer ${OPTIONS.apiKey}`);
  assert.equal(seenInit.headers["X-Starry-Api-Version"], "1");
  assert.equal(seenInit.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(seenInit.body), {
    probe: "hello",
    worldbookIds: ["book-a"],
  });
});
