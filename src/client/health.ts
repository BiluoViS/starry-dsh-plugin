/**
 * The health probe (CONTRACT.md §3.7).
 *
 * Its whole reason for existing is that resolve cannot tell the user what to do.
 * Resolve fails open by design: when it cannot reach Starry, the turn proceeds
 * uninjected and the only trace is a log line nobody reads. The user sees a
 * character that has quietly forgotten who it is, with no indication whether the
 * app is closed, they are signed out, or the key went stale.
 *
 * So this call maps every outcome onto one of four states, each with different
 * advice, and the settings card renders it. Note that `not-signed-in` arrives as
 * a 200: the service stays up across sign-out precisely so that state is
 * reportable, and treating it as an error here would collapse it back into
 * "unreachable" — the exact ambiguity the endpoint was added to remove.
 */
import { API_VERSION, buildStarryInjectionHeaders, HEALTH_PATH } from "./discovery.js";
import { fetchGatewayRead } from "./gateway-read.js";
import type {
  InjectionHealth,
  InjectionHealthAccount,
  InjectionHealthAssets,
} from "./types.js";

/**
 * Probe budget.
 *
 * Shorter than the resolve timeout on purpose: this runs on a timer in the
 * background, and unlike resolve it has nothing to lose by giving up early — a
 * stale status bar for one interval is invisible, whereas a slow probe holding a
 * socket is not. Resolve, by contrast, must clear a cold start because failing
 * costs the user an uninjected turn.
 */
const DEFAULT_HEALTH_TIMEOUT_MS = 1500;

export { DEFAULT_HEALTH_TIMEOUT_MS };

export interface HealthCheckOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  protocolVersion?: number;
  contractDigest?: string;
}

function isAccountShaped(value: unknown): value is InjectionHealthAccount {
  if (typeof value !== "object" || value === null) return false;
  const account = value as Record<string, unknown>;
  return (
    typeof account.displayName === "string" &&
    typeof account.accountRef === "string"
  );
}

function isAssetsShaped(value: unknown): value is InjectionHealthAssets {
  if (typeof value !== "object" || value === null) return false;
  const assets = value as Record<string, unknown>;
  return (
    typeof assets.characterCards === "number" &&
    Number.isFinite(assets.characterCards) &&
    typeof assets.worldbooks === "number" &&
    Number.isFinite(assets.worldbooks)
  );
}

/**
 * Ask the local service how it is doing.
 *
 * Never throws and never returns null: an unreachable service is a legitimate
 * answer (`offline`), not an error the caller has to handle separately.
 */
export async function checkHealth(
  options: HealthCheckOptions,
): Promise<InjectionHealth> {
  const checkedAt = Date.now();
  if (options.baseUrl.length === 0 || options.apiKey.length === 0) {
    return { state: "offline", message: "no endpoint configured", checkedAt };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;

  let response: Response;
  try {
    response = await fetchGatewayRead(options, HEALTH_PATH, {
      method: "GET",
      redirect: "error",
      headers: buildStarryInjectionHeaders({
        apiKey: options.apiKey,
        protocolVersion: options.protocolVersion,
        contractDigest: options.contractDigest,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // Connection refused, DNS, timeout — all mean the same thing to the user.
    return {
      state: "offline",
      message: error instanceof Error ? error.message : String(error),
      checkedAt,
    };
  }

  if (response.status === 401 || response.status === 403) {
    // Reachable but rejecting us: the published key changed or authorization
    // was revoked under a running plugin. Distinct from `offline`, and the fix
    // is different.
    return {
      state: "unauthorized",
      message:
        response.status === 403 ? "authorization revoked" : "api key rejected",
      checkedAt,
    };
  }
  if (!response.ok) {
    return {
      state: "offline",
      message: `unexpected status ${response.status}`,
      checkedAt,
    };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { state: "offline", message: "malformed health body", checkedAt };
  }

  if (typeof body !== "object" || body === null) {
    return { state: "offline", message: "malformed health body", checkedAt };
  }
  const parsed = body as Record<string, unknown>;

  if (parsed.status === "not-signed-in") {
    return { state: "not-signed-in", checkedAt };
  }
  if (parsed.status !== "ready") {
    return {
      state: "offline",
      message: `unknown health status ${String(parsed.status)}`,
      checkedAt,
    };
  }

  // `ready` without asset counts is a contract violation, not a partial
  // success: rendering "connected" with no counts is worse than saying the
  // reading is unusable.
  //
  // `account` is deliberately not required. Starry serves from the device
  // library whether or not anyone is signed in, so a signed-out app holding
  // cards answers `ready` with no account to name. Requiring it here reported
  // that app as `offline` -- the one state whose advice ("is Starry running?")
  // is wrong in every respect, since Starry was running and able to inject.
  // Treat it as identifying *who* is served, not whether anyone is.
  if (!isAssetsShaped(parsed.assets)) {
    return { state: "offline", message: "incomplete health body", checkedAt };
  }
  const account = isAccountShaped(parsed.account) ? parsed.account : undefined;

  return {
    state: "ready",
    ...(account === undefined
      ? {}
      : {
          account: {
            displayName: account.displayName,
            accountRef: account.accountRef,
          },
        }),
    assets: {
      characterCards: parsed.assets.characterCards,
      worldbooks: parsed.assets.worldbooks,
    },
    checkedAt,
  };
}
