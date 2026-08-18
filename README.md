# @starry/dsh-plugin

Starry middleware for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): every LLM request is
rewritten through the local Starry service (character cards + worldbook injection, full-prompt reordering) before
it leaves the machine. The rewritten request is handed back to DSH, which sends it to the real model with its own
credentials — Starry never touches your LLM key, and conversation content never leaves your machine.

Contract baseline: [CONTRACT.md](./CONTRACT.md).

## How it works

```
DSH agent loop → llm/stream waterfall → this plugin → POST 127.0.0.1:<port>/v1/rewrite
   (for await)                          ↑                                      ↓
   normal request        ← fail-open on any error ←   Starry core rewrites messages
```

- The plugin listens on DSH's official `llm/stream` waterfall — the one seam every LLM call passes through.
- The Starry app is discovered via its endpoint file (`~/Library/Application Support/Starry/endpoint.json` or
  `%APPDATA%\Starry\endpoint.json`), which carries the port and API key; no manual host/key configuration needed.
- No key yet? The plugin writes a `pending-auth.json` marker and keeps passing requests through untouched; the
  Starry app pops a dialog to create or pick a key.
- Any failure (timeout 300ms, 4xx/5xx, network) falls back to the original request: **the middleware must never
  break the user's conversation**.

## Install

```bash
dsh plugin --profile <name> add @starry/dsh-plugin
```

### A restart is required — and dsh cannot restart itself

Installing does **not** activate the plugin in a running server. Verified
empirically: `dsh plugin add` updates the resolved config tree, but the live
process never re-reads it — the host half is not applied and the browser never
receives the plugin in its boot graph (`/plugins/graph` → 404). The bundled HMR
watcher does not bridge this: it stat-polls the bundles of rows **already** in
the graph, so a package absent at boot is outside what it watches.

This matters when an agent running *inside* dsh installs the plugin: it cannot
restart the server, because that server is what hosts the agent session — killing
it kills whoever would bring it back.

`restart-dsh.sh` breaks that circular dependency:

```bash
# point at the installed package (adjust the profile name if it is not `web`)
STARRY="$HOME/.dsh/profiles/web/node_modules/@starry/dsh-plugin"

# schedule a restart 10s from now, then let the session end
bash "$STARRY/scripts/restart-dsh.sh" --delay 10

# inspect first, change nothing
bash "$STARRY/scripts/restart-dsh.sh" --status
bash "$STARRY/scripts/restart-dsh.sh" --dry-run
```

The worker re-executes itself into **its own session** (setsid), so it survives
the caller's teardown, waits out the delay, cycles the server, and confirms in
`$TMPDIR/dsh-restart.log`:

```
00:29:47 sending SIGTERM to 13417
00:29:48 starting: /…/dsh web (cwd: /Users/…/Documents)
00:29:49 dsh web is back up
```

Two details worth knowing, both learned the hard way:

- **A plain `cmd &` + `disown` is not enough.** It clears the parent link but
  leaves the worker in the caller's *process group*, where a group-directed
  SIGTERM — exactly what an exiting session sends — still reaches it. The script
  uses setsid(2), falling back to a python3/perl double-fork on macOS (which
  ships no `setsid(1)`), and warns if it can only manage `nohup`.
- **The server is matched by command line, not by port.** A browser tab connected
  to `127.0.0.1:3080` also appears in `lsof -ti:3080`, so killing port holders
  would take out Chrome helpers instead of dsh. The restart also reuses the
  server's own working directory, since dsh resolves the workspace from it.

Rewriting is live once dsh is back. Configuration below is optional — every key
has a working default.

## Per-session bindings

Each session carries **its own** character card and worldbooks. The settings are
only the defaults a NEW session starts from — editing them never reaches back into
sessions that already exist.

```
new session  →  inherits the defaults  →  edit its binding  →  that session only
```

- **Multiple worldbooks per session**, ordered: array order is NOT a book-level
  priority — it decides neither which book survives nor how the budget is split.
  It is only the order entries are flattened in, which becomes each entry's
  `sourceOrder` and therefore acts purely as a tie-break between entries sharing
  the same `insertion_order`. See CONTRACT.md §2 and §3.5.
- Clearing a session's binding is remembered as "bound to nothing" — changing the
  defaults later will not silently re-arm it.
- Bindings are stored per session id in the `starry` settings section, so they
  persist across restarts.

The right-click menu entry (会话 → 绑定角色) needs one small edit inside DSH's
workspace bundle, because DSH's session menu is a hardcoded array with no slot for
plugins to contribute to. That edit is **optional** — everything above works
without it, you just set the defaults instead of per-session values.

→ **[docs/ui-patch-guide.md](./docs/ui-patch-guide.md)** walks an AI assistant
through the 4 wiring points, and `npm run verify-ui-patch` proves in a real browser
whether the result actually works (menu entry present, dialog opens, ＋/✕ add and
remove worldbook rows, the binding survives a reopen, zero console errors).

The dialog itself, the multi-value editing, and all persistence are shipped in this
package and built from DSH's own `Modal` / `Input` / `Button` primitives — so it
matches the native 重命名会话 dialog, follows theme changes, and keeps matching if
another plugin restyles the shell. The patch is pure wiring: no UI, no storage
logic.

## Configuration

Two ways in. **The config file always works; the settings card needs a one-line
patch to DSH itself** (see the note below it).

### A. Profile config file — recommended, zero-touch

Edit `~/.dsh/profiles/<name>/cordis.patch.yml` and target the `starry` entry by id:

```yaml
- id: starry
  config:
    defaultCharacterCardId: 'ailore-1-6-251015'
    defaultWorldbookIds:
      - 'ailore-1-6-251015'
      - 'lore-shared-geo-01'
    injectRatio: 0.7
```

Restart `dsh` to apply. This layer is the schema's composition `base`, so it also
supplies the defaults the settings card resets to.

| Key | Default | Meaning |
|---|---|---|
| `defaultCharacterCardId` | `''` | Character card a **new** session starts bound to; empty binds nothing |
| `defaultWorldbookIds` | `[]` | Worldbooks a **new** session starts bound to; order is the entry flatten order, not a book-level priority |
| `injectRatio` | `0.7` | Injection budget ratio (headroom = `min(0.8, injectRatio) × window − estimate − 5%`) |
| `baseUrl` | `''` | Manual endpoint. **Empty means discovery** — only set it when Starry is not where discovery looks |
| `apiKey` | `''` | Key minted in the Starry app. Same rule: empty means discovery |

`baseUrl` and `apiKey` are applied **as a pair**. Setting one without the other
is ignored — the whole override falls back to discovery, with a warning in the
log. That is deliberate: a keyless request would draw a 401, fail-open would
swallow it, and the user would be left with no injection and no visible cause.

Both should normally stay empty. The Starry app writes `{ port, apiKey }` to its
discovery file on startup and the adapter reads it automatically, which is why
the contract exposes no route to mint a key — creation lives inside the app.
These fields exist for what discovery cannot reach: Starry on another host or
port, a discovery file in a non-standard location, or a compatible service run
by hand.

Precedence is **settings → `cordis.patch.yml` → discovery**. Settings come first
because they take effect on the next request, while the YAML needs a restart.

The pre-session-binding keys `characterCardId` / `worldbookId` are still read and
folded into the two fields above, so an older profile keeps working without edits.
Migration happens at read time only — your file is never rewritten behind your back.
| `timeoutMs` | `300` | Rewrite call timeout before fail-open |
| `baseUrl` / `apiKey` | — | Manual endpoint override when no discovery file exists (advanced) |

### B. Settings card — needs one patch to DSH

DSH gates its configuration API behind a hard-coded allowlist in
`@deepseek-ai/dsh-host-apiproxy`:

```js
const WEB_SETTINGS_NAMESPACES = ["agent-loop", "shell", "locale", ...];
```

Its own comment is explicit about the intent — *"The settings seam remains
general; a future registration does not become remotely readable or writable by
default."* A namespace outside that array is reported to the browser as
`unavailable` regardless of how correctly the host half registered it, so **no
third-party plugin can show a settings card until DSH opens that seam.** (DSH's
own `agent-default-model` is in the same position: registered, allowlisted
nowhere, and cardless.)

To opt in on your own machine:

```bash
node "$STARRY/scripts/expose-settings-card.mjs"
```

Then restart `dsh` and open **Settings → Plugins → Plugin configuration**. The
Starry card appears beside 终端 / Agent 循环 / 网页搜索, with the three fields above
plus per-field reset.

To undo:

```bash
node "$STARRY/scripts/expose-settings-card.mjs" --revert
```

The script is idempotent, backs the file up before writing
(`index.js.starry-backup`), and exits 0 on every failure so it can never break an
install. **A DSH upgrade reinstalls the proxy and drops the patch — re-run it after
upgrading.** If you would rather not patch a dependency, use option A; it is not a
lesser path, just a non-graphical one.

Power users can additionally tune DSH's own compression knobs in the same
`cordis.patch.yml` (`thresholdRatio` / `retainRatio` / `modelPolicies`) — see
CONTRACT.md §9.

## Package layout

```
src/client/   @starry/client — host-agnostic protocol layer (discovery, rewrite call,
               budget math, restore). Reused by other TypeScript hosts (e.g. opencode).
src/dsh/      this adapter — the llm/stream seam + DSH request-shape conversion.
client/       the browser half — the settings card, plain CJS for DSH's module loader.
scripts/      expose-settings-card.mjs — opt-in DSH allowlist patch (see Configuration B).
```

Other TypeScript hosts: import `@starry/dsh-plugin/client`, implement only your seam and the
request-shape conversion (typically tens of lines), then add a config schema.
