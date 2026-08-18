/**
 * Restore helper (CONTRACT.md §8), host-agnostic.
 *
 * The core returns one messages array. All `role:"system"` entries form the
 * system section group; the host folds them back into its own system string
 * (DSH: `options.system`), and everything else goes back into the message
 * list. Non-system content meant for mid-conversation placement uses the
 * `user` role (worldbook entries are user-side context), so this split is a
 * general rule, not a DSH special case.
 */
import type { CanonicalMessage } from "./types.js";

export interface RestoredMessages {
  /** System section group joined with blank lines; "" when no system entries. */
  system: string;
  /** All non-system messages, in order. */
  messages: CanonicalMessage[];
}

function flattenText(blocks: CanonicalMessage["content"]): string {
  return blocks
    .filter((block): block is Extract<CanonicalMessage["content"][number], { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("");
}

/** Split a rewritten messages array into the system section group + the rest. */
export function splitSystemMessages(messages: CanonicalMessage[]): RestoredMessages {
  const systemSections: string[] = [];
  const rest: CanonicalMessage[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      const text = flattenText(message.content);
      if (text.length > 0) systemSections.push(text);
    } else {
      rest.push(message);
    }
  }
  return { system: systemSections.join("\n\n"), messages: rest };
}
