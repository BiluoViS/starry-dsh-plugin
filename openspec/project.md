# Starry DSH Plugin

TypeScript plugin for DeepSeek Harness. It consumes the paired Workspace Host
and the Starry injection protocol; it does not embed a Dart or Rust compiler.

## Boundary

- The plugin owns the DSH integration, selection/binding, durable session
  behavior and public protocol SDK. The injection service owns the server
  protocol; the Rust compiler and authorized Workspace Host own compilation
  and execution decisions.
- `src/client/` is the TypeScript protocol SDK, distinct from the host browser
  entrypoint. `src/browser/index.cjs` is the single browser runtime source;
  `scripts/build-browser.mjs` produces `client/index.js`. Do not hand-edit
  the generated browser entrypoint.
- Discover the real endpoint written by the service, including XDG on Linux.
  Bind sessions to the actual authorized role/edition/workspace; no implicit
  broad access or separate compilation authority. Role bindings are owned by
  the current native storage domain; old history is read-only. Web role open
  requires a verified owner receipt; existing-role changes remain native-only.
- Retain the documented non-DSH direct client contract unless its external
  consumers and migration are established. A no-reference count in DSH is
  not sufficient.

## Conventions and verification

Follow `AGENTS.md`, `CONTRACT.md`, and `package.json`. Use the locked Node
dependencies, build and verify generated output, and run the affected tests
plus necessary stock-host/pack validations. Explicit fixed-source integration
checks must use the actual clean Git producers; an optional skip is not a pass. TypeScript and browser output must correspond to
the sources under test. A local fixture cannot certify a real paired Host.

The active specifications govern the current contract; old line locations,
case counts and past diagnostics are private historical evidence, not an
alternative version or current acceptance claim.
