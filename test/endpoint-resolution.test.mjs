/**
 * Endpoint resolution: precedence and the half-pair rule.
 *
 * Both are easy to "simplify" later into something that looks equivalent but
 * degrades silently — passing a keyless override through would draw a 401 that
 * the middleware's fail-open swallows, leaving the user with no injection and
 * nothing on screen explaining why. These tests pin the behaviour.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveEndpoint } from "../lib/dsh/index.js";

/** Minimal settings section; only the endpoint pair matters here. */
function settings(baseUrl = "", apiKey = "") {
  return {
    defaultCharacterCardId: "",
    defaultWorldbookIds: [],
    injectRatio: 0.7,
    baseUrl,
    apiKey,
    bindings: {},
  };
}

/** A discovery stub standing in for the file the Starry app writes. */
function discoveryReturning(value) {
  return { discover: () => value };
}

/** Collects warnings so the "reported, not silent" claim can be asserted. */
function recordingCtx() {
  const warnings = [];
  return { warnings, logger: { warn: (m) => warnings.push(m), info: () => {} } };
}

const DISCOVERED = { baseUrl: "http://127.0.0.1:44777", apiKey: "from-file", port: 44777 };

test("settings override wins over both config and discovery", () => {
  const ctx = recordingCtx();
  const got = resolveEndpoint(
    settings("http://10.0.0.5:9000", "key-from-settings"),
    { baseUrl: "http://config:1", apiKey: "key-from-config" },
    discoveryReturning(DISCOVERED),
    ctx,
  );
  assert.deepEqual(got, { baseUrl: "http://10.0.0.5:9000", apiKey: "key-from-settings" });
  assert.equal(ctx.warnings.length, 0);
});

test("cordis config is used when settings are empty", () => {
  const ctx = recordingCtx();
  const got = resolveEndpoint(
    settings(),
    { baseUrl: "http://config:1", apiKey: "key-from-config" },
    discoveryReturning(DISCOVERED),
    ctx,
  );
  assert.deepEqual(got, { baseUrl: "http://config:1", apiKey: "key-from-config" });
});

test("discovery is used when nothing is configured by hand", () => {
  const ctx = recordingCtx();
  const got = resolveEndpoint(settings(), {}, discoveryReturning(DISCOVERED), ctx);
  assert.equal(got, DISCOVERED);
  assert.equal(ctx.warnings.length, 0);
});

test("a base URL without a key falls through to discovery and warns", () => {
  const ctx = recordingCtx();
  const got = resolveEndpoint(
    settings("http://10.0.0.5:9000", ""),
    {},
    discoveryReturning(DISCOVERED),
    ctx,
  );
  // Crucially NOT the half-filled override: that would 401 and be swallowed.
  assert.equal(got, DISCOVERED);
  assert.equal(ctx.warnings.length, 1);
  assert.match(ctx.warnings[0], /apiKey is empty/);
});

test("a key without a base URL also falls through and warns", () => {
  const ctx = recordingCtx();
  const got = resolveEndpoint(settings("", "lonely-key"), {}, discoveryReturning(DISCOVERED), ctx);
  assert.equal(got, DISCOVERED);
  assert.equal(ctx.warnings.length, 1);
  assert.match(ctx.warnings[0], /baseUrl is empty/);
});

test("whitespace-only values count as empty, not as a configured override", () => {
  const ctx = recordingCtx();
  const got = resolveEndpoint(settings("   ", "  "), {}, discoveryReturning(DISCOVERED), ctx);
  assert.equal(got, DISCOVERED);
  // Neither field is really filled, so this is not a half pair worth warning about.
  assert.equal(ctx.warnings.length, 0);
});

test("values are trimmed before use, so a stray space cannot break the URL", () => {
  const ctx = recordingCtx();
  const got = resolveEndpoint(
    settings("  http://10.0.0.5:9000  ", "  key  "),
    {},
    discoveryReturning(DISCOVERED),
    ctx,
  );
  assert.deepEqual(got, { baseUrl: "http://10.0.0.5:9000", apiKey: "key" });
});

test("null discovery with no override yields null, so the caller fails open", () => {
  const ctx = recordingCtx();
  assert.equal(resolveEndpoint(settings(), {}, discoveryReturning(null), ctx), null);
});

test("the same misconfiguration is reported once, not on every request", () => {
  const ctx = recordingCtx();
  const half = settings("http://10.0.0.5:9000", "");
  const d = discoveryReturning(DISCOVERED);
  // Simulates repeated requests against an unchanged bad configuration.
  resolveEndpoint(half, {}, d, ctx);
  resolveEndpoint(half, {}, d, ctx);
  resolveEndpoint(half, {}, d, ctx);
  assert.equal(ctx.warnings.length, 1, "a per-request log line would flood the console");
});
