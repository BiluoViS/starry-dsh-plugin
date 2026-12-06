import assert from "node:assert/strict";
import test from "node:test";

import { availableInjectionTokens } from "../lib/client/index.js";

test("public allowance uses the endpoint share without another cap or reserve", () => {
  assert.equal(availableInjectionTokens(1000, 0, 0.9), 900);
  assert.equal(availableInjectionTokens(1000, 0, 1), 1000);
  assert.equal(availableInjectionTokens(1000, 100), 600);
});

test("public allowance floors small shares and clamps exhausted estimates to zero", () => {
  for (const [window, estimate, ratio, expected] of [
    [1, 0, 0.7, 0],
    [3, 0, 0.5, 1],
    [3, 1, 0.5, 0],
    [3, 2, 0.5, 0],
    [101, 2, 0.5, 48],
  ]) {
    assert.equal(availableInjectionTokens(window, estimate, ratio), expected);
  }
});
