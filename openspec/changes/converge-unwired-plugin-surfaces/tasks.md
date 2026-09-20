## 1. Re-establish the evidence

- [ ] 1.1 Re-search for `.outcome` and confirm the only matches remain `src/client/resolve-injections.ts:186-193`, with no consumer anywhere
- [ ] 1.2 Re-read `src/client/types.ts:115,119-135` and confirm the DSH adapter still never populates `recall`
- [ ] 1.3 Diff `src/client/discovery.ts:64-84` against `lib/client/discovery.js:53-76` and record exactly how they differ
- [ ] 1.4 Diff `src/dsh/index.ts:928-935` against `lib/dsh/index.js:760-767` for `defaultFirstEndpointPath` and record the difference
- [ ] 1.5 Determine which load routes reach the source and which reach the compiled copy, so the real-world effect of 1.3-1.4 is known rather than assumed
- [ ] 1.6 Record the baseline: `tsc --noEmit` at zero diagnostics, suite at 108 cases

## 2. Establish the external picture before deciding anything

- [ ] 2.1 For `outcome`: determine whether any external DSH consumer reads it. Absence of an internal consumer is evidence about this repository only
- [ ] 2.2 For `recall`: confirm the server side genuinely supports it and determine what populating it would require on the Dart side
- [ ] 2.3 Check `CONTRACT.md` for what it says about both fields — AGENTS.md makes it authoritative alongside production code and tests

## 3. Resolve `outcome` — do not decide unilaterally

- [ ] 3.1 Present both dispositions to the user with the 1.1 and 2.1 evidence: wire a consumer, or remove the field
- [ ] 3.2 Leaving it carried-but-unread is not a third option; record whichever is chosen
- [ ] 3.3 If wiring a consumer: it must not introduce a path that blocks a conversation. AGENTS.md §1 requires fail-open on every injection failure
- [ ] 3.4 If removing: confirm no external consumer breaks, per 2.1

## 4. Resolve `recall` — do not decide unilaterally

- [ ] 4.1 Present both dispositions with the 1.2 and 2.2 evidence: populate in the adapter, or drop from the declaration
- [ ] 4.2 If populating: this is a protocol change. Both sides change together, per AGENTS.md §1
- [ ] 4.3 If populating: run one real end-to-end injection against the Dart service. Green unit suites on both sides do not prove the contract matches
- [ ] 4.4 If dropping: confirm no caller relies on the type declaring it

## 5. Eliminate the duplicated default path

- [ ] 5.1 Establish which of the two implementations in each pair is currently correct — they have drifted, so one is already wrong on some load route
- [ ] 5.2 Make the default endpoint path have one source of truth
- [ ] 5.3 Address the mechanism, not just the instance: decide whether `lib/` should be tracked at all. Re-running the build makes today's copies agree and prevents nothing
- [ ] 5.4 If `lib/` stays tracked: ensure the build runs as part of every change that touches the corresponding source
- [ ] 5.5 If `lib/` stops being tracked: confirm the installation flow in AGENTS.md §2 still works
- [ ] 5.6 Verify discovery still finds the endpoint file the service actually writes, including the XDG path on Linux — that alignment already works today and must not regress

## 6. Do not touch these

- [ ] 6.1 Leave the locator TypeScript copy at `src/dsh/index.ts:950` alone. AGENTS.md records it as a deliberate wire-contract mirror. It looks like the drift in section 5 and is not
- [ ] 6.2 Do not reopen `/v1/bindings` — it is wired at `src/client/bindings.ts:125` and called in production at `src/dsh/index.ts:471`, at startup and every 60s
- [ ] 6.3 Do not "fix" Linux discovery — server and client paths already align
- [ ] 6.4 Do not describe cc-gateway as unreachable; its actual status is no downstream dependency and no resident binary
- [ ] 6.5 Do not reintroduce anything on the AGENTS.md §1 forbidden list: `llm/stream` rewriting, the four binding config keys, session-binding fold, the bind-character UI patch, or the old `/v1/rewrite` and `/v1/plan` endpoints

## 7. Verification

- [ ] 7.1 `npm run build`
- [ ] 7.2 `npm test` — full suite
- [ ] 7.3 `tsc --noEmit` at zero diagnostics
- [ ] 7.4 One real end-to-end injection against the Dart service. AGENTS.md is explicit that a file existing, a static search, or a ticked checkbox is not evidence the production chain works
- [ ] 7.5 Confirm fail-open still holds on exception, on timeout, and on a malformed response
- [ ] 7.6 Confirm the config schema, browser settings card, `cordis.patch.yml` and docs contain none of the old binding keys

## 8. Record what was not decided

- [ ] 8.1 Record the `outcome` disposition as the user's call, with the evidence attached
- [ ] 8.2 Record the `recall` disposition likewise
- [ ] 8.3 Record the `lib/` tracking question and its effect on installation
- [ ] 8.4 Record which duplicated implementation was found to be wrong, and what that meant for anyone on that load route
