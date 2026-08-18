/**
 * The rewrite call itself (CONTRACT.md §1, §6-7).
 *
 * Host-agnostic: takes a base URL, key, and request; returns either a
 * rewritten result or a classified failure. Every failure is a *failure to
 * report*, not a throw — the host adapter decides fail-open behavior from the
 * kind. The default timeout is 300ms so the host's own latency budget is
 * never blown by the middleware (CONTRACT.md: fail-open principle).
 */
import { API_VERSION, REWRITE_PATH } from "./discovery.js";
import type { RewriteFailure, RewriteFailureKind, RewriteRequest, RewriteResult } from "./types.js";

export interface RewriteCallOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  /** Override fetch for tests. */
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 300;

function classify(status: number): RewriteFailureKind {
  if (status === 401) return "unauthorized";
  if (status === 404) return "not-found";
  if (status >= 400 && status < 500) return "bad-request";
  return "unavailable"; // 5xx and anything else
}

/**
 * POST the rewrite request to the local Starry service.
 *
 * Never throws for transport-level issues — those become
 * `{ kind: "unavailable" }`. Returns null only on programmer error
 * (missing baseUrl/key), which callers should treat as "not configured".
 */
export async function callRewrite(
  request: RewriteRequest,
  options: RewriteCallOptions,
): Promise<RewriteResult | RewriteFailure | null> {
  if (options.baseUrl.length === 0 || options.apiKey.length === 0) return null;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchImpl(`${options.baseUrl}${REWRITE_PATH}`, {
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
    const text = await response.text().catch(() => "");
    return {
      kind: classify(response.status),
      status: response.status,
      message: text.slice(0, 300) || response.statusText,
    };
  }

  try {
    const body = (await response.json()) as RewriteResult;
    if (!Array.isArray(body.messages)) {
      return { kind: "bad-request", status: 200, message: "rewrite response missing messages array" };
    }
    return body;
  } catch {
    return { kind: "bad-request", status: 200, message: "rewrite response was not valid JSON" };
  }
}
