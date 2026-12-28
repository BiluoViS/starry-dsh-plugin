import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";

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
export async function verifyDesktopStorage(source) {
  const start = source.indexOf("var DesktopBrowserGuests = class");
  const end = source.indexOf("//#endregion", start);
  if (start !== source.lastIndexOf('var DesktopBrowserGuests = class') || start < 0 || end < 0) throw new Error("Guest manager boundary not found");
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
  assert.match(lease.partition, /^dsh-sidebar-browser-/);
  assert.notEqual(lease.partition, restartedLease.partition);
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
