/**
 * The two boundary fields that used to be declared-or-produced but not wired.
 *
 * `recall`: the settings knobs must actually reach the wire, and -- more easily
 * broken -- must NOT reach it when the host states no policy. An absent field
 * falls back to each book's own recallPolicy, so sending an unasked-for value
 * would override an author who deliberately tuned a book. 0 is a real setting
 * (maxCandidates 0 stops recall-only entries), which is why "unset" cannot be 0.
 *
 * `outcome`: the service distinguishes "nothing is bound here" from "something
 * is bound and nothing matched this turn". Both render as an empty panel, so
 * without a consumer the host could report a problem it could not explain.
 * It is diagnostics only -- it must never change what gets injected.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { recallFields } from "../lib/dsh/index.js";

test("no recall knobs set sends no recall field at all", () => {
  // The important half: absent means "use each book's own policy".
  assert.equal(recallFields({}), undefined);
  assert.equal(recallFields({ recallMinScore: -1, recallMaxCandidates: -1 }), undefined);
});

test("zero is a real policy and must travel", () => {
  // maxCandidates 0 means "no recall-only entries this turn". If "unset" were
  // encoded as 0, this setting would be impossible to express.
  assert.deepEqual(recallFields({ recallMinScore: 0, recallMaxCandidates: 0 }), {
    minScore: 0,
    maxCandidates: 0,
  });
});

test("each knob travels independently", () => {
  assert.deepEqual(recallFields({ recallMinScore: 0.3, recallMaxCandidates: -1 }), {
    minScore: 0.3,
  });
  assert.deepEqual(recallFields({ recallMinScore: -1, recallMaxCandidates: 2 }), {
    maxCandidates: 2,
  });
});

test("a non-integer candidate cap is rounded, not rejected", () => {
  // A hand-edited `3.0` in YAML may arrive as a float; the service wants a count.
  assert.deepEqual(recallFields({ recallMaxCandidates: 3.0 }), { maxCandidates: 3 });
  assert.deepEqual(recallFields({ recallMaxCandidates: 2.6 }), { maxCandidates: 3 });
});

test("a corrupt settings value is dropped rather than forwarded", () => {
  // Forwarding NaN would draw a 400 that fail-open swallows, leaving the user
  // with no injection and nothing on screen explaining why.
  assert.equal(recallFields({ recallMinScore: Number.NaN }), undefined);
  assert.equal(recallFields({ recallMaxCandidates: Number.POSITIVE_INFINITY }), undefined);
});

test("recall never carries an enabled flag", () => {
  // The service rejects a stale `enabled` with 400 rather than ignoring it, so
  // silently reintroducing one here would break every request.
  const fields = recallFields({ recallMinScore: 0.3, recallMaxCandidates: 2 });
  assert.ok(fields !== undefined);
  assert.deepEqual(Object.keys(fields).sort(), ["maxCandidates", "minScore"]);
});
