/**
 * Injection helpers: the pure part of the session-native injection path.
 *
 * Everything here is a pure function over plain data so the rules that are
 * easy to get subtly wrong — placeholder sanitising, dedupe tokens, insertion
 * position — can be pinned by unit tests without a live agent, a session store
 * or an HTTP round trip. The two waterfall listeners in `index.ts` do only
 * plumbing on top of these.
 *
 * Worldbook entries enter the model as `user/message` SESSION EVENTS and the
 * character card enters as a system-prompt SECTION. Both are durable, which is what
 * satisfies DSH's model-visible ⟺ logged invariant — and also why dedupe
 * matters: content that is already in the log must never be injected twice.
 */
import type { ResolvedEntry } from "../client/index.js";
import type { SnapshotResolveResult, UnplacedEntry } from "./core-worker.js";

/**
 * The slice of a host session the dedupe scan needs.
 *
 * Read-only for scans. The role command writes its own ignorable record through
 * the public host API; dedupe and role replay only borrow this read face.
 *
 * Declared structurally rather than imported: `@deepseek-ai/dsh-session` is not
 * a dependency of this package (the adapter only ever sees a session as a
 * waterfall payload), and taking a hard dependency on the host's session
 * package just to borrow a type would couple the plugin to its version.
 */
export interface BindableSession {
  snapshotEvents(): readonly { type: string; data?: unknown; time?: number }[];
  deriveMessages?(): readonly unknown[];
  readonly surface?: { readonly nodes: readonly number[] };
}

/**
 * `source.kind` carried by every message this plugin injects.
 *
 * The host's `MessageSourceMap` is documented as merge-extensible and consumers
 * are told to fall through unknown kinds, so the plugin does not need to
 * augment the host's types (it does not depend on `@deepseek-ai/dsh-llm`); a
 * plain literal is enough, and `Session.append` only checks JSON-serialisability.
 * This tag is also the ONLY way to recognise our own entries when scanning a
 * session log back — hence a shared constant rather than a repeated string.
 */
export const STARRY_SOURCE_KIND = "starry";

/** Marker prefix on injected entry text; makes injection visible to the naked eye in a transcript. */
const ENTRY_MARK_OPEN = "【世界书:";

/**
 * Shown in place of the keyword for an entry that carries none.
 *
 * A constant entry is always on, so no keyword matched it. Rendering an empty
 * segment would produce `【世界书:book:】`, which reads like a bug in the
 * transcript; naming the activation reason keeps the marker self-explanatory.
 */
const CONSTANT_ENTRY_MARK = "常驻";

/** The name the card's `{{user}}` placeholder resolves to. */
export const USER_PLACEHOLDER_VALUE = "引航者";

/** A complete `{{...}}` group; matches the host's own scanner shape. */
const GROUP = /\{\{([^{}]*)\}\}/;

/** The structural slice of an injected message this module produces. */
export interface UserMessageLike {
  id: string;
  role: "user";
  content: { type: "text"; text: string }[];
  source: {
    kind: typeof STARRY_SOURCE_KIND;
    book: string;
    entryKey: string;
    uid: number | string;
    contentDigest?: string;
    snapshotId?: string;
  };
}

/**
 * Wrap one entry's content with its provenance marker.
 *
 * The marker shape is stable across the endpoint change, so a transcript read by
 * a human looks the same as before and existing acceptance habits still apply.
 */
export function wrapEntryText(entry: ResolvedEntry): string {
  const key = entry.key === undefined || entry.key.length === 0 ? CONSTANT_ENTRY_MARK : entry.key;
  return `${ENTRY_MARK_OPEN}${entry.book}:${key}】\n${entry.content}`;
}

/**
 * Make card text safe to hand to the system-prompt registry.
 *
 * WHY THIS EXISTS: `renderPrompt` interpolates `{{variable}}` references in
 * every section STRICTLY — an unknown name throws, and a malformed group throws
 * too (`packages/core/system-prompt/src/index.ts`, `interpolate`). Character
 * cards are written for SillyTavern and are full of `{{char}}` / `{{user}}`, so
 * pushing one in raw does not merely look wrong: it makes assembly reject and
 * takes the WHOLE agent's prompt down with it, for every later step.
 *
 * So: substitute the two conventional placeholders, then neutralise anything
 * else that still looks like a reference. An unknown placeholder becomes its
 * own inner text (the most faithful reading of an unresolvable variable) and is
 * reported, so a card carrying a placeholder we do not know about degrades to
 * slightly odd prose instead of breaking the session.
 * @param text - the card's rendered system text, as the service returned it.
 * @param cardName - value for `{{char}}`.
 * @returns the sanitised text plus one warning per neutralised placeholder.
 */
export function sanitizeCardText(text: string, cardName: string, userName = USER_PLACEHOLDER_VALUE): { text: string; warnings: string[] } {
  const warnings: string[] = [];
  // Case-insensitive: cards in the wild write {{Char}} / {{USER}} too, and the
  // host's variable grammar is lowercase-only, so those would throw as well.
  let result = text
    .replace(/\{\{\s*(char|user)\s*\}\}/gi, (_, name: string) => name.toLowerCase() === "char" ? cardName : userName);

  // Collapse remaining groups innermost-first: a nested `{{a{{b}}}}` would
  // otherwise leave a stray pair behind and still throw at render time.
  for (let match = GROUP.exec(result); match !== null; match = GROUP.exec(result)) {
    const inner = match[1] ?? "";
    warnings.push(`unknown placeholder "{{${inner}}}" replaced with its own text`);
    result = result.replace(match[0], inner);
  }

  // Leftover unbalanced braces: a lone `{{` is literal prose to the host ONLY
  // when no `}}` follows it anywhere; otherwise it is a malformed reference and
  // throws. Single braces are never special, so degrade to those.
  if (result.includes("{{") && result.indexOf("}}", result.indexOf("{{") + 2) >= 0) {
    warnings.push("unbalanced braces neutralised to single braces");
    result = result.replaceAll("{{", "{").replaceAll("}}", "}");
  }

  return { text: result, warnings };
}

/**
 * Dedupe tokens for every entry this plugin already put in the session log.
 *
 * `uid` and NOT `key`: `uid` is the entry's identity, while `key` is whichever
 * keyword matched that time — keying on `key` would let the same entry return
 * through a different keyword and be injected again.
 *
 * Reads `session.snapshotEvents()` rather than the surface: an entry that was compacted
 * away was still shown to the model once, and re-injecting it on the next step
 * would undo the compaction the host just performed.
 * @param session - the agent's session.
 * @returns gateway `book:uid` tokens or the fixed role's body-aware exclusions.
 */
export function scanInjectedKeys(session: BindableSession, exactContent = false): Set<string> {
  const seen = new Set<string>();
  for (const event of session.snapshotEvents()) {
    if (event?.type !== "user/message") continue;
    const data = event.data as { source?: { kind?: unknown; book?: unknown; uid?: unknown; entryKey?: unknown;
      contentDigest?: unknown }; content?: unknown } | undefined;
    const source = data?.source;
    if (source === undefined || source === null || source.kind !== STARRY_SOURCE_KIND) continue;
    if (typeof source.book !== "string") continue;
    if (typeof source.uid !== "string" && typeof source.uid !== "number") continue;
    if (!exactContent) {
      seen.add(`${source.book}:${source.uid}`);
      continue;
    }
    let digest = source.contentDigest;
    if (typeof digest !== "string" || !/^[a-f0-9]{16}$/.test(digest)) {
      // Old records do not carry a digest. Recover it only from a complete
      // previously emitted body, not from its current worldbook definition.
      const block = Array.isArray(data?.content) && data.content.length === 1 ? data.content[0] : undefined;
      const text = block?.type === "text" && typeof block.text === "string" ? block.text as string : "";
      const prefix = `${ENTRY_MARK_OPEN}${source.book}:`;
      const marker = typeof source.entryKey === "string"
        ? `${prefix}${source.entryKey || CONSTANT_ENTRY_MARK}】\n`
        : undefined;
      const end = text.indexOf("】\n", prefix.length);
      const bodyOffset = marker ? (text.startsWith(marker) ? marker.length : -1)
        : (text.startsWith(prefix) && end !== -1 && end === text.lastIndexOf("】\n") ? end + 2 : -1);
      digest = bodyOffset === -1 ? null : entryContentDigest(text.slice(bodyOffset));
    }
    seen.add(JSON.stringify([source.book, String(source.uid), digest]));
  }
  return seen;
}

/** Same canonical UTF-8 JSON/FNV-1a digest as the Dart prompt compiler. */
function entryContentDigest(content: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(JSON.stringify(content))) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Build one injected user message.
 *
 * The id is a real UUID, matching what the host's own `createUserMessage` does:
 * these messages become durable log entries, so they need genuine identities
 * (never a positional placeholder).
 * @param entry - the resolved entry.
 * @returns the message to hand to the pre-step decision.
 */
export function entryToUserMessage(entry: ResolvedEntry, snapshotId?: string): UserMessageLike {
  if (snapshotId !== undefined && entry.contentDigest !== entryContentDigest(entry.content)) {
    throw new Error("角色世界书正文摘要不一致");
  }
  return {
    id: crypto.randomUUID(),
    role: "user",
    content: [{ type: "text", text: wrapEntryText(entry) }],
    source: {
      kind: STARRY_SOURCE_KIND,
      book: entry.book,
      // Recorded for human inspection only; dedupe reads `uid`. Constant entries
      // have no keyword, so the marker text is stored instead of an empty string.
      entryKey: entry.key ?? CONSTANT_ENTRY_MARK,
      uid: entry.uid,
      ...(snapshotId === undefined ? {} : { contentDigest: entry.contentDigest!, snapshotId }),
    },
  };
}

/**
 * Where to splice injected entries into a pre-step decision.
 *
 * Returns the index of the LAST message belonging to the claimed batch, so
 * entries land immediately BEFORE the user's current prompt: worldbook content
 * is user-side context that should read as preceding the question, which is
 * also what the old path did, so acceptance habits carry over.
 *
 * Falls back to the tail when no claimed message is present in the decision —
 * another listener may have replaced the batch, and appending is the safe
 * reading of "still this step's context".
 * @param decisionMessages - the messages the step would enter with.
 * @param claimed - the batch this step claimed from the inbox.
 * @returns the splice index.
 */
export function insertionIndex(decisionMessages: unknown[], claimed: unknown[]): number {
  const claimedSet = new Set(claimed);
  for (let i = decisionMessages.length - 1; i >= 0; i -= 1) {
    if (claimedSet.has(decisionMessages[i])) return i;
  }
  return decisionMessages.length;
}

/**
 * The plain text of one host message, for keyword probing.
 *
 * Only `text` blocks contribute: a tool result or reasoning block is not
 * something the user "said", so matching worldbook keywords against it would
 * fire entries on the model's own output.
 * @param message - a host message, shape unverified.
 * @returns its concatenated text, or `""` when it carries none.
 */
export function flattenText(message: unknown): string {
  if (typeof message !== "object" || message === null) return "";
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } =>
      typeof block === "object" && block !== null
      && (block as { type?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string")
    .map(block => block.text)
    .join("\n");
}

type HostMessage = { id: string; role: string; source?: { kind?: string } };

function hostMessage(value: unknown): HostMessage | undefined {
  if (value === null || typeof value !== "object") return;
  const message = value as HostMessage;
  if (typeof message.id === "string" && message.id && typeof message.role === "string") return message;
}

export function realUserMessage(value: unknown): value is HostMessage & { role: "user" } {
  const message = hostMessage(value);
  return message?.role === "user" && message.source?.kind === "user";
}

/** Read only the host's current replay surface. Injected context and tools
 * neither trigger lore nor consume a slot in the configured scan window. */
export function worldInfoHistory(messages: readonly unknown[], claimed: readonly HostMessage[]): string[] {
  const pending = new Set(claimed.map(message => message.id));
  return [...messages.filter(value => {
    const message = hostMessage(value);
    return message && !pending.has(message.id) &&
      (realUserMessage(message) || (message.role === "assistant" && message.source?.kind === "model" &&
        !!flattenText(value).trim()));
  }), ...claimed].map(flattenText);
}

/** At-depth user lore can only be appended within the incoming real-user batch. */
export function appendRoleLore(
  decision: unknown[],
  claimed: readonly HostMessage[],
  entries: SnapshotResolveResult["entries"],
  snapshotId: string,
): { messages: unknown[]; unplaced: UnplacedEntry[] } {
  const anchors = decision.flatMap((value, index) => realUserMessage(value) ? [{ id: value.id, index }] : []);
  const exact = anchors.length === claimed.length && anchors.every((entry, index) => entry.id === claimed[index]!.id);
  const unplaced: UnplacedEntry[] = [];
  const insertions = new Map<number, UserMessageLike[]>();
  for (const entry of entries) {
    const placement = entry.placement;
    if (placement?.role !== "user" || placement.position !== "atDepth") continue;
    const depth = placement.depth!;
    if (!exact || anchors.length === 0 || depth < 0 || depth > anchors.length) {
      unplaced.push({ book: entry.book, uid: entry.uid, placement });
      continue;
    }
    const index = depth === 0 ? anchors.at(-1)!.index + 1 : anchors[anchors.length - depth]!.index;
    const slot = insertions.get(index) ?? [];
    slot.push(entryToUserMessage(entry, snapshotId));
    insertions.set(index, slot);
  }
  return { unplaced, messages: insertions.size === 0 ? decision :
    [...decision.flatMap((message, index) => [...(insertions.get(index) ?? []), message]),
      ...(insertions.get(decision.length) ?? [])] };
}
