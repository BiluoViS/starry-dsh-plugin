// Health probe: the four states, and what each transport outcome maps onto.
//
// The state worth the most scrutiny is `not-signed-in`, which arrives as a 200.
// Treating it as an error here would collapse it back into "unreachable" — the
// exact ambiguity the endpoint exists to remove — so several tests below pin
// that it survives as its own state.

import { strict as assert } from "node:assert";
import test from "node:test";

import { checkHealth } from "../lib/client/health.js";

const BASE = { baseUrl: "http://127.0.0.1:44777", apiKey: "sk-starry-test" };

function jsonResponse(status, body) {
  return async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
}

test("a ready service reports its account and counts", async () => {
  const health = await checkHealth({
    ...BASE,
    fetchImpl: jsonResponse(200, {
      status: "ready",
      account: { displayName: "宋俊锋", accountRef: "a1b2c3d4" },
      assets: { characterCards: 12, worldbooks: 4 },
    }),
  });

  assert.equal(health.state, "ready");
  assert.equal(health.account.displayName, "宋俊锋");
  assert.equal(health.account.accountRef, "a1b2c3d4");
  assert.equal(health.assets.characterCards, 12);
  assert.equal(health.assets.worldbooks, 4);
  assert.ok(health.checkedAt > 0);
});

test("signed out is its own state, not an error", async () => {
  const health = await checkHealth({
    ...BASE,
    fetchImpl: jsonResponse(200, { status: "not-signed-in" }),
  });

  assert.equal(health.state, "not-signed-in");
  assert.equal(health.account, undefined);
  assert.equal(health.assets, undefined);
});

test("an empty library is still ready, with zero counts", async () => {
  // Distinct from unreachable: the advice is "import something", not "start the
  // app", and both otherwise present as "nothing was injected".
  const health = await checkHealth({
    ...BASE,
    fetchImpl: jsonResponse(200, {
      status: "ready",
      account: { displayName: "new", accountRef: "ffff" },
      assets: { characterCards: 0, worldbooks: 0 },
    }),
  });

  assert.equal(health.state, "ready");
  assert.equal(health.assets.characterCards, 0);
  assert.equal(health.assets.worldbooks, 0);
});

test("401 is unauthorized, distinct from offline", async () => {
  const health = await checkHealth({
    ...BASE,
    fetchImpl: async () => new Response("", { status: 401 }),
  });

  assert.equal(health.state, "unauthorized");
});

test("a refused connection is offline, never a throw", async () => {
  const health = await checkHealth({
    ...BASE,
    fetchImpl: async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:44777");
    },
  });

  assert.equal(health.state, "offline");
  assert.match(health.message, /ECONNREFUSED/);
});

test("a timeout is offline", async () => {
  // Driven off the real signal the client passes, but resolved deterministically
  // so the test cannot hang if the abort wiring regresses.
  const health = await checkHealth({
    ...BASE,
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
  });

  assert.equal(health.state, "offline");
});

test("an unexpected status is offline", async () => {
  const health = await checkHealth({
    ...BASE,
    fetchImpl: async () => new Response("", { status: 500 }),
  });

  assert.equal(health.state, "offline");
  assert.match(health.message, /500/);
});

test("a malformed body is offline, not a half-read reading", async () => {
  const health = await checkHealth({
    ...BASE,
    fetchImpl: async () =>
      new Response("not json", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });

  assert.equal(health.state, "offline");
});

test("ready without usable asset counts is rejected", async () => {
  // Rendering "connected" with no counts is worse than saying the reading is
  // unusable: the user would trust a status bar that is lying.
  //
  // Note what is NOT in this list any more: a ready body carrying assets but
  // no account. That is how a signed-out app serving from the device library
  // answers, and rejecting it reported a working Starry as offline.
  for (const body of [
    { status: "ready" },
    { status: "ready", account: { displayName: "x" } },
    { status: "ready", account: { displayName: "x", accountRef: "y" } },
    {
      status: "ready",
      account: { displayName: "x", accountRef: "y" },
      assets: { characterCards: "12", worldbooks: 4 },
    },
  ]) {
    const health = await checkHealth({ ...BASE, fetchImpl: jsonResponse(200, body) });
    assert.equal(health.state, "offline", JSON.stringify(body));
  }
});

test("ready with counts but no account is ready, serving the device library", async () => {
  // Readiness is about assets, not identity. A card imported while signed out
  // lives in the device library and injects fine, so the only honest answer is
  // ready -- with no account, because there is none to name.
  const health = await checkHealth({
    ...BASE,
    fetchImpl: jsonResponse(200, {
      status: "ready",
      assets: { characterCards: 3, worldbooks: 1 },
    }),
  });

  assert.equal(health.state, "ready");
  assert.equal(health.account, undefined);
  assert.equal(health.assets.characterCards, 3);
  assert.equal(health.assets.worldbooks, 1);
});

test("a malformed account on an otherwise ready body is dropped, not fatal", async () => {
  // The counts are what readiness rests on. A half-written account object is
  // not worth failing the whole reading over, and showing a blank name would
  // be worse than showing none.
  const health = await checkHealth({
    ...BASE,
    fetchImpl: jsonResponse(200, {
      status: "ready",
      account: { displayName: "x" },
      assets: { characterCards: 2, worldbooks: 0 },
    }),
  });

  assert.equal(health.state, "ready");
  assert.equal(health.account, undefined);
  assert.equal(health.assets.characterCards, 2);
});

test("an unknown status literal is offline", async () => {
  const health = await checkHealth({
    ...BASE,
    fetchImpl: jsonResponse(200, { status: "rebooting" }),
  });

  assert.equal(health.state, "offline");
});

test("an unconfigured endpoint is offline without calling out", async () => {
  let called = false;
  const health = await checkHealth({
    baseUrl: "",
    apiKey: "",
    fetchImpl: async () => {
      called = true;
      return new Response("{}", { status: 200 });
    },
  });

  assert.equal(health.state, "offline");
  assert.equal(called, false);
});

test("the probe carries the contract's headers, path and method", async () => {
  let seenUrl = "";
  let seenInit = null;
  await checkHealth({
    ...BASE,
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return new Response(JSON.stringify({ status: "not-signed-in" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  assert.equal(seenUrl, "http://127.0.0.1:44777/v1/health");
  assert.equal(seenInit.method, "GET");
  assert.equal(seenInit.headers.Authorization, "Bearer sk-starry-test");
  assert.equal(seenInit.headers["X-Starry-Api-Version"], "1");
  assert.ok(seenInit.signal);
});
