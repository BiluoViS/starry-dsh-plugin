/**
 * Endpoint discovery (CONTRACT.md §4-5).
 *
 * The Starry app writes `{ port, apiKey }` to a well-known file (0600) when a
 * logged-in user is running. Any host adapter reads this file instead of
 * asking the user to configure host/port/key by hand. There is deliberately
 * NO HTTP endpoint to create or fetch a key — creation lives inside the app;
 * the host's only interaction is the pending-auth file it may drop to
 * trigger the app's authorization dialog.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface DiscoveredEndpoint {
  port: number;
  apiKey: string;
  /** base URL for the injection endpoint, e.g. http://127.0.0.1:44777 */
  baseUrl: string;
}

export const DEFAULT_PORT = 44777;
export const API_VERSION = "1";
/**
 * The one and only endpoint: resolve what to inject (CONTRACT.md §3.6).
 *
 * The host asks what to inject and places the content in its own durable
 * channels; nothing is rewritten in flight.
 */
export const RESOLVE_INJECTIONS_PATH = "/v1/injections:resolve";

/**
 * Liveness and session state (CONTRACT.md §3.7).
 *
 * Answers 200 even when signed out — "no account bound" is a business state in
 * the body, not a transport failure. See `checkHealth`.
 */
export const HEALTH_PATH = "/v1/health";

/**
 * The read-only bindings view (CONTRACT.md 7).
 *
 * Read-only by construction: there is one writer of bindings, the Flutter
 * control plane, and this endpoint deliberately offers no way to become a
 * second one. Used to show which card and books a workspace resolves to, so
 * "no injection" can be explained instead of merely observed.
 */
export const BINDINGS_PATH = "/v1/bindings";

/**
 * Default discovery-file locations per platform.
 *
 * Must stay in step with the writer, `EndpointDiscoveryFile` in
 * starry_injection_service: a path this list does not contain is a path the
 * plugin cannot see, and because both seams fail open the symptom is not an
 * error but a character that silently arrives without its card.
 *
 * Linux is listed explicitly. It used to fall into the darwin branch, so the
 * only candidates were the macOS Application Support path and the ~/.starry
 * fallback -- while the app writes under XDG. The two sets did not intersect,
 * which made discovery on Linux always return null.
 */
export function defaultEndpointFilePaths(): string[] {
  const home = homedir();
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (appData) candidates.push(join(appData, "Starry", "endpoint.json"));
  } else if (process.platform === "linux") {
    // XDG first, exactly as the writer resolves it: $XDG_CONFIG_HOME/Starry
    // when set and non-blank, otherwise ~/.config/Starry.
    const configHome = process.env.XDG_CONFIG_HOME;
    if (configHome && configHome.trim() !== "") {
      candidates.push(join(configHome, "Starry", "endpoint.json"));
    }
    candidates.push(join(home, ".config", "Starry", "endpoint.json"));
  } else {
    candidates.push(join(home, "Library", "Application Support", "Starry", "endpoint.json"));
  }
  // fallbacks kept for dev builds / other layouts
  candidates.push(join(home, ".starry", "endpoint.json"));
  return candidates;
}

export interface PendingAuth {
  pluginId: string;
  pluginName: string;
  timestamp: string;
}

/** Write the pending-auth marker that makes the Starry app show its dialog. */
export function writePendingAuth(filePath: string, pending: PendingAuth): void {
  mkdirSync(filePath.replace(/\/[^/]+$/, ""), { recursive: true });
  writeFileSync(filePath, JSON.stringify(pending, null, 2), { mode: 0o600 });
}

/** Per-candidate diagnosis reported when a discovery file exists but is unusable. */
export type DiscoveryDiagnosis =
  | { kind: "corrupt"; index: number }
  | { kind: "unreadable"; index: number };

export interface EndpointDiscoveryOptions {
  /**
   * Called once per bad candidate, IN ORDER, before the loop falls through to
   * the next candidate. Never carries the file's contents or apiKey; `index`
   * is the candidate's position in the list, enough for an admin to correlate.
   */
  onBadCandidate?: (diagnosis: DiscoveryDiagnosis) => void;
}

/**
 * Read the discovery file with a cheap mtime cache.
 * Returns null when no file exists (Starry not installed / not running).
 *
 * Three outcomes, deliberately distinct:
 *
 * - **missing**: no candidate exists. Normal — Starry has never published
 *   itself here, or it is not running. No diagnosis is reported.
 * - **corrupt**: the file exists but is not valid JSON, or its JSON does not
 *   carry a numeric `port` and a non-empty string `apiKey`. Reported, and
 *   then the loop CONTINUES to the next candidate instead of giving up.
 * - **unreadable**: the file exists but could not be read (permissions,
 *   EISDIR, race-deleted). Reported, and the loop continues too.
 *
 * The fall-through matters: on Windows the primary candidate lives under
 * `%APPDATA%`, and the `~/.starry` dev fallback is a real, valid endpoint. A
 * corrupt primary used to make discovery return null unconditionally, which
 * presented as "no injection" with nothing logged.
 */
export class EndpointDiscovery {
  private readonly filePaths: string[];
  private readonly onBadCandidate: NonNullable<EndpointDiscoveryOptions["onBadCandidate"]> | null;
  private cached: DiscoveredEndpoint | null = null;
  private cachedMtimeMs = -1;

  constructor(
    filePaths: string[] = defaultEndpointFilePaths(),
    options: EndpointDiscoveryOptions = {},
  ) {
    this.filePaths = filePaths;
    this.onBadCandidate = options.onBadCandidate ?? null;
  }

  /** Path of the first discovery file that exists, or null. */
  firstExistingPath(): string | null {
    for (const p of this.filePaths) if (existsSync(p)) return p;
    return null;
  }

  /**
   * Re-read only when the file's mtime changed since the last read.
   * Cheap enough to call before every request.
   */
  discover(): DiscoveredEndpoint | null {
    for (let index = 0; index < this.filePaths.length; index += 1) {
      const p = this.filePaths[index]!;
      if (!existsSync(p)) continue;
      let raw: string;
      let mtimeMs = 0;
      try {
        const st = statSync(p);
        if (this.cached !== null && st.mtimeMs === this.cachedMtimeMs) return this.cached;
        mtimeMs = st.mtimeMs;
        raw = readFileSync(p, "utf8");
      } catch {
        // Read/stat failed (permissions, EISDIR, race). Report and try the
        // next candidate rather than declaring the endpoint gone.
        this.onBadCandidate?.({ kind: "unreadable", index });
        continue;
      }
      let parsed: { port?: unknown; apiKey?: unknown };
      try {
        parsed = JSON.parse(raw) as { port?: unknown; apiKey?: unknown };
      } catch {
        this.onBadCandidate?.({ kind: "corrupt", index });
        continue;
      }
      if (
        typeof parsed.port !== "number"
        || typeof parsed.apiKey !== "string"
        || parsed.apiKey.length === 0
      ) {
        // Valid JSON, wrong shape: report and keep looking.
        this.onBadCandidate?.({ kind: "corrupt", index });
        continue;
      }
      this.cached = {
        port: parsed.port,
        apiKey: parsed.apiKey,
        baseUrl: `http://127.0.0.1:${parsed.port}`,
      };
      this.cachedMtimeMs = mtimeMs;
      return this.cached;
    }
    return null;
  }
}

/** Stable plugin identity used for pending-auth and authorization lists. */
export function pluginFingerprint(name: string, version: string): string {
  return createHash("sha256").update(`${name}@${version}`).digest("hex").slice(0, 12);
}
