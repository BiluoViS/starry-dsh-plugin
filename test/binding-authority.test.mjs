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
  // Scoped to request bodies because the host-agnostic client protocol still
  // supports explicit resource IDs for non-DSH callers. The DSH adapter itself
  // must never put either resource selector into a resolve call.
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

test("Gateway receives workspace only; installed roles use the fixed local edition and old roles reject",  () => {
  const bodies = requestBodies();
  assert.ok(bodies.length >= 1, "expected at least one resolveInjections call");
  for (const body of bodies) {
    assert.ok(
      body.includes("workspaceFields(adapter, agent)") || body.includes("...fields"),
      `a resolveInjections call does not carry the workspace: ${body.trim()}`,
    );
    assert.match(
      body,
      /(?<![A-Za-z])model\b|\.{3}request/,
      `a resolveInjections call does not carry the current-step model: ${body.trim()}`,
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
  assert.match(code, /const role = readInstalledRole\(record\)/);
  assert.match(code, /await runtime\.beginStep\(role, signal\)/);
  assert.match(code, /deviceSteps\.set\(agent, \{ runtime, frozen, selection/);
  assert.match(code, /JSON\.stringify\(readInstalledRole\(record\)\) !== device\.selection/);
  assert.match(code, /if \(record !== undefined\) \{\s*adapter\.logger\.warn\([^;]+;\s*return \{ kind: "reject" \};\s*\}/);
  assert.doesNotMatch(code, /new RoleCommands|oauthClientId/);
  for (const body of bodies) assert.equal(/assetLocators|snapshot|worldInfoHistory/.test(body), false);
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

test("binding keys are absent from the DSH settings contract", () => {
  for (const key of [
    "defaultCharacterCardId",
    "defaultWorldbookIds",
    "characterCardId",
    "worldbookId",
  ]) {
    assert.equal(
      new RegExp(`(?<![A-Za-z])${key}\\b`).test(code),
      false,
      `${key} is still accepted by the DSH config or settings schema`,
    );
  }
});
