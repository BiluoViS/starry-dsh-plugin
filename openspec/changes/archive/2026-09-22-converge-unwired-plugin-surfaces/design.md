## Context

Three items, all "declared surface vs wired behaviour".

**`outcome`.** `src/client/resolve-injections.ts:186-193` preserves it across the boundary layer.
A repo-wide search for `.outcome` matches only those two lines. It crosses the boundary and
stops.

**`recall`.** `src/client/types.ts:115,119-135` declares the wire shape. The DSH adapter never
populates it. The server side supports it. So the type promises data that the DSH path never
sends.

**Duplicated default path.** Two pairs:

| Source | Compiled | Subject |
|---|---|---|
| `src/client/discovery.ts:64-84` | `lib/client/discovery.js:53-76` | endpoint default path |
| `src/dsh/index.ts:928-935` | `lib/dsh/index.js:760-767` | `defaultFirstEndpointPath` |

The source/compiled pairs no longer agree. Which one executes depends on the load route.

**Explicitly out of scope — the locator copy.** `src/dsh/index.ts:950` holds a TypeScript copy of
the locator that AGENTS.md records as deliberate: it mirrors the wire contract. It looks exactly
like the drift above and is not. Anyone doing convergence work here will be tempted by it.

**Settled findings not to reopen.** `/v1/bindings` is wired — implemented at
`src/client/bindings.ts:125`, called in production at `src/dsh/index.ts:471`, running at startup
and every 60s. Linux discovery paths already align between the service's XDG write and the
client's lookup order. cc-gateway's real status is "no downstream dependency and no resident
binary", which is not the same as being unreachable.

## Goals / Non-Goals

Goals:

- `outcome` and `recall` each end up wired or gone, by decision.
- One source of truth for the default endpoint path.
- The mechanism that let compiled output drift addressed, not just this instance.

Non-Goals:

- Changing the DSH protocol shape beyond these fields.
- Touching the locator copy at `src/dsh/index.ts:950`.
- Reopening `/v1/bindings`, Linux discovery or cc-gateway.
- Any binding, session-storage or config-key work. AGENTS.md §1 lists these as forbidden to
  reintroduce.

## Decisions

**Decision: do not pick wire-vs-remove for `outcome` and `recall`.**
Both are boundary-visible. "No internal consumer" is evidence about this repository, not about
external DSH consumers of the protocol, and deleting on that basis is exactly the inference the
spec forbids. Both dispositions are recorded as open questions with the evidence attached. What
is decided: the current state — carried-but-unread, declared-but-unfilled — is not a third
option to leave in place.

**Decision: for the duplicated path, fix the mechanism rather than the instance.**
Re-running the build makes the two copies agree today and says nothing about tomorrow. The real
question is why compiled output is tracked in the repository at all. Either the build runs as
part of every change that touches the source, or `lib/` is not tracked. Re-syncing without
answering that guarantees a repeat.

**Decision: verify end-to-end, not by unit suite.**
AGENTS.md is explicit twice over: the two sides can each be green and still not match, and
"file exists / static search / checkbox ticked" is not evidence the production chain works. For
`recall` in particular, only a real injection exchange with the Dart service proves anything.

**Decision: fail-open behaviour is untouchable.**
AGENTS.md §1 requires every injection failure to fail open. If `recall` gets populated or
`outcome` gets a consumer, neither may introduce a path that blocks a conversation.

## Risks / Trade-offs

- **Removing `outcome` breaks an external consumer.** → Precisely why it is not removed on
  internal-search evidence alone. Establish the external picture first.
- **Populating `recall` requires coordinated server-side change.** → It is a protocol change:
  both sides together plus one real end-to-end injection, per AGENTS.md §1.
- **Fixing the path changes which endpoint resolves.** → For whichever load route was using the
  stale copy, yes — that is the defect surfacing, and it should be observed rather than assumed
  benign.
- **Untracking `lib/` changes how consumers install.** → A real consequence for a plugin
  installed via package manager, which is why it is an open question rather than a decision.
- **Someone converges the locator copy too.** → Called out here, in the spec and in tasks.

## Migration Plan

1. Re-measure all three, and establish the external-consumer picture for `outcome` and `recall`.
2. Put both dispositions to the user.
3. Eliminate the path duplication; decide the `lib/` tracking question.
4. `npm run build`, `npm test`, `tsc --noEmit`.
5. Run one real end-to-end injection against the Dart service.
6. Confirm fail-open still holds on exception, timeout and malformed response.

## Open Questions

- **`outcome`: wire a consumer, or remove?** Needs the external-consumer picture first.
- **`recall`: populate in the adapter, or drop from the type?** Populating is a coordinated
  protocol change.
- **Should `lib/` be tracked at all?** If yes, the build must be part of every source change; if
  no, installation flow changes.
- **Which of the two duplicated path implementations is currently correct?** They have drifted,
  so one of them is already producing a wrong answer on some load route, and which is not yet
  established.
