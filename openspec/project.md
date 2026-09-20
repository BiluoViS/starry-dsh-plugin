# Starry DSH Plugin

TypeScript plugin that consumes the Starry injection service from an external host.

## Boundary

- Owns the client half of the injection contract; the server half lives in
  `starry_injection_service`.
- Discovery must locate the endpoint file the service actually writes, including the XDG path
  on Linux.

## Conventions

- Contract fields are only considered wired when both ends actually produce and consume them.
- Tests: `tsc --noEmit` must report zero diagnostics and the suite (108 cases as of 2026-09-19)
  must pass.

## Known governance context (2026-09-19)

- `outcome` is received but discarded; `recall` is supported server-side but not sent.
- Endpoint default path resolution is implemented twice.
