/**
 * Endpoint discovery: missing vs corrupt/unreadable, and fall-through.
 *
 * Before this change a corrupt OR unreadable candidate made `discover()`
 * return null immediately — it never looked at the next candidate. On Windows
 * the primary path lives under %APPDATA% and `~/.starry` is a real fallback,
 * so one bad file silently killed discovery forever, presenting as "no
 * injection" with no log line. These tests pin the two fixes:
 *
 *   1. corrupt / unreadable candidates are reported (onBadCandidate) AND the
 *      loop continues to the next candidate;
 *   2. a totally missing candidate list reports nothing (that is "Starry not
 *      running", not a fault).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EndpointDiscovery } from "../lib/client/index.js";

function scratchDir() {
  return mkdtempSync(join(tmpdir(), "starry-discovery-"));
}

function writeJson(dir, name, value) {
  const p = join(dir, name);
  writeFileSync(p, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  return p;
}

test("missing candidates report no diagnosis and resolve to null", () => {
  const dir = scratchDir();
  try {
    const diagnoses = [];
    const d = new EndpointDiscovery(
      [join(dir, "a.json"), join(dir, "b.json")],
      { onBadCandidate: (x) => diagnoses.push(x) },
    );
    assert.equal(d.discover(), null);
    assert.deepEqual(diagnoses, [], "a missing file is not a fault worth logging");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a corrupt first candidate is reported AND the next valid one is used", () => {
  const dir = scratchDir();
  try {
    const bad = writeJson(dir, "primary.json", "{ this is not json");
    const good = writeJson(dir, "fallback.json", { port: 44777, apiKey: "from-fallback" });
    const diagnoses = [];
    const d = new EndpointDiscovery([bad, good], { onBadCandidate: (x) => diagnoses.push(x) });

    const ep = d.discover();
    assert.equal(ep?.apiKey, "from-fallback", "fall-through must reach the valid candidate");
    assert.equal(ep?.baseUrl, "http://127.0.0.1:44777");
    assert.deepEqual(diagnoses, [{ kind: "corrupt", index: 0 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("valid JSON with a wrong shape counts as corrupt, not missing", () => {
  const dir = scratchDir();
  try {
    const bad = writeJson(dir, "primary.json", { port: "not-a-number", apiKey: "" });
    const diagnoses = [];
    const d = new EndpointDiscovery([bad], { onBadCandidate: (x) => diagnoses.push(x) });
    assert.equal(d.discover(), null);
    assert.deepEqual(diagnoses, [{ kind: "corrupt", index: 0 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unreadable candidate (a directory) is reported and the loop continues", () => {
  const dir = scratchDir();
  try {
    // existsSync(dir) is true, statSync works, but readFileSync on a directory
    // throws EISDIR — the same shape as a permission-denied file.
    const asFile = join(dir, "not-a-file");
    mkdirSync(asFile);
    const good = writeJson(dir, "ok.json", { port: 5000, apiKey: "k" });
    const diagnoses = [];
    const d = new EndpointDiscovery([asFile, good], { onBadCandidate: (x) => diagnoses.push(x) });

    const ep = d.discover();
    assert.equal(ep?.port, 5000);
    assert.deepEqual(diagnoses, [{ kind: "unreadable", index: 0 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every bad candidate is reported, in order, before giving up", () => {
  const dir = scratchDir();
  try {
    const a = writeJson(dir, "a.json", "[1,2,3]"); // valid JSON, wrong shape
    const b = writeJson(dir, "b.json", "###"); // invalid JSON
    const diagnoses = [];
    const d = new EndpointDiscovery([a, b], { onBadCandidate: (x) => diagnoses.push(x) });
    assert.equal(d.discover(), null);
    assert.deepEqual(diagnoses, [
      { kind: "corrupt", index: 0 },
      { kind: "corrupt", index: 1 },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a valid first candidate short-circuits and reports nothing", () => {
  const dir = scratchDir();
  try {
    const good = writeJson(dir, "ok.json", { port: 1, apiKey: "good" });
    const diagnoses = [];
    const d = new EndpointDiscovery([good], { onBadCandidate: (x) => diagnoses.push(x) });
    assert.equal(d.discover()?.apiKey, "good");
    assert.deepEqual(diagnoses, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
