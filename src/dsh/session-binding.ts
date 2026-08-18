/**
 * Per-session character/worldbook binding.
 *
 * Why the session event log and not a side file: the binding must travel with
 * the session. Forking a session has to carry its binding, deleting a session
 * must not leave an orphan row, and a binding written during a turn has to be
 * durable the moment the turn is. The event log already guarantees all three
 * (`dsh-session` persists it verbatim and `SessionEventMap` is documented as
 * "merge-extensible ... plugin-merged extensions included"), so a plugin-owned
 * sidecar store would only duplicate that bookkeeping and then drift from it.
 *
 * Append-only fold: a binding change appends `starry/binding`, and the current
 * binding is the LAST such event in the log. There is no in-place edit and no
 * delete, which is what makes the history auditable ("this turn ran under card
 * X") and keeps the writer free of read-modify-write races.
 */
import type { CanonicalMessage } from "../client/index.js";

/** Event type key this plugin appends to the session log. */
export const BINDING_EVENT = "starry/binding";

/**
 * The binding as stored in one `starry/binding` event.
 *
 * Both fields are always present (never partial): an event carries the FULL
 * desired state, so folding is "last one wins" and never has to merge two
 * events field by field. Clearing a binding is an event with empty values, not
 * an absent field.
 */
export interface StarryBinding {
  /** Character card for this session. Empty = no card. */
  characterCardId: string;
  /** Worldbooks for this session, in injection priority order (CONTRACT.md §2). */
  worldbookIds: string[];
}

/**
 * Why no `declare module` augmentation of the host's `SessionEventMap`:
 * `@deepseek-ai/dsh-session` is not a dependency of this package (the adapter
 * only ever sees a session through the `llm/stream` seam, and taking a hard
 * dependency on the host's session package just to borrow a type would couple
 * the plugin to its version). `BindableSession` below is the structural slice
 * this module actually needs, so the append typechecks against our own contract
 * while staying compatible with the host's documented plugin-merge extension
 * point for `starry/binding`.
 */

/** The slice of a host session this module needs. */
export interface BindableSession {
  events: readonly { type: string; data?: unknown }[];
  append(type: string, data: unknown): unknown;
}

/** Normalize an unknown stored payload into a well-formed binding. */
function coerce(data: unknown): StarryBinding | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const raw = data as { characterCardId?: unknown; worldbookIds?: unknown };
  const card = typeof raw.characterCardId === "string" ? raw.characterCardId : "";
  const books = Array.isArray(raw.worldbookIds)
    ? raw.worldbookIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  return { characterCardId: card, worldbookIds: books };
}

/**
 * The binding in force for this session, or undefined when never bound.
 *
 * Scans from the tail: the newest binding event wins and older ones are history,
 * so the common case (a session with one binding) stops at the first hit instead
 * of walking a long log.
 */
export function readBinding(session: BindableSession): StarryBinding | undefined {
  const events = session.events;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type !== BINDING_EVENT) continue;
    return coerce(event.data);
  }
  return undefined;
}

/**
 * Append a new binding for this session.
 *
 * Values are normalized before the append (empty worldbook ids dropped, order
 * preserved) so the log never accumulates entries that the injection path would
 * have to filter again on every request.
 */
export function writeBinding(session: BindableSession, binding: StarryBinding): void {
  session.append(BINDING_EVENT, {
    characterCardId: binding.characterCardId,
    worldbookIds: binding.worldbookIds.filter((id) => id.length > 0),
  });
}

/** True when a binding would inject nothing (both dimensions empty). */
export function isEmptyBinding(binding: StarryBinding): boolean {
  return binding.characterCardId.length === 0 && binding.worldbookIds.length === 0;
}

/**
 * The binding to use for a request: the session's own, else the configured
 * defaults for a session that has never been bound.
 *
 * The fallback is deliberately "never bound" rather than "bound to nothing": a
 * user who explicitly clears a session's binding gets no injection, and editing
 * the defaults later must not silently re-arm that session. Only a session with
 * no binding event at all inherits the defaults.
 */
export function resolveBinding(
  session: BindableSession | undefined,
  defaults: StarryBinding,
): StarryBinding {
  if (session === undefined) return defaults;
  return readBinding(session) ?? defaults;
}

/** Re-exported for callers that build canonical messages alongside a binding. */
export type { CanonicalMessage };
