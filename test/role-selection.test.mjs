import assert from "node:assert/strict";
import test from "node:test";
import { accountLibrary } from "../lib/dsh/catalog-reader.js";
import { ROLE_RECORD, parseConversationRole, parseRoleSelection } from "../lib/dsh/role.js";
import { serveRoleSelection } from "../lib/dsh/role-selection.js";
import { selectionRecord } from "./role-fixtures.mjs";

const role = selectionRecord({ worldbookIds: ["22222222-2222-4222-8222-222222222222"] });
const request = (query = "?session=own-session", method = "GET") =>
  new Request("http://localhost/api/starry.role-selection" + query, { method });

test("role reader returns only the owning selection without credentials or log writes", async () => {
  const events = [{ type: ROLE_RECORD, data: role }];
  let reads = 0;
  const response = serveRoleSelection(request(), id => {
    assert.equal(id, "own-session");
    return { snapshotEvents: () => { reads++; return events; } };
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await response.json(), { role: { version: 2, title: role.titleAtSelection,
    assetLocators: role.assetLocators, backendId: role.snapshot.backendId,
    accountId: role.snapshot.accountId, expectedVersions: {} },
  snapshot: { id: role.snapshot.id, characterVersion: role.characterVersion } });
  assert.equal(reads, 2);
  assert.equal(events.length, 1, "reading does not append a command execution event");
});

test("role reader rejects malformed requests and missing sessions before reading", async () => {
  const forbidden = () => assert.fail("invalid requests must not look up sessions");
  for (const query of ["", "?session=", "?session=../other", "?session=" + "a".repeat(129)]) {
    assert.equal(serveRoleSelection(request(query), forbidden).status, 400);
  }
  assert.equal(serveRoleSelection(request("?session=own-session", "POST"), forbidden).status, 405);
  assert.equal(serveRoleSelection(request(), () => undefined).status, 404);
});

test("role reader rejects unbound or corrupted latest records instead of using an older role", async () => {
  let events = [];
  const lookup = () => ({ snapshotEvents: () => events });
  const empty = serveRoleSelection(request(), lookup);
  assert.equal(empty.status, 409);
  assert.equal((await empty.json()).message, "当前会话未关联角色");
  events = [{ type: ROLE_RECORD, data: role }, { type: ROLE_RECORD, data: { version: 1 } }];
  const invalid = serveRoleSelection(request(), lookup);
  assert.equal(invalid.status, 409);
  assert.match((await invalid.json()).message, /未认证/);
});

test("expanded durable selections survive group reads and preparation up to 256 resources", async () => {
  for (const count of [129, 256, 257]) {
    const expanded = selectionRecord({ worldbookIds: Array.from({ length: count - 1 },
      (_, i) => "22222222-2222-4222-8222-" + String(i).padStart(12, "0")) });
    const response = serveRoleSelection(request(),
      () => ({ snapshotEvents: () => [{ type: ROLE_RECORD, data: expanded }] }));
    if (count === 257) {
      assert.equal(response.status, 409);
      assert.throws(() => parseConversationRole(expanded));
      assert.throws(() => parseRoleSelection({ version: 2, title: "Ada", assetLocators: expanded.assetLocators, backendId: role.snapshot.backendId,
        accountId: "1001", expectedVersions: {} }));
    } else {
      assert.equal(response.status, 200);
      const selection = (await response.json()).role;
      assert.deepEqual(parseRoleSelection(selection).assetLocators, expanded.assetLocators);
    }
  }
});
