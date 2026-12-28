import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { registerWorkspacePairingAuthorization } from "../lib/dsh/device-pairing-flow.js";
import { DeviceRoleRuntime } from "../lib/dsh/device-role-runtime.js";

const host = { origin: "http://127.0.0.1:36123", workspaceId: "workspace-test", instanceId: "instance-test",
  componentsDigest: "a".repeat(64), workspaceRoot: resolve(tmpdir(), "starry-pairing-unit") };

const noCommit = async () => assert.fail("invalid or cancelled attempts must not commit a credential");

function fixture(t, discover) {
  const runtime = new DeviceRoleRuntime("pairing-unit", {
    readRecord() { assert.fail("preflight must not read credentials"); },
    modifyRecord() { assert.fail("invalid pairing must not write credentials"); },
    deleteRecord() { assert.fail("invalid pairing must not delete credentials"); },
  }, discover);
  t.after(() => runtime.dispose());
  let flow;
  t.after(registerWorkspacePairingAuthorization({
    registerFlow(value) { flow = value; return () => {}; },
  }, runtime));
  return flow;
}

test("never requests a ticket for a discovered Host that does not match the invitation", async t => {
  for (const mismatch of [
    { origin: "http://127.0.0.1:36124" },
    { workspaceId: "workspace-other" },
    { instanceId: "instance-other" },
    { componentsDigest: "b".repeat(64) },
  ]) {
    const flow = fixture(t, async identity => ({ ...identity, ...mismatch }));
    const order = [];
    await assert.rejects(flow.run({ signal: new AbortController().signal, commit: noCommit,
      async prompt({ kind }) {
        order.push(kind);
        assert.equal(kind, "text");
        return JSON.stringify(host);
      } }), /does not match the invitation/);
    assert.deepEqual(order, ["text"]);
  }
});

test("discovers before showing the secret prompt and checks the same Host again before using a ticket", async t => {
  const order = [];
  let calls = 0;
  const flow = fixture(t, async identity => {
    order.push("discovery");
    return ++calls === 1 ? identity : { ...identity, origin: "http://127.0.0.1:36124" };
  });
  await assert.rejects(flow.run({ signal: new AbortController().signal, commit: noCommit,
    async prompt({ kind }) {
      order.push(kind);
      return kind === "text" ? JSON.stringify(host) : "synthetic-unused-ticket";
    } }), /does not match the invitation/);
  assert.deepEqual(order, ["text", "discovery", "secret", "discovery"]);
});

test("does not request a ticket if the attempt is cancelled during discovery", async t => {
  const cancel = new AbortController();
  const flow = fixture(t, async identity => {
    cancel.abort(new Error("cancel during preflight"));
    return identity;
  });
  await assert.rejects(flow.run({ signal: cancel.signal, commit: noCommit,
    async prompt({ kind }) {
      assert.equal(kind, "text");
      return JSON.stringify(host);
    } }), /cancel during preflight/);
});

test("a carrier without native commit support fails closed before either prompt", async t => {
  const flow = fixture(t, async () => assert.fail("discovery must not run without native commit"));
  await assert.rejects(flow.run({ signal: new AbortController().signal,
    async prompt() { assert.fail("no prompt without native commit"); } }), /does not support safe Workspace pairing commits/);
});

test("cancelling while the secret prompt is open prevents rediscovery, pairing, and commit", async t => {
  const cancel = new AbortController();
  let discoveries = 0;
  const flow = fixture(t, async identity => { discoveries++; return identity; });
  await assert.rejects(flow.run({ signal: cancel.signal, commit: noCommit,
    async prompt({ kind }) {
      if (kind === "text") return JSON.stringify(host);
      cancel.abort(new Error("owner closed the prompt"));
      return "synthetic-unused-ticket";
    } }), /owner closed the prompt/);
  assert.equal(discoveries, 1);
});
