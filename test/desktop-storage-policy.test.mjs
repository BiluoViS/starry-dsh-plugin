import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { patchDesktopBrowserStorage, desktopStoragePatch, readDesktopMain, verifyDesktopStorage } from "../scripts/desktop-storage-policy.mjs";

const source = [
  'import { createHash, randomUUID } from "node:crypto";',
  "var DesktopBrowserGuests = class {",
  "acquire(owner, workspace) {",
  "let partition;",
  "\t\t\tpartition = `dsh-sidebar-browser-${randomUUID()}`;",
  "return { partition };",
  "}",
  "};",
].join("\n");

test("host persistence patch changes only the partition allocation", () => {
  const patched = patchDesktopBrowserStorage(source);
  assert.ok(patched.includes("persist:starry-site-"));
  assert.ok(patched.includes('workspace.startsWith(starryPrefix)'));
  assert.ok(patched.includes("url.origin !== origin"));
  assert.equal(patchDesktopBrowserStorage(patched), patched);
  const originalPrefix = source.slice(0, source.indexOf("partition = `dsh-sidebar"));
  assert.ok(patched.startsWith(originalPrefix));
});

test("unknown or ambiguous host versions fail instead of receiving a guessed patch", () => {
  assert.throws(() => patchDesktopBrowserStorage("different host"), /Unrecognized/);
  assert.throws(() => patchDesktopBrowserStorage(source + source), /Unrecognized/);
});

test("review patch contains no credential transfer or lease-policy changes", () => {
  const patch = desktopStoragePatch(source);
  assert.ok(patch.startsWith("--- a/lib/main.js"));
  assert.ok(patch.includes("@@ -2,7 +2,15 @@"));
  assert.throws(() => desktopStoragePatch(patchDesktopBrowserStorage(source)), /already persistent/);
  assert.equal(patch.split("\n").filter(line => line.startsWith("-") && !line.startsWith("---")).length, 1);
  assert.equal(patch.includes("Authorization"), false);
  assert.equal(patch.includes("will-attach-webview"), false);
});

test("installed desktop allows separate page and consent leases in the same approved partition", {
  skip: !existsSync("/Applications/DeepSeek Harness.app/Contents/Resources/app.asar"),
}, async () => {
  const installed = readDesktopMain("/Applications/DeepSeek Harness.app/Contents/Resources/app.asar");
  await verifyDesktopStorage(installed, { persistent: false });
  await verifyDesktopStorage(patchDesktopBrowserStorage(installed));
});
