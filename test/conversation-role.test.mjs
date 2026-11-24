import assert from "node:assert/strict";
import test from "node:test";
import { conversationRole, parseConversationRole, ROLE_RECORD, roleProjection } from "../lib/dsh/role.js";
import { accountLibrary } from "../lib/dsh/catalog-reader.js";

const role = { version: 2, title: "Ada", assetLocators: [
  `${accountLibrary("1000")}#character/20000000-0000-4000-8000-000000000001`,
  `${accountLibrary("1000")}#worldbook/20000000-0000-4000-8000-000000000002`,
], snapshot: {
  profileId: "file:///test/profile", backendId: "https://starry.test",
  accountId: "1000", id: "a".repeat(64),
} };

test("session selection retains account addresses and replays without an ID map", () => {
  const parsed = parseConversationRole(role);
  assert.deepEqual(conversationRole({ snapshotEvents: () => [{ type: ROLE_RECORD, data: parsed }] }), role);
  assert.equal(conversationRole({ snapshotEvents: () => [] }), null);
  parsed.assetLocators.push("local#worldbook/extra");
  assert.equal(role.assetLocators.length, 2, "caller data must be detached");
  parsed.snapshot.id = "b".repeat(64);
  assert.equal(role.snapshot.id, "a".repeat(64), "snapshot reference must be detached");
});

test("invalid role records cannot fall through to workspace defaults", () => {
  for (const value of [
    { ...role, assetLocators: ["same-id"] },
    { ...role, assetLocators: ["local#character/a", "local#character/b"] },
    { ...role, assetLocators: ["local#worldbook/a"] },
    { ...role, assetLocators: ["local#character/a", "local#character/a"] },
    { ...role, snapshot: undefined },
    { ...role, version: 3 },
  ]) {
    assert.throws(() => parseConversationRole(value));
    assert.throws(() => conversationRole({ snapshotEvents: () => [{ type: ROLE_RECORD, data: value }] }));
  }
});

test("unprepared records reject selection and display the preparation requirement", () => {
  const unprepared = { version: 1, title: "Ada",
    assetLocators: ["local#character/same-id"] };
  const events = [{ type: ROLE_RECORD, data: role }, { type: ROLE_RECORD, data: unprepared }];
  assert.throws(() => parseConversationRole(unprepared), /重新准备/);
  assert.throws(() => conversationRole({ snapshotEvents: () => events }), /重新准备/);
  assert.throws(() => roleProjection.stateSchema.parse(unprepared), /invalid Starry role title/);
  const unavailable = roleProjection.apply(role.title, events[1]);
  assert.match(roleProjection.wire.view(unavailable), /重新准备/);
  assert.equal(roleProjection.apply(unavailable, events[0]), role.title);
});

test("sidebar projection follows the same durable record and survives unrelated events", () => {
  const initial = roleProjection.init();
  const chosen = roleProjection.apply(initial, { type: ROLE_RECORD, data: role });
  assert.equal(roleProjection.wire.view(chosen), "Ada");
  assert.equal(roleProjection.apply(chosen, { type: "user/message" }), chosen);
  assert.equal(roleProjection.wire.view(initial), null);
  assert.deepEqual(roleProjection.stateSchema.parse(JSON.parse(JSON.stringify(chosen))), chosen);
});
