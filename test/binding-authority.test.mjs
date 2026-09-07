/**
 * Task 9.2: the host has exactly one binding authority, and it is not the host.
 *
 * These are source-level assertions rather than behavioural ones, because the two
 * injection seams live inside `apply`'s cordis closure and cannot be driven
 * without a real host. That is not a detail to shrug at -- it is why the
 * behavioural tests could not catch this class of regression: reintroducing a
 * host-side binding decision on either seam passed the entire suite. Two
 * mutations proved it (both survived), so the guard has to inspect the request
 * construction itself.
 *
 * What must stay true: the plugin submits WHERE IT IS and nothing else. A second
 * authority is not a tidiness problem -- when the host and the gateway table
 * disagree about which character card applies, the symptom is the model answering
 * as the wrong character, with no error anywhere.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "dsh", "index.ts");
const source = readFileSync(SRC, "utf8");

/** Statements only: comments legitimately discuss the legacy names. */
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^[ \t]*\/\/.*$/gm, "");

/** The argument list of every resolveInjections call. */
function requestBodies() {
  return [...code.matchAll(/resolveInjections\(([\s\S]*?),\s*options\)/g)].map(([, a]) => a);
}

test("no resolve request body names a card or worldbook id", () => {
  // Scoped to request BODIES on purpose. The two @deprecated schema keys must
  // survive so an existing settings file keeps validating; an earlier version of
  // this guard banned the identifier outright and failed on exactly those keys,
  // which would have pressured me into deleting something load-bearing to make a
  // test pass. What must never come back is either key inside a call.
  const bodies = requestBodies();
  assert.ok(bodies.length >= 1, "expected at least one resolveInjections call");
  for (const body of bodies) {
    assert.equal(
      /(?<![A-Za-z])characterCardId/.test(body),
      false,
      `a resolve request passes characterCardId; the planner owns that: ${body.trim()}`,
    );
    assert.equal(
      /(?<![A-Za-z])worldbookIds/.test(body),
      false,
      `a resolve request passes worldbookIds; the planner owns that: ${body.trim()}`,
    );
  }
});

test("every resolve request carries the workspace", () => {
  const bodies = requestBodies();
  assert.ok(bodies.length >= 1, "expected at least one resolveInjections call");
  for (const body of bodies) {
    // Two legitimate spellings: inline, or a `fields` local the card seam has to
    // materialize anyway because the cache key is derived from it. Accepting the
    // local is not a loophole -- `fields` is only ever assigned from
    // workspaceFields, which the next assertion pins.
    assert.ok(
      body.includes("workspaceFields(adapter, agent)") || body.trim() === "fields",
      `a resolveInjections call does not carry the workspace: ${body.trim()}`,
    );
  }
  // The one place `fields` may come from.
  const assignments = [...code.matchAll(/\bconst fields = ([^;]+);/g)].map(([, v]) => v.trim());
  assert.ok(assignments.length >= 1, "expected a fields assignment");
  for (const value of assignments) {
    assert.equal(
      value,
      "workspaceFields(adapter, agent)",
      `fields is assigned from something other than the workspace: ${value}`,
    );
  }
  {
  }
});

test("the settings section no longer exposes per-session bindings", () => {
  // settings.bindings was the second authority that won over the session log --
  // the arrangement session-binding.ts itself argued against. Reading it at all
  // is the regression.
  assert.equal(
    /settings\.bindings|\.bindings\s*\[/.test(code),
    false,
    "settings.bindings is being read again",
  );
  assert.equal(
    /bindings\s*:\s*(Record<|z\.dict\()/.test(code),
    false,
    "a bindings map was reintroduced into the settings shape",
  );
});

// "The session log is read, never written" is deliberately NOT tested here.
// BindableSession declares no `append`, so writing to the log does not typecheck
// (TS2339) -- an unrepresentable operation never reaches a test, and a weaker
// second answer alongside a compiler-enforced one only invites the two to drift.

test("the legacy binding module is gone, not merely unused", () => {
  assert.equal(
    /session-binding/.test(code),
    false,
    "index.ts still imports the deleted session-binding module",
  );
});

test("the binding settings keys are accepted but never consumed", () => {
  // The deliberate asymmetry, asserted rather than trusted to memory.
  //
  // Kept in the SCHEMA: a user's cordis.patch.yml may still carry any of these,
  // and a schema that rejects a previously-valid key fails the WHOLE namespace
  // rather than the one stale field.
  for (const key of ["defaultCharacterCardId", "characterCardId"]) {
    assert.ok(
      new RegExp(`${key}: z\\.string\\(\\)`).test(code),
      `${key} left the schema; an existing settings file would now fail validation`,
    );
  }
  assert.ok(
    /defaultWorldbookIds: z\.array\(z\.string\(\)\)/.test(code),
    "defaultWorldbookIds left the schema",
  );

  // Not consumed anywhere: no runtime read, and not present in the resolved
  // shape. A value here cannot influence a binding, which is why the settings
  // card no longer offers it -- an input that saves successfully and changes
  // nothing is indistinguishable from a broken feature.
  const declaration = /(z\.string\(\)|z\.array\(|\?:|: string|@deprecated|\* )/;
  for (const line of code.split("\n")) {
    if (!/default(CharacterCardId|WorldbookIds)|(?<![A-Za-z])(characterCardId|worldbookId)\b/.test(line)) continue;
    assert.ok(
      declaration.test(line),
      `a binding settings key is being consumed at run time: ${line.trim()}`,
    );
  }
});