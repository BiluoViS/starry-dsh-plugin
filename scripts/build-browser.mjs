/** Deterministic DSH browser artifact generator. Host dependencies stay in host require(). */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import ts from "typescript";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sourcePath = resolve(root, "src/browser/index.cjs");
const bundlePath = resolve(root, "client/index.js");
const header = [
  "/** Generated from src/browser/index.cjs by scripts/build-browser.mjs.",
  " * Do not edit this artifact; npm run build regenerates the DSH host entry.",
  " */",
  "window.__ModuleLoader__.load({",
  '  id: "@starry/dsh-plugin",',
  "  factory: (require) => {",
  "    var module = { exports: {} };",
  "    var exports = module.exports;",
].join("\n") + "\n";
const footer = "    return module.exports;\n  }\n});\n";

// The only resolver in the emitted browser factory is the host's injected
// require(). A local module graph or computed resolver would not be bundled.
// Use the already locked compiler's AST, not a text pattern that can mistake
// comments for imports or overlook paths, escapes, and aliases.
function assertHostModuleDependencies(text) {
  const file = ts.createSourceFile("browser.cjs", text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  const invalid = () => { throw new Error("Browser module must not contain local requires, computed imports, aliases, or a nested host loader"); };
  const bareHostPackage = value => {
    const parts = value.split("/");
    const name = /^[A-Za-z0-9_~][A-Za-z0-9._~-]*$/;
    if (parts[0]?.startsWith("@")) {
      if (!name.test(parts[0].slice(1)) || parts.length < 2) return false;
      parts.shift();
    }
    return parts.length > 0 && parts.every(part => name.test(part));
  };
  const visit = node => {
    if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) ||
        ts.isExportDeclaration(node) && node.moduleSpecifier ||
        ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) invalid();
    if (ts.isIdentifier(node) && node.text === "require") {
      const call = node.parent;
      if (!ts.isCallExpression(call) || call.expression !== node || call.arguments.length !== 1 ||
          !ts.isStringLiteral(call.arguments[0]) || !bareHostPackage(call.arguments[0].text)) invalid();
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) &&
        node.argumentExpression.text === "require") invalid();
    if ((ts.isIdentifier(node) || ts.isStringLiteral(node)) && node.text === "__ModuleLoader__") invalid();
    ts.forEachChild(node, visit);
  };
  visit(file);
}
export function renderBrowserBundle(source) {
  if (typeof source !== "string") throw new TypeError("Browser module source must be text");
  const text = source.replace(/\r\n/g, "\n");
  if (!text.endsWith("\n") || text.includes("\r") || text.startsWith("\ufeff")) {
    throw new Error("Browser module must use UTF-8 LF text ending with a newline");
  }
  assertHostModuleDependencies(text);
  if (!/\bmodule\.exports\s*=/.test(text)) {
    throw new Error("Browser module must export its DSH plugin API");
  }
  const output = header + text + footer;
  // Parse only; the module is executed exclusively by the real host or test fixture.
  new Script(output, { filename: "client/index.js" });
  return output;
}

export function verifyBrowserBundle(source, emitted) {
  const expected = Buffer.from(renderBrowserBundle(source), "utf8");
  if (!Buffer.from(emitted).equals(expected)) {
    throw new Error("Browser artifact is missing or stale; run npm run build");
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
    throw new Error("Usage: node scripts/build-browser.mjs [--check]");
  }
  const text = readFileSync(sourcePath, "utf8");
  if (args[0] === "--check") {
    verifyBrowserBundle(text, readFileSync(bundlePath));
    return;
  }
  const output = renderBrowserBundle(text);
  mkdirSync(dirname(bundlePath), { recursive: true });
  const temp = bundlePath + "." + process.pid + ".tmp";
  try {
    writeFileSync(temp, output, { encoding: "utf8", flag: "wx" });
    renameSync(temp, bundlePath);
  } finally {
    rmSync(temp, { force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
