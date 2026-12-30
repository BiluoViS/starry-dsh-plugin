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
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, lstatSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface DiscoveredEndpoint {
  port: number;
  apiKey: string;
  /** base URL for the injection endpoint, e.g. http://127.0.0.1:44777 or http://127.0.0.1:<port>/api/workspace/v1/gateway */
  baseUrl: string;
  /** Optional S1-Cutover E15 protocol version when proxying through Rust Host. */
  protocolVersion?: number;
  /** Optional S1-Cutover E15 contract digest when proxying through Rust Host. */
  contractDigest?: string;
}

// This file is minted by the Host for the gateway only. The owner ticket
// may signal that legacy discovery is stale, but must never be opened here.
const gatewayFile = "dsh-gateway-connection.json";
const ownerFile = "local-connection.json";
export const V1_CONTRACT_DIGEST = "fa54263d29adc322bcc76679dd4a91aeebae789af1dcf63438c6f919f0d36629";
export const V1_GATEWAY_PATH_PREFIX = "/api/workspace/v1/gateway";
const gatewayOrigin = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})(?![\s\S])/;
const gatewayKey = /^gw1-[0-9a-f]{64}(?![\s\S])/;

export function isScopedGateway(endpoint: Omit<DiscoveredEndpoint, "port">): boolean {
  if (!endpoint.baseUrl.endsWith(V1_GATEWAY_PATH_PREFIX)) return false;
  const address = gatewayOrigin.exec(endpoint.baseUrl.slice(0, -V1_GATEWAY_PATH_PREFIX.length));
  return !!address && Number(address[2]) <= 65535 && gatewayKey.test(endpoint.apiKey)
    && endpoint.protocolVersion === 1 && endpoint.contractDigest === V1_CONTRACT_DIGEST;
}

/** The desktop Host owns this directory, including creation on first start. */
export function defaultGatewayFilePath(): string {
  const root = process.env.STARRY_WORKSPACE_ROOT?.trim() || join(homedir(), ".starry-v1");
  return join(root, "runtime", gatewayFile);
}

/**
 * Builds standard headers for either direct legacy `/v1/*` or S1-Cutover Rust
 * Host `/api/workspace/v1/gateway/*` requests (attaching E15 protocol headers
 * when configured).
 */
export function buildStarryInjectionHeaders(options: {
  apiKey: string;
  protocolVersion?: number;
  contractDigest?: string;
  contentType?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "Host": "127.0.0.1",
    "Authorization": `Bearer ${options.apiKey}`,
    "X-Starry-Api-Version": API_VERSION,
  };
  if (options.protocolVersion !== undefined) {
    headers["X-Starry-Protocol-Version"] = String(options.protocolVersion);
  }
  if (options.contractDigest && options.contractDigest.length > 0) {
    headers["X-Starry-Contract-Digest"] = options.contractDigest;
  }
  if (options.contentType) {
    headers["Content-Type"] = options.contentType;
  }
  return headers;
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
  // Never fall through to a different workspace when one was selected.
  if (process.env.STARRY_WORKSPACE_ROOT?.trim()) return [defaultGatewayFilePath()];
  candidates.push(defaultGatewayFilePath());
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
 * Re-read a scoped Host ticket on every call, including expiry and permission
 * checks. An existing V1 owner or an unreadable ticket suppresses legacy keys.
 * Only legacy endpoints use the mtime cache and candidate fallback below.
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
  private cachedPath = "";

  constructor(
    filePaths: string[] = defaultEndpointFilePaths(),
    options: EndpointDiscoveryOptions = {},
  ) {
    // An active V1 ticket takes precedence over stale legacy discovery.
    const priority = (path: string) => {
      const name = basename(path).toLowerCase();
      if (name === gatewayFile) return 2;
      return name === ownerFile ? 1 : 0;
    };
    this.filePaths = [...filePaths].sort((a, b) => priority(b) - priority(a));
    this.onBadCandidate = options.onBadCandidate ?? null;
  }

  /** Path of the first discovery file that exists, or null. */
  firstExistingPath(): string | null {
    for (const p of this.filePaths) if (existsSync(p)) return p;
    return null;
  }

  /**
   * Resolve immediately before each request so Host rotation takes effect.
   */
  discover(): DiscoveredEndpoint | null {
    for (let index = 0; index < this.filePaths.length; index += 1) {
      const p = this.filePaths[index]!;
      if (basename(p).toLowerCase() === ownerFile) return null;
      const ticket = basename(p).toLowerCase() === gatewayFile;
      let raw: string;
      let mtimeMs = 0;
      try {
        const st = lstatSync(p, { throwIfNoEntry: false });
        if (!st) {
          if (ticket && (
            lstatSync(join(dirname(p), ownerFile), { throwIfNoEntry: false })
            || (basename(dirname(p)).toLowerCase() === "runtime"
              && lstatSync(join(dirname(dirname(p)), "node.db"), { throwIfNoEntry: false }))
          )) {
            return null;
          }
          continue;
        }
        if (!st.isFile() || (ticket && (!lstatSync(dirname(p)).isDirectory() || st.size > 65536 ||
          (process.platform !== "win32" && ((st.mode & 0o777) !== 0o600 || st.uid !== process.getuid?.()))))) {
          this.onBadCandidate?.({ kind: "unreadable", index });
          if (ticket) return null;
          continue;
        }
        if (!ticket && this.cachedPath === p && this.cached !== null && st.mtimeMs === this.cachedMtimeMs) return this.cached;
        mtimeMs = st.mtimeMs;
        const fd = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const actual = fstatSync(fd);
          if (!actual.isFile() || actual.dev !== st.dev || actual.ino !== st.ino ||
              (ticket && (actual.size > 65536 || actual.nlink !== 1 || actual.mode !== st.mode || actual.uid !== st.uid))) {
            throw new Error("Discovery file changed");
          }
          raw = readFileSync(fd, "utf8");
        } finally {
          closeSync(fd);
        }
      } catch {
        // Legacy files may fall through. A scoped ticket must fail closed.
        this.onBadCandidate?.({ kind: "unreadable", index });
        if (ticket) return null;
        continue;
      }
      let parsed: {
        port?: unknown;
        apiKey?: unknown;
        schema_version?: unknown;
        scopes?: unknown;
        workspace_id?: unknown;
        instance_id?: unknown;
        expires_at_ms?: unknown;
        origin?: unknown;
        bearer_token?: unknown;
        protocol_version?: unknown;
        contract_digest?: unknown;
      };
      try {
        parsed = JSON.parse(raw) as typeof parsed;
        if (!parsed || typeof parsed !== "object") throw new Error("invalid discovery document");
      } catch {
        this.onBadCandidate?.({ kind: "corrupt", index });
        if (ticket) return null;
        continue;
      }
      if (ticket) {
        const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}(?![\s\S])/;
        const address = typeof parsed.origin === "string" &&
          gatewayOrigin.exec(parsed.origin);
        if (parsed.schema_version !== 1 || !address || Number(address[2]) > 65535 ||
            !Array.isArray(parsed.scopes) || parsed.scopes.length !== 1 || parsed.scopes[0] !== "gateway.inject" ||
            typeof parsed.workspace_id !== "string" || !id.test(parsed.workspace_id) ||
            typeof parsed.instance_id !== "string" || !id.test(parsed.instance_id) ||
            typeof parsed.expires_at_ms !== "number" || !Number.isSafeInteger(parsed.expires_at_ms) ||
            parsed.expires_at_ms <= Date.now() || parsed.protocol_version !== 1 || parsed.contract_digest !== V1_CONTRACT_DIGEST ||
            typeof parsed.bearer_token !== "string" || !gatewayKey.test(parsed.bearer_token)) {
          this.onBadCandidate?.({ kind: "corrupt", index });
          return null;
        }
        return {
          port: Number(address[2]),
          apiKey: parsed.bearer_token,
          baseUrl: String(parsed.origin) + V1_GATEWAY_PATH_PREFIX,
          protocolVersion: parsed.protocol_version,
          contractDigest: parsed.contract_digest,
        };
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
      this.cachedPath = p;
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
