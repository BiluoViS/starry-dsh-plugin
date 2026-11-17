import assert from "node:assert/strict";
import test from "node:test";
import { conversationRole, parseConversationRole, ROLE_RECORD, roleProjection } from "../lib/dsh/role.js";

const role = { version: 1, title: "Ada", assetLocators: [
  "account:alice#character/same-id", "account:alice#worldbook/lore",
] };

test("session selection retains account addresses and replays without an ID map", () => {
  const parsed = parseConversationRole(role);
  assert.deepEqual(conversationRole({ snapshotEvents: () => [{ type: ROLE_RECORD, data: parsed }] }), role);
  assert.equal(conversationRole({ snapshotEvents: () => [] }), null);
  parsed.assetLocators.push("local#worldbook/extra");
  assert.equal(role.assetLocators.length, 2, "caller data must be detached");
});

test("invalid role records cannot fall through to workspace defaults", () => {
  for (const value of [
    { ...role, assetLocators: ["same-id"] },
    { ...role, assetLocators: ["local#character/a", "local#character/b"] },
    { ...role, assetLocators: ["local#worldbook/a"] },
    { ...role, assetLocators: ["local#character/a", "local#character/a"] },
    { ...role, version: 2 },
  ]) {
    assert.throws(() => parseConversationRole(value));
    assert.throws(() => conversationRole({ snapshotEvents: () => [{ type: ROLE_RECORD, data: value }] }));
  }
});

test("sidebar projection follows the same durable record and survives unrelated events", () => {
  const initial = roleProjection.init();
  const chosen = roleProjection.apply(initial, { type: ROLE_RECORD, data: role });
  assert.equal(roleProjection.wire.view(chosen), "Ada");
  assert.equal(roleProjection.apply(chosen, { type: "user/message" }), chosen);
  assert.equal(roleProjection.wire.view(initial), null);
  assert.deepEqual(roleProjection.stateSchema.parse(JSON.parse(JSON.stringify(chosen))), chosen);
});
