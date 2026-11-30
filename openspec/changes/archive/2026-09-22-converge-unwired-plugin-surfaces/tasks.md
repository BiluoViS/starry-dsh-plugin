## 1. Re-establish the evidence

- [~] 1.1 Re-search for `.outcome` and confirm the only matches remain `src/client/resolve-injections.ts:186-193`, with no consumer anywhere
- [~] 1.2 Re-read `src/client/types.ts:115,119-135` and confirm the DSH adapter still never populates `recall`
- [~] 1.3 Confirm the true source-of-truth split: `lib/` is a build artifact, not a tracked second implementation (`.gitignore` line 8 `lib/`, `git ls-files lib` empty). `src/` is the sole authoritative source; the compiled `lib/` exists only as `package.json#main` and the test import target
- [~] 1.4 Confirm `defaultFirstEndpointPath()` at `src/dsh/index.ts:928-935` delegates to `defaultEndpointFilePaths()` rather than re-implementing it — one source of truth, no second copy to drift
- [~] 1.5 Map the load routes: the host loads `lib/dsh/index.js` (`package.json#main`) and all eight test files `import ... from "../lib/..."`. This is deliberate and correct; the real defect was the missing build hook, so a clean clone had no `lib/` at all and the suite failed before any assertion ran
- [~] 1.6 Record the pre-change baseline: `tsc --noEmit` at zero diagnostics, suite at 108 cases

## 2. Establish the external picture before deciding anything

- [~] 2.1 For `outcome`: determine whether any external DSH consumer reads it. Absence of an internal consumer is evidence about this repository only
- [~] 2.2 For `recall`: confirm the server side genuinely supports it and determine what populating it would require on the Dart side
- [~] 2.3 Check `CONTRACT.md` for what it says about both fields — AGENTS.md makes it authoritative alongside production code and tests

## 3. Resolve `outcome` — implementation decision under delegated engineering authority

- [~] 3.1 Record the disposition chosen from the 1.1 and 2.1 evidence: wire a consumer (chosen), or remove the field. This was an implementation decision under delegated engineering authority (industry-convention autonomy), not a user adjudication
- [~] 3.2 Leaving it carried-but-unread is not a third option; record whichever is chosen
- [~] 3.3 Wiring a consumer must not introduce a path that blocks a conversation. AGENTS.md §1 requires fail-open on every injection failure — the consumer publishes on the existing bindings channel without await and swallows its own errors
- [~] 3.4 The removal branch was rejected; no external consumer was found that would break, so removal was not needed

## 4. Resolve `recall` — implementation decision under delegated engineering authority

- [~] 4.1 Record the disposition chosen from the 1.2 and 2.2 evidence: populate in the adapter (chosen), or drop from the declaration. This was an implementation decision under delegated engineering authority (industry-convention autonomy), not a user adjudication
- [~] 4.2 Populating is a protocol change; the server side already supports and validates it, so no Dart-side change was required (verified by e2e)
- [~] 4.3 Populating was exercised by one real end-to-end injection against the Dart service. Green unit suites on both sides do not prove the contract matches
- [~] 4.4 The drop branch was rejected; the type declaring `recall` is used and the adapter now populates it, so dropping was not needed

## 5. Build the lifecycle guard that replaces the phantom "two drifted implementations"

- [~] 5.1 Establish there is no second tracked implementation to compare: `lib/` is gitignored, so the audit premise of "two drifted copies" does not hold. The real risk was a stale `lib/` silently passing tests against outdated code
- [~] 5.2 The default endpoint path already has one source of truth: `defaultFirstEndpointPath()` delegates to `defaultEndpointFilePaths()`; no second copy was introduced
- [~] 5.3 Keep `lib/` untracked (gitignored). Instead of tracking it, enforce the build through the package lifecycle: `pretest = tsc` and `prepare = tsc` so a clean clone builds before tests and on install
- [~] 5.4 Add a byte-for-byte guard: `test/build-output-matches-source.test.mjs` recompiles to a temp dir and compares against the `lib/` the suite imports; a stale or missing `lib/` fails here rather than passing against outdated code
- [~] 5.5 Verify the install flow with `lib/` untracked: on a fresh local clone the suite went from 5 pass / 7 fail (no build) to a green run once `prepare`/`pretest` compiled it
- [~] 5.6 Verify discovery still finds the endpoint file the service actually writes, including the XDG path on Linux — verified on Linux-native Dart and node: both resolve `<linux-home>/.config/Starry/endpoint.json`; alignment holds and did not regress

## 6. Do not touch these

- [~] 6.1 Leave the locator TypeScript copy at `src/dsh/index.ts:950` alone. AGENTS.md records it as a deliberate wire-contract mirror. It looks like the drift in section 5 and is not
- [~] 6.2 Do not reopen `/v1/bindings` — it is wired at `src/client/bindings.ts:125` and called in production at `src/dsh/index.ts:471`, at startup and every 60s
- [~] 6.3 Do not "fix" Linux discovery — server and client paths already align
- [~] 6.4 Do not describe cc-gateway as unreachable; its actual status is no downstream dependency and no resident binary
- [~] 6.5 Do not reintroduce anything on the AGENTS.md §1 forbidden list: `llm/stream` rewriting, the four binding config keys, session-binding fold, the bind-character UI patch, or the old `/v1/rewrite` and `/v1/plan` endpoints

## 7. Verification

- [~] 7.1 `npm run build`
- [~] 7.2 `npm test` — full suite
- [~] 7.3 `tsc --noEmit` at zero diagnostics
- [~] 7.4 One real end-to-end injection against the Dart service. AGENTS.md is explicit that a file existing, a static search, or a ticked checkbox is not evidence the production chain works
- [~] 7.5 Confirm fail-open still holds on exception, on timeout, and on a malformed response
- [~] 7.6 Confirm the config schema, browser settings card, `cordis.patch.yml` and docs contain none of the old binding keys

## 8. Record what was decided

- [~] 8.1 Record the `outcome` disposition (wire a diagnostic consumer on the existing bindings channel) as an implementation decision under delegated engineering authority, with the 1.1/2.1 evidence attached
- [~] 8.2 Record the `recall` disposition (populate in the adapter with a -1 sentinel for unset) likewise as an implementation decision under delegated engineering authority
- [~] 8.3 Record the `lib/` tracking question: kept untracked, with `prepare`/`pretest` building it on install and before tests
- [~] 8.4 Record that no duplicated implementation was found to be wrong: the audit premise of two tracked copies did not hold; the actual defect was the missing build hook
