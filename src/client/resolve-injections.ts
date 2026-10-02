/**
 * The resolve-injections call (CONTRACT.md §1, §3.6, §7).
 *
 * Host-agnostic: takes a base URL, key, and request; returns either an injection
 * plan or a classified failure. Every failure is a *failure to report*, not a
 * throw — the host adapter decides fail-open behavior from the kind.
 */
import { API_VERSION, RESOLVE_INJECTIONS_PATH } from "./discovery.js";
import type {
  InjectionFailure,
  InjectionFailureKind,
  ResolveInjectionsRequest,
  ResolveInjectionsResult,
} from "./types.js";

/**
 * Loopback call budget.
 *
 * This does not race the LLM. The call sits inside a synchronous host waterfall
 * (`agent/pre-step`, `system-prompt/assemble`), so its cost is added to total
 * latency rather than overlapped with generation — which is exactly why the
 * budget must cover the worst case instead of the typical one.
 *
 * Measured against the real service (3 Kalabiyou books, 22 entries):
 *
 * ```
 * first request after start   379.4ms   ← JIT, file reads, JSON parse
 * subsequent requests         1.9-2.6ms
 * ```
 *
 * A 300ms budget therefore expired on *every* first request. Failure is
 * fail-open and silent by design, so the visible symptom was a character who
 * forgets its own backstory in the first exchange of a session and behaves
 * correctly thereafter — an intermittent bug with no error anywhere.
 *
 * 2000ms is chosen to clear that cold start by ~5x rather than to sit just above
 * it: the measurement is one machine's, and a slower disk, a larger binding, or a
 * cold page cache all push the first call up. The cost of being generous is
 * bounded and rare (one slow first turn, only if the service is genuinely
 * wedged); the cost of being tight is silent, recurring, and looks like the
 * character is broken.
 */
const DEFAULT_TIMEOUT_MS = 2000;

/**
 * Re-exported so the plugin's config schema declares the same default.
 *
 * Two literals drifted apart once already: the client said 300 while the schema
 * also said 300, and changing one would have left the settings card advertising a
 * default the client no longer used — a discrepancy the user reads as "I changed
 * it and nothing happened".
 */
export { DEFAULT_TIMEOUT_MS };

export interface InjectionCallOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Map an HTTP status onto the fail-open kinds defined by §7. */
function classify(status: number): InjectionFailureKind {
  if (status === 401) return "unauthorized";
  if (status === 404) return "not-found";
  if (status >= 400 && status < 500) return "bad-request";
  return "unavailable"; // 5xx and anything else
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Whether one array element is a usable entry (§3.6).
 *
 * Checked field by field rather than "is an object", because everything here is
 * load-bearing downstream: `book`/`uid` form the dedupe token written to the
 * durable log, `content` is what reaches the model, and `insertionOrder` decides
 * placement. A single malformed element would otherwise inject `undefined` text
 * or poison the dedupe set with `"undefined:undefined"` — silently, since the
 * call reported success.
 */
function isEntryShaped(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  if (!isNonEmptyString(entry.book)) return false;
  // `uid` is a String identity, never a number: it can be symbolic
  // (`"intro-a"`) and must be compared as text.
  if (!isNonEmptyString(entry.uid)) return false;
  if (typeof entry.content !== "string") return false;
  if (typeof entry.insertionOrder !== "number" || !Number.isFinite(entry.insertionOrder)) {
    return false;
  }
  // `key` is presentation-only, so absent/null is fine — but a non-string is a
  // sign the shape drifted.
  if (entry.key !== undefined && entry.key !== null && typeof entry.key !== "string") {
    return false;
  }
  return true;
}

/** Whether `card` is `null`, absent, or a fully-formed card (§3.6). */
function isCardShaped(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== "object") return false;
  const card = value as Record<string, unknown>;
  return typeof card.name === "string" && typeof card.systemText === "string";
}

/** Whether a parsed body is shaped like a resolve response (§3.6). */
function isResolveShaped(body: unknown): body is ResolveInjectionsResult {
  if (typeof body !== "object" || body === null) return false;
  const candidate = body as { entries?: unknown; card?: unknown };
  if (!Array.isArray(candidate.entries)) return false;
  if (!candidate.entries.every(isEntryShaped)) return false;
  // `card` is `{...} | null`; absent is tolerated and read as "no card" so a
  // service that omits the key instead of sending null still works.
  return isCardShaped(candidate.card);
}

/**
 * POST the resolve request to the local Starry service.
 *
 * Never throws for transport-level issues — those become
 * `{ kind: "unavailable" }`. Returns null only on programmer error
 * (missing baseUrl/key), which callers should treat as "not configured".
 *
 * A 200 whose body is not resolve-shaped is reported as `bad-request` rather
 * than returned: the caller would otherwise read `entries` off an arbitrary
 * object and inject nothing while believing the call succeeded.
 */
export async function resolveInjections(
  request: ResolveInjectionsRequest,
  options: InjectionCallOptions,
): Promise<ResolveInjectionsResult | InjectionFailure | null> {
  if (options.baseUrl.length === 0 || options.apiKey.length === 0) return null;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchImpl(`${options.baseUrl}${RESOLVE_INJECTIONS_PATH}`, {
      method: "POST",
      headers: {
        "Host": "127.0.0.1",
        "Authorization": `Bearer ${options.apiKey}`,
        "X-Starry-Api-Version": API_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // network error or timeout
    return {
      kind: "unavailable",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (!response.ok) {
    // Do NOT echo the response body into `message`: a future server error page
    // may carry absolute paths, stack frames, or workspace directories, and
    // `planOrNull` logs this string. Only the status and classified kind are
    // safe to surface; the kind already tells the host what to do.
    return {
      kind: classify(response.status),
      status: response.status,
      message: `HTTP ${response.status}`,
    };
  }

  try {
    const body: unknown = await response.json();
    if (!isResolveShaped(body)) {
      return {
        kind: "bad-request",
        status: 200,
        message: "resolve response was not resolve-shaped",
      };
    }
    // `outcome` is forwarded, not dropped. The service sends it precisely so a
    // host can distinguish "nothing is bound here" from "bound, nothing matched",
    // and this client IS that host -- discarding it at the boundary destroyed the
    // only reason the field exists. Unknown values are treated as absent rather
    // than passed through, so a future enum member cannot reach the settings card
    // as raw text.
    const outcome =
      body.outcome === "noBinding" || body.outcome === "resolved"
        ? body.outcome
        : undefined;
    return {
      card: body.card ?? null,
      entries: body.entries,
      ...(outcome === undefined ? {} : { outcome }),
    };
  } catch {
    return { kind: "bad-request", status: 200, message: "resolve response was not valid JSON" };
  }
}
