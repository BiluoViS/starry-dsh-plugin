# DSH Plugin Greenfield Cleanup

## Why

Direct-fix items left by the 2026-09-23 greenfield audit, verified against the tree:

- `package.json` pins two devDependencies to `latest` (`@deepseek-ai/cordis`,
  `@deepseek-ai/schemastery`). `latest` is a moving target, so builds are non-reproducible. The
  actually resolved versions are `cordis@4.0.1` and `schemastery@3.18.1` (confirmed via
  `npm ls` / `package-lock.json`).
- `openspec/project.md` claims "`outcome` is received but discarded". That is false: the plugin
  reads `body.outcome` and branches on `plan.outcome === "noBinding"`
  (`src/dsh/index.ts:760`).
- `openspec/project.md` claims "Endpoint default path resolution is implemented twice". That is
  not real duplication: `defaultFirstEndpointPath()` (`src/dsh/index.ts:1015`) is a three-line
  wrapper around `defaultEndpointFilePaths()[0]` (`src/client/discovery.ts:64`).

## What Changes

- Pin `@deepseek-ai/cordis` and `@deepseek-ai/schemastery` in `devDependencies` to their resolved
  versions (`4.0.1` and `3.18.1`), replacing `latest`.
- Correct both stale bullets in `openspec/project.md`: `outcome` is consumed, and the path
  resolution is a thin wrapper, not a duplicate implementation.

## Out of Scope

- `restart-dsh` script uses bash on Windows (DSH-AUDIT-002, needs_decision).
