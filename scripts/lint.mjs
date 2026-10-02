#!/usr/bin/env node
/**
 * Minimal static gate for @starry/dsh-plugin.
 *
 * Deliberately NOT ESLint / typescript-eslint: those are heavyweight and this
 * repo has a small, self-contained `src/`. We already ship the TypeScript
 * compiler as a dev dependency, so we use its real AST and type checker to
 * enforce three rules that the fail-open design depends on:
 *
 *   1. no-empty-block
 *        A `{}` with zero statements is almost always an accidental swallow.
 *   2. no-unused-caught-error
 *        `catch (e) { return null; }` declares the error and then throws it
 *        away — a silent failure. Either use the error (log/classify it) or
 *        drop the binding and write an explicit `catch {`.
 *   3. no-floating-promises
 *        An ExpressionStatement whose callee returns a Promise must be
 *        `await`ed, `void`ed, returned, or `.catch()`-chained.
 *
 * `node scripts/lint.mjs --self-test` writes fixtures to TEMP, runs the same
 * checks against them, and asserts each rule fires on a bad fixture and does
 * NOT fire on the matching good fixture. This proves the gate is not green
 * for the wrong reason (e.g. visiting zero files on Windows).
 */
import { readdirSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const repoRoot = join(dirname(dirname(fileURLToPath(import.meta.url))));
const srcDir = toPosix(join(repoRoot, "src"));

function dirname(p) {
  // Tiny equivalent of node:path.dirname to avoid an extra import.
  const up = p.replace(/[\\/][^\\/]*$/, "");
  return up === p ? "." : up;
}

/** Normalize to forward-slash form so Windows drive letters do not break `startsWith`. */
function toPosix(p) {
  return p.split("\\").join("/");
}

/** Every .ts file under `dir`, as POSIX absolute paths. */
function listTsFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) out.push(toPosix(full));
    }
  };
  walk(dir);
  return out;
}

/**
 * Run the three rules over a given set of TS files.
 *
 * Returns `{ violations, visited }` — `visited` is the number of source files
 * actually walked, so a caller can assert the gate looked at what it thinks it
 * did (a Windows path bug previously made this 0 while still exiting 0).
 */
export function lintFiles(fileNames) {
  if (fileNames.length === 0) return { violations: ["lint: no input files"], visited: 0 };

  const scratchOut = mkdtempSync(join(tmpdir(), "starry-dsh-lint-"));
  try {
    const tsconfigPath = join(repoRoot, "tsconfig.json");
    const parsed = ts.readConfigFile(tsconfigPath, (p) => readFileSync(p, "utf8"));
    const config = ts.parseJsonConfigFileContent(parsed.config, ts.sys, repoRoot);
    config.options.outDir = scratchOut;
    config.options.noEmit = false;
    // Fixtures (self-test) live outside `src/`; rootDir would reject them.
    delete config.options.rootDir;
    config.options.declaration = false;
    config.options.incremental = false;
    config.options.composite = false;

    const program = ts.createProgram({
      rootNames: fileNames,
      options: config.options,
      setParentNodes: true,
    });
    const checker = program.getTypeChecker();

    const violations = [];
    let visited = 0;

    const rel = (sf) => relative(repoRoot, sf.fileName).split("\\").join("/");
    const lineOf = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const isPromiseType = (type) => checker.getPromisedTypeOfPromise(type) !== undefined;

    /**
     * Does `binding` appear in a *meaningful* position inside `root`?
     *
     * A bare `e;` expression statement is a no-op that exists only to make
     * the text "reference" the binding — it does NOT log, rethrow, classify,
     * or otherwise handle the error. We treat that as not-a-use so that
     * `catch (e) { e; return null; }` still trips this rule.
     *
     * `void e;` is different: the `void` operator is an explicit
     * "I acknowledge and discard this value" and is accepted (it is the
     * recommended alternative to a binding at all).
     */
    function bindingUsed(root, binding) {
      let found = false;
      const walk = (node) => {
        if (found) return;
        // Skip a standalone `e;` expression statement — it references the
        // binding but does nothing with it.
        if (
          ts.isExpressionStatement(node)
          && ts.isIdentifier(node.expression)
          && node.expression.text === binding
        ) {
          return;
        }
        if (ts.isIdentifier(node) && node.text === binding) {
          found = true;
          return;
        }
        ts.forEachChild(node, walk);
      };
      walk(root);
      return found;
    }

    for (const sf of program.getSourceFiles()) {
      if (!toPosix(sf.fileName).startsWith(srcDir) && !fileNames.includes(toPosix(sf.fileName))) {
        continue;
      }
      visited += 1;
      const walk = (node) => {
        // Rule 1: empty block. An empty body of a function/arrow/method is a
        // deliberate no-op callback (e.g. `onChange: () => {}`) and allowed;
        // an empty block after catch/if/else/loop or a bare `{}` is the swallow
        // we want to flag.
        if (ts.isBlock(node) && node.statements.length === 0) {
          const parent = node.parent;
          const fnLike =
            ts.isFunctionDeclaration(parent)
            || ts.isFunctionExpression(parent)
            || ts.isArrowFunction(parent)
            || ts.isMethodDeclaration(parent)
            || ts.isConstructorDeclaration(parent)
            || ts.isGetAccessorDeclaration(parent)
            || ts.isSetAccessorDeclaration(parent);
          if (!fnLike) {
            violations.push(`${rel(sf)}:${lineOf(sf, node)}  no-empty-block: empty {} block`);
          }
        }

        // Rule 2: caught error declared but never referenced.
        if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) {
          const name = node.variableDeclaration.name;
          if (ts.isIdentifier(name) && !bindingUsed(node.block, name.text)) {
            violations.push(
              `${rel(sf)}:${lineOf(sf, node)}  no-unused-caught-error: `
              + `catch (\`${name.text}\`) never reads it — log it or drop the binding`,
            );
          }
        }

        // Rule 3: floating promise expression statement.
        if (ts.isExpressionStatement(node) && !ts.isAwaitExpression(node)) {
          const expr = node.expression;
          let ok = ts.isVoidExpression(expr);
          if (
            !ok
            && ts.isCallExpression(expr)
            && ts.isPropertyAccessExpression(expr.expression)
            && (expr.expression.name.text === "then" || expr.expression.name.text === "catch")
          ) {
            ok = true;
          }
          if (!ok && (ts.isCallExpression(expr) || ts.isNewExpression(expr))) {
            if (isPromiseType(checker.getTypeAtLocation(expr))) {
              violations.push(
                `${rel(sf)}:${lineOf(sf, node)}  no-floating-promises: `
                + `promise result discarded — await, void, return, or .catch() it`,
              );
            }
          }
        }

        ts.forEachChild(node, walk);
      };
      walk(sf);
    }

    return { violations, visited };
  } finally {
    try {
      rmSync(scratchOut, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

// ---------------------------------------------------------------- self-test --
function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "starry-dsh-lint-selftest-"));
  // The fixtures must live under srcDir-style root for the visitor filter; we
  // therefore point the filter at this temp root by passing the files
  // explicitly (the `fileNames.includes` branch accepts them).
  //
  // Each fixture is `{ name, code, rule, expect }`:
  //   expect: "bad"  -> must produce a violation matching `rule`
  //           "good" -> must NOT produce a violation matching `rule`
  const fixtures = [
    // --- no-empty-block -------------------------------------------------
    {
      name: "empty-block-bad",
      rule: "no-empty-block",
      expect: "bad",
      code: "async function f() { try { await Promise.resolve(1); } catch {} }",
    },
    {
      name: "empty-block-good",
      rule: "no-empty-block",
      expect: "good",
      code: "async function f() { try { await Promise.resolve(1); } catch { /* logged */ void 0; } }",
    },

    // --- no-unused-caught-error ----------------------------------------
    {
      name: "unused-caught-plain-bad",
      rule: "no-unused-caught-error",
      expect: "bad",
      code: "async function f() { try { await Promise.resolve(1); } catch (e) { return; } }",
    },
    // The circumvention this gate was extended to catch: reference `e` in a
    // no-op expression statement, then return a constant.
    {
      name: "unused-caught-bare-ref-bad",
      rule: "no-unused-caught-error",
      expect: "bad",
      code: "async function f() { try { await Promise.resolve(1); } catch (e) { e; return null; } }",
    },
    // `void e;` is an explicit acknowledgment and stays allowed.
    {
      name: "unused-caught-void-good",
      rule: "no-unused-caught-error",
      expect: "good",
      code: "async function f() { try { await Promise.resolve(1); } catch (e) { void e; } }",
    },
    // Real logging must not be flagged.
    {
      name: "unused-caught-log-good",
      rule: "no-unused-caught-error",
      expect: "good",
      code: "declare const log: { error(x: unknown): void };"
        + "async function f() { try { await Promise.resolve(1); } catch (e) { log.error(e); } }",
    },
    // Rethrow must not be flagged.
    {
      name: "unused-caught-rethrow-good",
      rule: "no-unused-caught-error",
      expect: "good",
      code: "async function f() { try { await Promise.resolve(1); } catch (e) { throw e; } }",
    },
    // Wrapping with `cause` must not be flagged.
    {
      name: "unused-caught-cause-good",
      rule: "no-unused-caught-error",
      expect: "good",
      code: "async function f() { try { await Promise.resolve(1); } catch (e) { throw new Error('x', { cause: e }); } }",
    },
    // Report-then-fallback must not be flagged.
    {
      name: "unused-caught-report-fallback-good",
      rule: "no-unused-caught-error",
      expect: "good",
      code: "declare function report(x: unknown): void;"
        + "async function f() { try { return await Promise.resolve(1); } catch (e) { report(e); return null; } }",
    },

    // --- no-floating-promises ------------------------------------------
    {
      name: "floating-promise-bad",
      rule: "no-floating-promises",
      expect: "bad",
      code: "declare function p(): Promise<void>; async function f() { p(); }",
    },
    {
      name: "floating-promise-good",
      rule: "no-floating-promises",
      expect: "good",
      code: "declare function p(): Promise<void>;"
        + "async function f() { await p(); void p(); return p(); p().catch(() => {}); }",
    },
    // Promise complete/error handlers via .then(fulfilled, rejected) must
    // not be flagged as floating.
    {
      name: "floating-promise-then-handlers-good",
      rule: "no-floating-promises",
      expect: "good",
      code: "declare function p(): Promise<void>;"
        + "declare function onDone(): void;"
        + "declare function onErr(e: unknown): void;"
        + "function f() { p().then(onDone, onErr); }",
    },
  ];

  let failures = 0;
  for (const fx of fixtures) {
    const file = join(dir, `${fx.name}.ts`);
    writeFileSync(file, fx.code, "utf8");
    const result = lintFiles([toPosix(file)]);
    const hit = result.violations.some((v) => v.includes(fx.rule));

    if (fx.expect === "bad" && !hit) {
      console.error(`self-test FAIL: ${fx.name} — expected ${fx.rule} to fire, but did not`);
      console.error("  violations:", result.violations);
      failures += 1;
    }
    if (fx.expect === "good" && hit) {
      console.error(`self-test FAIL: ${fx.name} — FALSE-POSITIVE on ${fx.rule}`);
      console.error("  violations:", result.violations);
      failures += 1;
    }
    if (result.visited !== 1) {
      console.error(`self-test FAIL: ${fx.name} — visited ${result.visited}, expected 1`);
      failures += 1;
    }
  }

  rmSync(dir, { recursive: true, force: true });
  if (failures > 0) {
    console.error(`lint self-test: ${failures} failure(s)`);
    process.exit(1);
  }
  console.error(
    `lint self-test: ok — ${fixtures.length} fixtures across 3 rules, `
    + `bad fire / good clean / visited=1 each`,
  );
}

// ------------------------------------------------------------------- main ---
if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const files = listTsFiles(join(repoRoot, "src"));
  const { violations, visited } = lintFiles(files);
  console.error(`lint: visited ${visited} source file(s)`);
  if (violations.length > 0) {
    console.error(`lint: ${violations.length} violation(s):`);
    for (const v of violations) console.error("  " + v);
    process.exit(1);
  }
  console.error(`lint: ok — ${files.length} source files, 0 violations`);
}
