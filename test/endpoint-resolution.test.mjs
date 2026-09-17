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

import { homedir } from "node:os";
import { join } from "node:path";

import { resolveEndpoint } from "../lib/dsh/index.js";
import { defaultEndpointFilePaths } from "../lib/client/index.js";

/** Minimal settings section; only the endpoint pair matters here. */
function settings(baseUrl = "", apiKey = "") {
  return {
    injectRatio: 0.7,
    baseUrl,
    apiKey,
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

/**
 * Linux discovery paths.
 *
 * The writer (starry_injection_service EndpointDiscoveryFile) resolves
 * $XDG_CONFIG_HOME/Starry/endpoint.json, else ~/.config/Starry/endpoint.json.
 * This side used to lump Linux into the darwin branch, so its only candidates
 * were ~/Library/Application Support and the ~/.starry dev fallback. The two
 * sets did not intersect, so discovery on Linux always returned null -- and
 * because both injection seams fail open, the user saw no error, just a
 * character answering without its card.
 *
 * process.platform is read at call time, so it can be stubbed per test; these
 * therefore assert the Linux contract while running on any host.
 */
function withPlatform(value, env, run) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const xdg = process.env.XDG_CONFIG_HOME;
  Object.defineProperty(process, "platform", { value, configurable: true });
  if (env === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = env;
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", platform);
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
  }
}

test("linux honours XDG_CONFIG_HOME, matching how the app writes the file", () => {
  const paths = withPlatform("linux", "/tmp/xdg", () => defaultEndpointFilePaths());
  assert.equal(paths[0], join("/tmp/xdg", "Starry", "endpoint.json"));
});

test("linux falls back to ~/.config/Starry when XDG_CONFIG_HOME is unset", () => {
  const paths = withPlatform("linux", undefined, () => defaultEndpointFilePaths());
  assert.equal(paths[0], join(homedir(), ".config", "Starry", "endpoint.json"));
});

test("a blank XDG_CONFIG_HOME is treated as unset, as the writer does", () => {
  const paths = withPlatform("linux", "   ", () => defaultEndpointFilePaths());
  // Not join("   ", ...): a whitespace value is not a directory.
  assert.equal(paths[0], join(homedir(), ".config", "Starry", "endpoint.json"));
});

test("linux never offers the macOS Application Support path", () => {
  const paths = withPlatform("linux", "/tmp/xdg", () => defaultEndpointFilePaths());
  assert.equal(
    paths.some((p) => p.includes("Application Support")),
    false,
    "that path is what made Linux discovery return null",
  );
});

test("the ~/.starry dev fallback is kept last on linux", () => {
  const paths = withPlatform("linux", "/tmp/xdg", () => defaultEndpointFilePaths());
  assert.equal(paths[paths.length - 1], join(homedir(), ".starry", "endpoint.json"));
});

test("darwin still resolves Application Support, so the fix is scoped", () => {
  const paths = withPlatform("darwin", undefined, () => defaultEndpointFilePaths());
  assert.equal(
    paths[0],
    join(homedir(), "Library", "Application Support", "Starry", "endpoint.json"),
  );
});