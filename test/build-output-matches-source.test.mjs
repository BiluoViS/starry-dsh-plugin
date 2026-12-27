/**
 * The compiled artifact must not be able to diverge from its source.
 *
 * Every other test file in this suite imports from `lib/`, not `src/`. That is
 * the load route the DSH host uses too (`package.json#main` is
 * `lib/dsh/index.js`), so testing the compiled output is correct. What it costs
 * is a failure mode with no symptom: `lib/` is gitignored build output, so on a
 * fresh clone it does not exist at all, and nothing in the test command used to
 * build it. `npm test` then failed with module-resolution errors that look like
 * a broken checkout rather than a missing build step -- and worse, a `lib/` left
 * over from an older source tree would let the whole suite pass green while
 * testing code that no longer matches `src/`.
 *
 * `pretest` now runs `tsc` before the suite, which is what actually fixes this.
 * This test is the guard that keeps the fix in place: it recompiles to a throw-
 * away directory and compares against the `lib/` the suite just imported. If
 * someone removes the `pretest` hook, or commits a source change without
 * rebuilding, the comparison fails here instead of silently validating stale
 * output.
 *
 * Deliberately compares emitted bytes rather than re-deriving behaviour: the
 * claim under test is "what ran is what `src/` currently says", and only the
 * bytes can establish that.
 */
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { renderBrowserBundle, verifyBrowserBundle } from "../scripts/build-browser.mjs";
import assert from "node:assert/strict";

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/** Every emitted file under `dir`, as repo-relative POSIX-ish keys. */
function emittedFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(dir, full).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

test("lib/ exists before the suite imports it", () => {
  // If `pretest` is gone and the clone is fresh, this is the honest error --
  // rather than seven module-resolution failures that read like a bad checkout.
  const libDir = join(repoRoot, "lib");
  assert.ok(
    statSync(libDir, { throwIfNoEntry: false })?.isDirectory(),
    "lib/ is missing: the build must run before the suite (see package.json pretest)",
  );
});

test("lib/ is exactly what the current src/ compiles to", () => {
  const scratch = mkdtempSync(join(tmpdir(), "starry-dsh-buildcheck-"));
  try {
    // Same tsconfig, different outDir: this is the current source's ground truth.
    execFileSync(
      process.execPath,
      [
        join(repoRoot, "node_modules", "typescript", "lib", "tsc.js"),
        "-p",
        join(repoRoot, "tsconfig.json"),
        "--outDir",
        scratch,
      ],
      { stdio: "pipe" },
    );

    const fresh = emittedFiles(scratch);
    const committed = emittedFiles(join(repoRoot, "lib"));

    assert.deepEqual(
      committed,
      fresh,
      "lib/ and src/ disagree on which files exist -- rebuild (npm run build)",
    );

    const drifted = fresh.filter(
      (rel) =>
        readFileSync(join(scratch, ...rel.split("/")), "utf8") !==
        readFileSync(join(repoRoot, "lib", ...rel.split("/")), "utf8"),
    );

    assert.deepEqual(
      drifted,
      [],
      `lib/ is stale relative to src/: ${drifted.join(", ")} -- rebuild (npm run build)`,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});


test("browser client is a fresh deterministic artifact of the single CJS module", () => {
  const source = readFileSync(join(repoRoot, "src/browser/index.cjs"), "utf8");
  const actual = readFileSync(join(repoRoot, "client/index.js"));
  verifyBrowserBundle(source, actual);
  assert.equal(renderBrowserBundle(source), renderBrowserBundle(source));
  assert.throws(() => verifyBrowserBundle(source, Buffer.concat([actual, Buffer.from("// drift")])),
    /stale/);
});

test("browser generator preserves the DSH factory host require and API", () => {
  const sample = '    module.exports = { host: require("react") };\n';
  let loaded;
  runInNewContext(renderBrowserBundle(sample), {
    window: { __ModuleLoader__: { load: entry => { loaded = entry; } } },
  });
  assert.equal(loaded.id, "@starry/dsh-plugin");
  const marker = {};
  const api = loaded.factory(name => {
    assert.equal(name, "react");
    return marker;
  });
  assert.equal(api.host, marker);
  assert.throws(() => renderBrowserBundle('    module.exports = require("./local.js");\n'),
    /local requires/);
});

test("browser dependency gate parses actual require calls and disallows a local module graph", () => {
  assert.doesNotThrow(() => renderBrowserBundle('    // require("../just-a-comment");\n    module.exports = { host: require("@deepseek-ai/dsh-client-ui-primitives"), react: require("react/jsx-runtime") };\n'));
  for (const expression of [
    'require("../local.js")', 'require("/absolute/local.js")', 'require("C:/local.js")',
    'require("file:///local.js")', 'require("react/../local.js")', 'require("\\x2e/local.js")',
    'require("./" + name)', 'require(`react${name}`)', 'require(name)',
    'module.require("react")', 'globalThis["require"]("react")',
    '(() => { const alias = require; return alias("./local.js"); })()', 'import("./local.js")',
    'window["__ModuleLoader__"]["load"]({})',
  ]) {
    assert.throws(() => renderBrowserBundle(`    module.exports = ${expression};\n`), /local requires/, expression);
  }
});
