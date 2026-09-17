/**
 * @starry/client — host-agnostic Starry middleware protocol layer.
 *
 * Shared by every TypeScript host adapter (@starry/dsh-plugin today,
 * @starry/opencode-plugin next). Hosts implement only their own seam
 * (which extension point supplies the content) and the request-shape
 * conversion; everything else — endpoint discovery, the resolve call, fail-open
 * classification, budget math — lives here.
 */
export {
  DEFAULT_PORT,
  API_VERSION,
  RESOLVE_INJECTIONS_PATH,
  HEALTH_PATH,
  BINDINGS_PATH,
  defaultEndpointFilePaths,
  writePendingAuth,
  pluginFingerprint,
  EndpointDiscovery,
} from "./discovery.js";
export type { DiscoveredEndpoint, PendingAuth } from "./discovery.js";
export { resolveInjections, DEFAULT_TIMEOUT_MS } from "./resolve-injections.js";
export type { InjectionCallOptions } from "./resolve-injections.js";
export { checkHealth, DEFAULT_HEALTH_TIMEOUT_MS } from "./health.js";
export type { HealthCheckOptions } from "./health.js";
export {
  fetchBindings,
  isBindingsFailure,
  DEFAULT_BINDINGS_TIMEOUT_MS,
} from "./bindings.js";
export type {
  BindingsFetchOptions,
  BindingsFailure,
  BindingsFailureKind,
} from "./bindings.js";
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
export type {
  InjectionBudget,
  ResolveInjectionsRequest,
  ResolveInjectionsResult,
  ResolvedEntry,
  ResolvedCard,
  InjectionFailureKind,
  InjectionFailure,
  InjectionHealth,
  InjectionHealthState,
  InjectionHealthAccount,
  InjectionHealthAssets,
  ResolveOutcome,
  InjectionRecall,
  BindingsView,
  BindingProfile,
  BindingAsset,
  WorkspaceBinding,
} from "./types.js";
