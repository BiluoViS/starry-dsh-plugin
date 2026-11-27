import type { BindableSession } from "./inject.js";

type Message = { role: string; source?: { kind?: string }; content?: { type: string; text?: string }[] };
export type HostReplay = {
  Session: { create(id: string, seed: readonly unknown[]): {
    deriveMessages(): Message[];
    requestHeader(): { config: { model?: string }; tools?: unknown[] } | undefined;
  } };
};

/** Replay at the last settled attempt, before its response or later history edits. */
export function inspectLastRequest(session: BindableSession, id: string, host: HostReplay) {
  const events = session.snapshotEvents();
  let index = events.length - 1;
  while (index >= 0 && events[index]!.type !== "assistant/message" && events[index]!.type !== "assistant/attempt") index--;
  if (index < 0) return null;
  const replay = host.Session.create(id, events.slice(0, index));
  const header = replay.requestHeader();
  if (!header) return null;
  const messages = replay.deriveMessages();
  const text = (message: Message) => (message.content ?? []).filter(part => part.type === "text").map(part => part.text ?? "").join("\n");
  const stamp = events[index] as { time?: number; data?: { turn?: number; step?: number } };
  return { time: stamp.time, turn: stamp.data?.turn, step: stamp.data?.step, model: header.config.model,
    system: messages.filter(message => message.role === "system").map(text).join("\n\n"),
    runtime: messages.filter(message => message.source?.kind === "runtime-context").map(text),
    injections: messages.filter(message => ["starry", "skill-invocation"].includes(message.source?.kind ?? "")).map(text),
    tools: header.tools ?? [], messageCount: messages.length };
}
