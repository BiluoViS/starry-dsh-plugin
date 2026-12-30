import { setTimeout as delay } from "node:timers/promises";
import {
  BINDINGS_PATH,
  HEALTH_PATH,
  RESOLVE_INJECTIONS_PATH,
  isScopedGateway,
} from "./discovery.js";

interface GatewayOptions {
  baseUrl: string;
  apiKey: string;
  protocolVersion?: number;
  contractDigest?: string;
  fetchImpl?: typeof fetch;
}

// The V1 Host can publish its scoped ticket before its companion is listening.
// Retry only these three reads on explicit, safe-to-retry proxy failures.
// Resolve is a read with a JSON body. Never retry a transport exception.
export async function fetchGatewayRead(
  options: GatewayOptions,
  path: typeof HEALTH_PATH | typeof BINDINGS_PATH | typeof RESOLVE_INJECTIONS_PATH,
  init: RequestInit & { signal: AbortSignal },
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = options.baseUrl + path;
  const v1 =
    isScopedGateway(options) &&
    init.method === (path === RESOLVE_INJECTIONS_PATH ? "POST" : "GET");
  // The caller supplies the total deadline. Bound even a custom, very long timeout.
  const maxRetries = 15;
  for (let i = 0; ; i++) {
    init.signal.throwIfAborted();
    const response = await fetchImpl(url, init);
    if (!v1 || response.status !== 503 || i >= maxRetries) return response;
    // Callers classify non-2xx by status only. Keep error bodies out of logs.
    const error = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (
      error?.code !== "service_unavailable" ||
      error.retryable !== true ||
      error.side_effect_uncertain !== false
    ) return response;
    // Preserve the original timeout across backoff, requests and response reads.
    await delay(Math.min(50 * 2 ** i, 350), undefined, { signal: init.signal });
  }
}
