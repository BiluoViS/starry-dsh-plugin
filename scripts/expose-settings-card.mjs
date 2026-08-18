#!/usr/bin/env node
/**
 * Expose the `starry` settings namespace to DSH's configuration clients, so the
 * plugin's card appears in Settings → Plugins → Plugin configuration.
 *
 * WHY THIS EXISTS
 * ---------------
 * `@deepseek-ai/dsh-host-apiproxy` gates `settings.describe` / `settings.mutate`
 * behind a hard-coded allowlist:
 *
 *     const WEB_SETTINGS_NAMESPACES = ["agent-loop", "shell", "locale", ...];
 *
 * Its own comment states the intent plainly: "The settings seam remains
 * general; a future registration does not become remotely readable or writable
 * by default." A namespace absent from that array is reported to the browser as
 * `unavailable` no matter how correctly the host half registered it, so a
 * third-party plugin cannot surface a settings card without an entry there. DSH
 * offers no configuration seam for it, and one npm package cannot alter
 * another's source through supported means — hence this opt-in patch.
 *
 * The middleware itself does NOT need this. `llm/stream` rewriting works with or
 * without the patch, and every value is configurable from
 * `~/.dsh/profiles/<name>/cordis.patch.yml`. This only buys the GUI.
 *
 * PROPERTIES
 * ----------
 * - Idempotent: re-running is a no-op once the namespace is present.
 * - Reversible: `--revert` restores the pristine file from the backup.
 * - Non-fatal: exits 0 on every failure, so `npm install` is never broken.
 * - Honest: prints exactly what it touched, and says so when it changed nothing.
 *
 * A DSH upgrade reinstalls the proxy and drops the patch; re-run this script.
 *
 * Usage:
 *   node scripts/expose-settings-card.mjs [--revert] [--dsh <path-to-dsh-bin>]
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The namespace this plugin registers; must match STARRY_SETTINGS_NAMESPACE. */
const NAMESPACE = "starry";
/** Marker making the inserted entry recognizable, idempotent, and removable. */
const MARKER = "/* @starry/dsh-plugin: exposed by expose-settings-card.mjs */";
const BACKUP_SUFFIX = ".starry-backup";

const args = process.argv.slice(2);
const revert = args.includes("--revert");
const explicitDsh = args.includes("--dsh") ? args[args.indexOf("--dsh") + 1] : undefined;

/** Report and leave the installer healthy: a missing GUI is not a failed install. */
function bail(reason, hint) {
  console.log(`[starry] settings card not patched: ${reason}`);
  if (hint !== undefined) console.log(`[starry] ${hint}`);
  process.exit(0);
}

/**
 * Resolve the apiproxy module inside whichever DSH installation owns the `dsh`
 * binary on PATH, following symlinks (npm, pnpm, and volta each shim it
 * differently).
 * @returns absolute path to the proxy's index.js, or undefined when not found.
 */
function findApiProxy() {
  let binPath = explicitDsh;
  if (binPath === undefined) {
    try {
      const which = process.platform === "win32" ? "where" : "which";
      binPath = execFileSync(which, ["dsh"], { encoding: "utf8" }).split(/\r?\n/)[0]?.trim();
    } catch {
      return undefined;
    }
  }
  if (binPath === undefined || binPath === "") return undefined;

  let real;
  try {
    real = realpathSync(resolve(binPath));
  } catch {
    return undefined;
  }

  // .../@deepseek-ai/dsh/lib/bin.js → walk up looking for the nested install,
  // then for the flat layout where the proxy sits beside dsh itself.
  let dir = dirname(real);
  for (let depth = 0; depth < 6; depth += 1) {
    const nested = join(dir, "node_modules", "@deepseek-ai", "dsh-host-apiproxy", "lib", "index.js");
    if (existsSync(nested)) return nested;
    const sibling = join(dirname(dir), "dsh-host-apiproxy", "lib", "index.js");
    if (existsSync(sibling)) return sibling;
    dir = dirname(dir);
  }
  return undefined;
}

const target = findApiProxy();
if (target === undefined) {
  bail(
    "could not locate @deepseek-ai/dsh-host-apiproxy",
    "Pass the dsh binary explicitly: node scripts/expose-settings-card.mjs --dsh \"$(which dsh)\"",
  );
}

const backup = `${target}${BACKUP_SUFFIX}`;

if (revert) {
  if (!existsSync(backup)) bail(`no backup at ${backup}`, "nothing to revert");
  try {
    copyFileSync(backup, target);
  } catch (error) {
    bail(`cannot restore ${target}: ${error instanceof Error ? error.message : String(error)}`);
  }
  console.log(`[starry] reverted ${target} from backup`);
  console.log("[starry] restart dsh for the change to take effect");
  process.exit(0);
}

let source;
try {
  source = readFileSync(target, "utf8");
} catch (error) {
  bail(`cannot read ${target}: ${error instanceof Error ? error.message : String(error)}`);
}

if (source.includes(MARKER)) {
  console.log(`[starry] "${NAMESPACE}" already exposed; nothing to do`);
  process.exit(0);
}

// Anchor on the declaration's shape, not a line number: the bundle is generated,
// so offsets move between releases while this shape stays stable.
const anchor = /const WEB_SETTINGS_NAMESPACES = \[/;
const match = anchor.exec(source);
if (match === null) {
  bail(
    "WEB_SETTINGS_NAMESPACES not found — this DSH release may have changed the settings boundary",
    "Configure the plugin from cordis.patch.yml instead; see the README.",
  );
}

// Detect an entry added by hand or by an older marker, so the array never ends
// up holding the namespace twice.
const arrayEnd = source.indexOf("]", match.index);
const arrayBody = arrayEnd === -1 ? "" : source.slice(match.index, arrayEnd);
if (new RegExp(`["']${NAMESPACE}["']`).test(arrayBody)) {
  console.log(`[starry] "${NAMESPACE}" is already in WEB_SETTINGS_NAMESPACES; nothing to do`);
  process.exit(0);
}

// Insert as the array's first element: membership is order-independent, and this
// avoids depending on how the last existing entry is punctuated.
const insertAt = match.index + match[0].length;
const patched = `${source.slice(0, insertAt)}\n\t"${NAMESPACE}", ${MARKER}${source.slice(insertAt)}`;

try {
  if (!existsSync(backup)) copyFileSync(target, backup);
  writeFileSync(target, patched);
} catch (error) {
  bail(
    `cannot write ${target}: ${error instanceof Error ? error.message : String(error)}`,
    "That DSH installation is not writable by this user. Re-run with the right permissions, "
      + "or configure the plugin from cordis.patch.yml instead.",
  );
}

console.log(`[starry] exposed "${NAMESPACE}" in ${target}`);
console.log(`[starry] backup written to ${backup}`);
console.log("[starry] restart dsh, then open Settings → Plugins → Plugin configuration");
