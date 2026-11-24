#!/usr/bin/env node
/**
 * Prepare the narrowly scoped host fix required by DSH 0.2.2.
 * Reads the installed archive, but never changes or re-signs an application.
 * The patch must be applied to the host bundle before packaging by its owner.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";

const assignment = "partition = `dsh-sidebar-browser-${randomUUID()}`;";
const replacement = [
  'const starryPrefix = "@starry/dsh-plugin:";',
  "if (workspace.startsWith(starryPrefix)) {",
  "\tconst origin = workspace.slice(starryPrefix.length);",
  "\tconst url = new URL(origin);",
  '\tif (!["http:", "https:"].includes(url.protocol) || url.origin !== origin || url.username || url.password) throw new Error("desktop browser: invalid Starry origin");',
  '\tpartition = `persist:starry-site-${createHash("sha256").update(origin).digest("hex")}`;',
  "} else {",
  `\t${assignment}`,
  "}",
].join("\n\t\t\t");

export function patchDesktopBrowserStorage(source) {
  if (source.includes('partition = `persist:starry-site-')) return source;
  if (source.split(assignment).length !== 2 ||
      !source.includes('var DesktopBrowserGuests = class') ||
      !/import \{[^}]*createHash[^}]*\} from "node:crypto";/.test(source)) {
    throw new Error("Unrecognized desktop browser source; refusing to guess");
  }
  return source.replace(assignment, replacement);
}

export function readDesktopMain(archive) {
  const bytes = readFileSync(archive);
  const jsonLength = bytes.readUInt32LE(12);
  const tree = JSON.parse(bytes.subarray(16, 16 + jsonLength).toString("utf8"));
  const entry = tree.files?.lib?.files?.["main.js"];
  if (!entry || entry.unpacked) throw new Error("Desktop main.js is not packed here");
  const start = 8 + bytes.readUInt32LE(4) + Number(entry.offset);
  const source = bytes.subarray(start, start + entry.size);
  if (entry.integrity?.algorithm !== "SHA256" ||
      createHash("sha256").update(source).digest("hex") !== entry.integrity.hash) {
    throw new Error("Desktop source integrity does not match the archive index");
  }
  return source.toString("utf8");
}

/** Exercise the actual installed manager with its ownership checks intact. */
export async function verifyDesktopStorage(source, { persistent = true } = {}) {
  const start = source.indexOf("var DesktopBrowserGuests = class");
  const end = source.indexOf("//#endregion", start);
  if (start < 0 || end < 0) throw new Error("Guest manager boundary not found");
  const sessions = new Map();
  const Manager = runInNewContext(
    source.slice(start, end) + "\nDesktopBrowserGuests;",
    {
      createHash, randomUUID, URL, console,
      app: { isPackaged: true },
      session: {
        fromPartition(partition) {
          if (!sessions.has(partition)) sessions.set(partition, {
            setPermissionRequestHandler() {},
            setPermissionCheckHandler() {},
            setDevicePermissionHandler() {},
            setDisplayMediaRequestHandler() {},
            on() {},
            webRequest: { onBeforeRequest() {} },
          });
          return sessions.get(partition);
        },
      },
    },
  );
  const owner = new EventEmitter();
  const first = new Manager(() => "http://127.0.0.1:63255");
  const second = new Manager(() => "http://127.0.0.1:63255");
  const identity = "@starry/dsh-plugin:https://dustarry.com";
  const lease = first.acquire(owner, identity);
  const consentLease = first.acquire(owner, identity);
  assert.equal(lease.partition, consentLease.partition);
  assert.notEqual(lease.lease, consentLease.lease);
  const restartedLease = second.acquire(owner, identity);
  if (persistent) {
    assert.match(lease.partition, /^persist:starry-site-[a-f0-9]{64}$/);
    assert.equal(lease.partition, restartedLease.partition);
    assert.throws(() => first.acquire(owner, identity + "/foreign-path"));
  } else {
    assert.match(lease.partition, /^dsh-sidebar-browser-/);
    assert.notEqual(lease.partition, restartedLease.partition);
  }
  assert.notEqual(lease.lease, restartedLease.lease);
  assert.notEqual(lease.partition,
    second.acquire(owner, "@starry/dsh-plugin:http://127.0.0.1:6193").partition);
  assert.notEqual(first.acquire(owner, "ordinary-workspace").partition,
    second.acquire(owner, "ordinary-workspace").partition);
  first.bind({ webContents: owner }, () => () => {});
  let prevented = false;
  owner.emit("will-attach-webview", { preventDefault() { prevented = true; } }, {}, {
    src: "about:blank#" + lease.lease,
    partition: "persist:arbitrary-partition",
  });
  assert.equal(prevented, true, "persistent storage cannot bypass the lease");
  const preferences = {};
  owner.emit("will-attach-webview", { preventDefault() { throw new Error("Valid lease rejected"); } },
    preferences, { src: "about:blank#" + lease.lease, partition: lease.partition });
  assert.equal(preferences.partition, lease.partition);
  assert.equal(preferences.sandbox, true);
  assert.equal(preferences.webSecurity, true);
  assert.equal(preferences.nodeIntegration, false);
  const consentPreferences = {};
  owner.emit("will-attach-webview", { preventDefault() { throw new Error("Consent lease rejected"); } },
    consentPreferences, { src: "about:blank#" + consentLease.lease, partition: consentLease.partition });
  assert.equal(consentPreferences.partition, preferences.partition);
  await assert.rejects(first.release(new EventEmitter(), consentLease.lease), /another window/);
  await first.release(owner, consentLease.lease);
  assert.equal(first.leases.has(lease.lease), true, "closing consent keeps the role page alive");
  assert.equal(first.leases.has(consentLease.lease), false);
  assert.equal(first.partitions.get(identity), lease.partition);
}

export function desktopStoragePatch(source) {
  const patched = patchDesktopBrowserStorage(source);
  if (patched === source) throw new Error("Host storage policy is already persistent");
  const lines = source.split("\n");
  const index = lines.findIndex(line => line.includes(assignment));
  const start = Math.max(0, index - 3);
  const end = Math.min(lines.length, index + 4);
  const before = lines.slice(start, index).map(line => " " + line);
  const after = lines.slice(index + 1, end).map(line => " " + line);
  return [
    "--- a/lib/main.js",
    "+++ b/lib/main.js",
    `@@ -${start + 1},${end - start} +${start + 1},${end - start + 8} @@`,
    ...before,
    "-" + lines[index],
    ...replacement.split("\n").map((line, index) => "+" + (index === 0 ? "\t\t\t" : "") + line),
    ...after,
    "",
  ].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
    const archive = value("--archive") ??
      "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar";
    const source = readDesktopMain(archive);
    const patched = patchDesktopBrowserStorage(source);
    await verifyDesktopStorage(patched);
    const output = value("--patch-file");
    if (output) writeFileSync(output, desktopStoragePatch(source));
    console.log(JSON.stringify({
      state: source === patched ? "already-persistent" : "host-patch-required",
      verified: ["restart partition identity", "origin isolation", "ordinary workspace isolation", "lease ownership", "guest sandbox"],
      ...(output ? { patch: resolve(output) } : {}),
      installedApplicationChanged: false,
      electronRestartRetentionVerified: false,
    }, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
