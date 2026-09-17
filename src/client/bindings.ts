/**
 * The read-only bindings view (CONTRACT.md §7).
 *
 * Exists for the same reason as `checkHealth`: resolve fails open, so when a
 * turn arrives uninjected the user is left guessing. Health answers "can I reach
 * Starry at all"; this answers the next question — "is anything actually bound
 * to this workspace, and can it be served right now". Without it the settings
 * card can report a healthy service that nonetheless injects nothing, which
 * looks like a bug in Starry rather than an unconfigured binding.
 *
 * This is a read face only. There is exactly one writer of bindings — the
 * Flutter control plane, which owns the installation-global database — and
 * adding a second one here would recreate the failure the plugin's own
 * `settings.bindings` side file documents: a fork does not follow, deleting
 * leaves an orphan, and two writers disagree about which is current. One layer
 * down, that disagreement surfaces as the wrong character card rather than as an
 * error, so the absence of save/upsert/delete below is structural, not an
 * oversight.
 */
import { API_VERSION, BINDINGS_PATH } from "./discovery.js";
import type {
  BindingAsset,
  BindingProfile,
  BindingsView,
  WorkspaceBinding,
} from "./types.js";

/**
 * Probe budget.
 *
 * Matches the health timeout rather than the resolve timeout: like health this
 * runs to populate a diagnostics view, and a stale panel for one interval is
 * invisible, whereas a slow probe holding a socket is not. Resolve must clear a
 * cold start because failing there costs the user an uninjected turn; this only
 * costs a row that says "unknown".
 */
const DEFAULT_BINDINGS_TIMEOUT_MS = 1500;

export { DEFAULT_BINDINGS_TIMEOUT_MS };

export interface BindingsFetchOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Why a bindings read produced no view.
 *
 * Kept distinct from an empty view on purpose. "Nothing is bound" and "we could
 * not ask" lead to opposite advice, and collapsing them would reproduce exactly
 * the ambiguity `outcome` was added to resolve on the resolve path.
 */
export type BindingsFailureKind = "unavailable" | "unauthorized" | "bad-response";

export interface BindingsFailure {
  kind: BindingsFailureKind;
  message?: string;
}

function isAssetShaped(value: unknown): value is BindingAsset {
  if (typeof value !== "object" || value === null) return false;
  const asset = value as Record<string, unknown>;
  if (typeof asset.locator !== "string" || asset.locator.length === 0) return false;
  if (typeof asset.role !== "string") return false;
  // Both decoded fields are optional: the service omits them when the locator
  // could not be parsed, and a binding into an unparseable locator is precisely
  // the case worth *displaying*, so rejecting it here would hide it.
  if (asset.resourceType !== undefined && typeof asset.resourceType !== "string") return false;
  if (asset.resourceId !== undefined && typeof asset.resourceId !== "string") return false;
  return true;
}

function isProfileShaped(value: unknown): value is BindingProfile {
  if (typeof value !== "object" || value === null) return false;
  const profile = value as Record<string, unknown>;
  return (
    typeof profile.id === "string" &&
    typeof profile.name === "string" &&
    typeof profile.isDefault === "boolean" &&
    Array.isArray(profile.assets) &&
    profile.assets.every(isAssetShaped)
  );
}

function isWorkspaceShaped(value: unknown): value is WorkspaceBinding {
  if (typeof value !== "object" || value === null) return false;
  const workspace = value as Record<string, unknown>;
  if (typeof workspace.normalizedPath !== "string") return false;
  if (typeof workspace.profileId !== "string") return false;
  if (workspace.displayPath !== undefined && typeof workspace.displayPath !== "string") return false;
  if (workspace.workspaceId !== undefined && typeof workspace.workspaceId !== "string") return false;
  return true;
}

function isViewShaped(body: unknown): body is BindingsView {
  if (typeof body !== "object" || body === null) return false;
  const view = body as Record<string, unknown>;
  return (
    Array.isArray(view.profiles) &&
    view.profiles.every(isProfileShaped) &&
    Array.isArray(view.workspaces) &&
    view.workspaces.every(isWorkspaceShaped) &&
    Array.isArray(view.openLibraries) &&
    view.openLibraries.every((library) => typeof library === "string")
  );
}

/** Whether a result is a failure rather than a usable view. */
export function isBindingsFailure(
  result: BindingsView | BindingsFailure,
): result is BindingsFailure {
  return (result as BindingsFailure).kind !== undefined;
}

/**
 * Read the bindings view from the local Starry service.
 *
 * Never throws. A 200 whose body is not view-shaped is reported as
 * `bad-response` rather than returned: a caller reading `profiles` off an
 * arbitrary object would render "nothing is bound" while the call had in fact
 * succeeded — the worst of the three outcomes, because it looks authoritative.
 */
export async function fetchBindings(
  options: BindingsFetchOptions,
): Promise<BindingsView | BindingsFailure> {
  if (options.baseUrl.length === 0 || options.apiKey.length === 0) {
    return { kind: "unavailable", message: "no endpoint configured" };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_BINDINGS_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchImpl(`${options.baseUrl}${BINDINGS_PATH}`, {
      method: "GET",
      headers: {
        "Host": "127.0.0.1",
        "Authorization": `Bearer ${options.apiKey}`,
        "X-Starry-Api-Version": API_VERSION,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      kind: "unavailable",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (response.status === 401) {
    return { kind: "unauthorized", message: "api key rejected" };
  }
  if (!response.ok) {
    return { kind: "bad-response", message: `unexpected status ${response.status}` };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: "bad-response", message: "bindings body was not valid JSON" };
  }

  if (!isViewShaped(body)) {
    return { kind: "bad-response", message: "bindings body was not view-shaped" };
  }

  // Rebuilt field by field rather than returned as-is, so an unexpected extra
  // key on the wire cannot reach a caller that would render it verbatim.
  return {
    profiles: body.profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      isDefault: profile.isDefault,
      assets: profile.assets.map((asset) => ({
        locator: asset.locator,
        role: asset.role,
        ...(asset.resourceType === undefined ? {} : { resourceType: asset.resourceType }),
        ...(asset.resourceId === undefined ? {} : { resourceId: asset.resourceId }),
      })),
    })),
    workspaces: body.workspaces.map((workspace) => ({
      normalizedPath: workspace.normalizedPath,
      profileId: workspace.profileId,
      ...(workspace.displayPath === undefined ? {} : { displayPath: workspace.displayPath }),
      ...(workspace.workspaceId === undefined ? {} : { workspaceId: workspace.workspaceId }),
    })),
    openLibraries: [...body.openLibraries],
  };
}
