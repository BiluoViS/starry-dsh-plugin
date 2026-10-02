/**
 * Task 9.1, host side: the plugin submits where it is, not what to inject.
 *
 * These cover a gap rather than a change. Nothing in the suite reached the two
 * injection seams before, so rewriting them produced zero failures -- which is
 * the reason to add tests, not evidence that the rewrite was safe.
 *
 * What matters here is the failure direction. Every branch below fails OPEN (no
 * workspace fields, so the planner answers from its default profile) instead of
 * throwing, because resolving where we are must never be the thing that fails a
 * chat step. But failing open must not become "quietly inject the wrong thing":
 * the cache key test is the one that pins that.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { cardCacheKey, workspaceFields, workspaceForAgent } from "../lib/dsh/index.js";

/** A ctx whose workspaces service reports the given items. */
function ctxWith(items) {
  return { workspaces: { list: { get: () => ({ items }) } } };
}

function workspace(id, path, sessionIds) {
  return { workspaceId: id, path, sessionIds };
}

const AGENT = { id: "session-1" };

test("finds the workspace whose sessionIds contain this agent", () => {
  const ctx = ctxWith([
    workspace("ws-a", "D:\\Other", ["session-9"]),
    workspace("ws-b", "D:\\Proj", ["session-4", "session-1"]),
  ]);

  const found = workspaceForAgent(ctx, AGENT);
  assert.equal(found?.workspaceId, "ws-b");
  assert.equal(found?.path, "D:\\Proj");
});

test("submits path and id together", () => {
  const ctx = ctxWith([workspace("ws-b", "D:\\Proj", ["session-1"])]);
  assert.deepEqual(workspaceFields(ctx, AGENT), {
    workspacePath: "D:\\Proj",
    workspaceId: "ws-b",
  });
});

test("omits the id when there is no path", () => {
  // The service rejects an id on its own: the id is not the lookup key, so
  // accepting it would resolve nothing while looking like a real binding.
  const ctx = ctxWith([workspace("ws-b", undefined, ["session-1"])]);
  assert.deepEqual(workspaceFields(ctx, AGENT), {});
});

test("omits the id when the host has none", () => {
  // A path alone is enough; workspaceId is the optional half.
  const ctx = ctxWith([workspace(undefined, "D:\\Proj", ["session-1"])]);
  assert.deepEqual(workspaceFields(ctx, AGENT), { workspacePath: "D:\\Proj" });
});

test("a blank path is treated as no path", () => {
  const ctx = ctxWith([workspace("ws-b", "   ", ["session-1"])]);
  assert.deepEqual(workspaceFields(ctx, AGENT), {});
});

test("does not pre-normalize the path", () => {
  // Normalization belongs to the planner. A host folding case here would lose
  // real matches on POSIX, where case is significant.
  const ctx = ctxWith([workspace("ws-b", "D:\\Proj\\Sub", ["session-1"])]);
  assert.equal(workspaceFields(ctx, AGENT).workspacePath, "D:\\Proj\\Sub");
});

test("an ungrouped session yields no workspace, not an error", () => {
  // Ordinary situation: a chat that belongs to no workspace. The planner
  // answers such a request from its default profile.
  const ctx = ctxWith([workspace("ws-b", "D:\\Proj", ["session-other"])]);
  assert.equal(workspaceForAgent(ctx, AGENT), null);
  assert.deepEqual(workspaceFields(ctx, AGENT), {});
});

test("a deployment without the workspaces service still injects", () => {
  // Optional for the same reason as tokenMeter. Absent is not an error.
  assert.equal(workspaceForAgent({}, AGENT), null);
  assert.deepEqual(workspaceFields({}, AGENT), {});
  assert.deepEqual(workspaceFields({ workspaces: {} }, AGENT), {});
  assert.deepEqual(workspaceFields({ workspaces: { list: {} } }, AGENT), {});
});

test("a workspaces service that throws does not fail the step", () => {
  const ctx = {
    workspaces: {
      list: {
        get: () => {
          throw new Error("service exploded");
        },
      },
    },
  };
  assert.equal(workspaceForAgent(ctx, AGENT), null);
  assert.deepEqual(workspaceFields(ctx, AGENT), {});
});

test("a throwing workspaces service is logged, not swallowed silently", () => {
  // Fail-open must not be silent: without a log line, "ungrouped session" and
  // "host service threw" look identical, and the user sees a cardless character
  // with no diagnostic.
  const warnings = [];
  const ctx = {
    logger: { warn: (m) => warnings.push(m), info: () => {} },
    workspaces: {
      list: {
        get: () => {
          throw new Error("kaboom at D:\\secret\\workspace\\path");
        },
      },
    },
  };
  assert.equal(workspaceForAgent(ctx, AGENT), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /workspaces service threw/);
  // The thrown message carried an absolute path. It must NOT leak into the
  // diagnostic log: warn logs are read far wider than the session that threw.
  assert.doesNotMatch(warnings[0], /secret/);
  assert.doesNotMatch(warnings[0], /D:\\/);
});

test("a logger-less ctx still fails open without crashing", () => {
  // Tests (and a deployment without settings) may hand us a ctx with no
  // logger. The optional diagnostic must be a no-op, not a throw.
  const ctx = {
    workspaces: {
      list: {
        get: () => {
          throw new Error("nolog");
        },
      },
    },
  };
  assert.equal(workspaceForAgent(ctx, AGENT), null);
});

test("malformed items are skipped rather than fatal", () => {
  // One bad row must not make every other workspace unresolvable.
  const ctx = ctxWith([
    null,
    { path: "D:\\NoSessions" },
    { path: "D:\\StringSessions", sessionIds: "session-1" },
    workspace("ws-b", "D:\\Proj", ["session-1"]),
  ]);
  assert.equal(workspaceForAgent(ctx, AGENT)?.workspaceId, "ws-b");
});

test("a non-array items snapshot is ignored", () => {
  assert.equal(workspaceForAgent(ctxWith(undefined), AGENT), null);
  assert.equal(workspaceForAgent(ctxWith({}), AGENT), null);
});

test("session ids are compared as strings", () => {
  // agent.id and sessionIds both come from host payloads; a numeric id on
  // either side must not silently fail to match.
  const ctx = ctxWith([workspace("ws-b", "D:\\Proj", [1])]);
  assert.equal(workspaceForAgent(ctx, { id: 1 })?.workspaceId, "ws-b");
  assert.equal(workspaceForAgent(ctx, { id: "1" })?.workspaceId, "ws-b");
});

test("two workspaces produce two different cache keys", () => {
  // The card cache is keyed by workspace because the host no longer knows which
  // card applies. If both workspaces produced the same key, one project's
  // character would be served inside another's session -- a failure that looks
  // exactly like success.
  const ctx = ctxWith([
    workspace("ws-a", "D:\\ProjA", ["session-1"]),
    workspace("ws-b", "D:\\ProjB", ["session-2"]),
  ]);

  const a = workspaceFields(ctx, { id: "session-1" }).workspacePath;
  const b = workspaceFields(ctx, { id: "session-2" }).workspacePath;
  assert.notEqual(a, b);
  assert.equal(a, "D:\\ProjA");
  assert.equal(b, "D:\\ProjB");
});

test("the first matching workspace wins deterministically", () => {
  // A session should not be in two workspaces, but if stored data says it is,
  // the answer must not depend on iteration luck.
  const ctx = ctxWith([
    workspace("ws-first", "D:\\First", ["session-1"]),
    workspace("ws-second", "D:\\Second", ["session-1"]),
  ]);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(workspaceForAgent(ctx, AGENT)?.workspaceId, "ws-first");
  }
});

test("the cache key separates workspaces and models", () => {
  // Both dimensions are load-bearing. Sharing across workspaces serves one
  // project's card in another project; sharing across models reuses a plan made
  // for a different current-step model.
  const keys = new Set([
    cardCacheKey({ workspacePath: "D:\\\\ProjA" }, "model-a"),
    cardCacheKey({ workspacePath: "D:\\\\ProjB" }, "model-a"),
    cardCacheKey({ workspacePath: "D:\\\\ProjA" }, "model-b"),
    cardCacheKey({}, "model-a"),
  ]);
  assert.equal(keys.size, 4);
});

test("the cache key is stable for the same workspace and model", () => {
  assert.equal(
    cardCacheKey({ workspacePath: "D:\\\\Proj" }, "model-a"),
    cardCacheKey({ workspacePath: "D:\\\\Proj" }, "model-a"),
  );
});

test("workspaceless sessions share one key only for the same model", () => {
  assert.equal(cardCacheKey({}, "model-a"), cardCacheKey({ workspacePath: undefined }, "model-a"));
  assert.notEqual(cardCacheKey({}, "model-a"), cardCacheKey({}, "model-b"));
});
