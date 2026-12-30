import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { verifyDistributionMembers } from "../scripts/verify-stock-host.mjs";

const retired = "scripts/migrate-role-sessions.mjs";
const members = ["client/index.js", "LICENSE", "NOTICE"].map(path => ({ path }));

test("retired self-owned session migration is absent from source and pack configuration", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.files.includes(retired), false);
  assert.equal(existsSync(new URL(`../${retired}`, import.meta.url)), false);
});

test("distribution guard rejects reintroducing the obsolete private session migration", () => {
  assert.doesNotThrow(() => verifyDistributionMembers(members));
  assert.throws(() => verifyDistributionMembers([...members, { path: retired }]), /Retired legacy session migration/);
});
