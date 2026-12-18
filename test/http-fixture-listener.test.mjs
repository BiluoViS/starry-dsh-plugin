import { createServer } from "node:http";
import { randomInt } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { closeFixture, listenFixture } from "./http-fixture-listener.mjs";

test("HTTP fixture skips Fetch-blocked and occupied ports and releases its listener", async t => {
  const other = createServer();
  await listenFixture(other);
  t.after(() => closeFixture(other));
  const fixture = createServer((_, response) => response.end("ok"));
  const ports = [6000, other.address().port];
  await listenFixture(fixture, () => ports.shift() ?? randomInt(49152, 65536));
  try {
    assert.equal(ports.length, 0);
    assert.equal(await (await fetch("http://127.0.0.1:" + fixture.address().port)).text(), "ok");
  } finally {
    await closeFixture(fixture);
  }
  assert.equal(fixture.listening, false);
});
