## Context

Two classes of hygiene, both verified in the tree.

**Non-reproducible devDependencies.** `package.json:64-65` set `@deepseek-ai/cordis` and
`@deepseek-ai/schemastery` to `latest`. `npm ls` and `package-lock.json` resolve them to
`cordis@4.0.1` and `schemastery@3.18.1`. `cordis` is also a `peerDependency` (`>=0.x`), so the dev
pin only needs to match a version the host provides; pinning the actually-resolved version keeps
local builds reproducible without narrowing the peer contract.

**Stale governance notes.** Both bullets were written before the archived change
`2026-09-22-converge-unwired-plugin-surfaces`:

- `outcome` is now consumed: `src/dsh/index.ts:760` branches on `plan.outcome === "noBinding"`.
- `defaultFirstEndpointPath()` (`src/dsh/index.ts:1015`) is a three-line wrapper that returns
  `defaultEndpointFilePaths()[0]` from `src/client/discovery.ts:64`. The "implemented twice" claim
  overstates a thin delegation.

## Goals / Non-Goals

Goals:

- Dev builds resolve to a fixed version instead of a moving `latest`.
- The governance notes match the code.

Non-Goals:

- Changing runtime dependencies or the peerDependency ranges.
- Reworking endpoint path resolution.
- The `restart-dsh` bash script on Windows (needs_decision).

## Decisions

**Decision: pin exact resolved versions, not caret ranges.** The task asks to "钉死" (nail)
`latest`; exact `4.0.1` / `3.18.1` is the tightest reproducible pin and matches what is already
installed and locked.

## Risks / Trade-offs

- Pinning exact versions may lag future patches. → That is the trade the audit asked for
  (reproducibility over automatic upgrades); the lockfile already fixes these exact versions.
- Documentation-only note edits carry no behavioral risk.

## Migration Plan

1. Edit `package.json` devDependencies: `latest` → `4.0.1` (cordis), `3.18.1` (schemastery).
2. `npm install` to keep `package-lock.json` consistent with the pinned spec.
3. Edit both stale bullets in `openspec/project.md`.
4. Run `npm run build` (`tsc -p tsconfig.json`) / `tsc --noEmit`.

Rollback: revert the two manifest lines and the two doc bullets.

## Open Questions

None.
