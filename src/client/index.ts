/**
 * @starry/client — host-agnostic Starry middleware protocol layer.
 *
 * Shared by every TypeScript host adapter (@starry/dsh-plugin today,
 * @starry/opencode-plugin next). Hosts implement only their own seam
 * (which hook intercepts the request) and the request-shape conversion;
 * everything else — endpoint discovery, the rewrite call, fail-open
 * classification, budget math, system-section restore — lives here.
 */
export {
  DEFAULT_PORT,
  API_VERSION,
  REWRITE_PATH,
  defaultEndpointFilePaths,
  writePendingAuth,
  pluginFingerprint,
  EndpointDiscovery,
} from "./discovery.js";
export type { DiscoveredEndpoint, PendingAuth } from "./discovery.js";
export { callRewrite } from "./rewrite.js";
export type { RewriteCallOptions } from "./rewrite.js";
export {
  CHARS_PER_TOKEN,
  BLOCK_OVERHEAD,
  MESSAGE_OVERHEAD,
  SAFETY_MARGIN_RATIO,
  HOST_THRESHOLD_RATIO,
  DEFAULT_INJECT_RATIO,
  estimateTextTokens,
  availableInjectionTokens,
} from "./budget.js";
export { splitSystemMessages } from "./restore.js";
export type { RestoredMessages } from "./restore.js";
export type {
  CanonicalBlock,
  CanonicalRole,
  CanonicalMessage,
  RewriteBudget,
  RewriteRequest,
  RewriteResult,
  RewriteFailureKind,
  RewriteFailure,
} from "./types.js";
