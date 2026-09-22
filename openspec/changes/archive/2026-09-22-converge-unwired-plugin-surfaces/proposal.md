## Why

Three places where the plugin's declared surface and its wired behaviour have come apart.

**`outcome` is produced and never read.** `src/client/resolve-injections.ts:186-193` preserves it
across the boundary layer. A repo-wide search for `.outcome` matches only those two lines — no
consumer anywhere. Either something was meant to act on it, or it is carrying weight it does not
earn.

**`recall` is a wire type with no filler.** `src/client/types.ts:115,119-135` declares the shape,
but the DSH adapter never populates it. A caller reading the type signature would reasonably
conclude the field arrives populated.

**The default endpoint path is implemented twice, and the two have drifted.** The TypeScript
source at `src/client/discovery.ts:64-84` and the compiled artifact at
`lib/client/discovery.js:53-76` no longer agree; likewise `src/dsh/index.ts:928-935` against
`lib/dsh/index.js:760-767` for `defaultFirstEndpointPath`. Which one runs depends on how the
package was loaded.

## What Changes

- Resolve `outcome`: wire a consumer or remove it. Not left dangling either way.
- Resolve `recall`: populate it in the adapter or stop declaring it.
- Make the default endpoint path have one source of truth, and establish why a stale compiled
  artifact is committed alongside its source at all.

## Capabilities

### New Capabilities

- `declared-surface-is-wired` — the rule that a field the plugin declares or produces must have a
  real counterpart, and that a compiled artifact must not be able to diverge from its source.

## Impact

- `outcome` and `recall` are boundary-visible: removing either is a contract change for any
  external DSH consumer, which is why the choice is recorded rather than taken.
- Fixing the duplicated path may change which endpoint resolves on whichever load route was
  using the stale copy.
- Files: `src/client/resolve-injections.ts`, `src/client/types.ts`, `src/client/discovery.ts`,
  `src/dsh/index.ts`, and the corresponding `lib/` artifacts.

## Non-goals

- The locator TypeScript copy at `src/dsh/index.ts:950`. AGENTS.md records this duplication as
  deliberate — it is a wire-contract mirror, not drift. Out of scope.
- Re-litigating settled findings: `/v1/bindings` is wired (`src/client/bindings.ts:125`,
  `src/dsh/index.ts:471`, on start and every 60s); Linux discovery paths already align between
  server and client; cc-gateway's status is "no downstream dependency, no resident binary", not
  unreachability.
- Changing the DSH protocol itself.
