import type { BindableSession } from "./inject.js";

type Message = { role: string; source?: { kind?: string }; content?: { type: string; text?: string }[] };
type Header = Readonly<{ id: string }> & Readonly<Record<string, unknown>>;
type SourceView = { readonly header: Header; readonly inheritedEventCount: number };
type NativeLog = {
  readonly header: Header;
  readonly inheritedEventCount: number;
  readonly events: readonly unknown[];
};
type DetachedSession = {
  deriveMessages(): Message[];
  requestHeader(): { config: { model?: string }; tools?: unknown[] } | undefined;
};
type NativeFromData = (
  data: object,
  options: { mode: "restore"; projections: readonly unknown[] },
) => DetachedSession;

export type HostReplay = {
  replayPrefix(session: BindableSession, id: string, prefix: readonly unknown[]): DetachedSession;
};

function capability(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object") {
    throw new Error("当前宿主原生回放服务不可用");
  }
  return value as Record<string, unknown>;
}

/** Bind rc.3's public modules plus the same mounted state/projection services.
 * No writable store log, registration or lifecycle announcement is involved.
 */
export function createHostReplay(input: {
  sessionModule: unknown;
  dataModule: unknown;
  storeModule: unknown;
  sessions: unknown;
  sessionData: unknown;
}): HostReplay {
  const definitions = capability(input.sessionModule);
  const data = capability(input.dataModule);
  const nativeStore = capability(input.storeModule);
  const sessions = capability(input.sessions);
  const sessionData = capability(input.sessionData);
  const checkSessionLog = definitions.checkSessionLog;
  const SessionId = definitions.SessionId;
  const ArraySessionData = data.ArraySessionData;
  const NativeSession = nativeStore.Session;
  const fromData = (NativeSession as { fromData?: unknown } | undefined)?.fromData;
  if (typeof checkSessionLog !== "function" || typeof SessionId !== "function"
      || typeof ArraySessionData !== "function" || typeof fromData !== "function"
      || !Array.isArray(sessions.messageProjections)
      || typeof sessionData.getState !== "function") {
    throw new Error("当前宿主原生回放服务不可用");
  }

  return {
    replayPrefix(session, id, prefix) {
      const viewSource = session as BindableSession & { readonlyView?: () => SourceView };
      const view = viewSource.readonlyView?.();
      if (!view || view.header.id !== id || !Number.isSafeInteger(view.inheritedEventCount)
          || view.inheritedEventCount < 0) {
        throw new Error("无法定位当前会话的原生只读历史");
      }
      // Event seqs, headers, media and custom projections belong to the logged
      // prefix. An inherited cut beyond this prefix is bounded by that prefix,
      // not by the unrelated suffix.
      const checked = checkSessionLog(
        SessionId(id),
        view.header,
        prefix,
        Math.min(view.inheritedEventCount, prefix.length),
        "snapshot",
      ) as NativeLog;
      // The official Store exposes its currently mounted interpreters. A
      // detached Session.fromData uses those interpreters without entering
      // the Store, so even the original identity need not be substituted.
      const projections = sessions.messageProjections;
      if (!Array.isArray(projections)) throw new Error("当前宿主投影服务不可用");
      // Restoring can append a lifecycle marker only to this in-memory array;
      // no store enter/announce/open/write/fork or model path is called.
      const detached = new (ArraySessionData as new (log: NativeLog, service: object) => object)(
        checked, sessionData,
      );
      return (fromData as NativeFromData).call(NativeSession, detached, {
        mode: "restore",
        projections,
      });
    },
  };
}

/** Replay at the last settled attempt, before its response or later history edits. */
export function inspectLastRequest(session: BindableSession, id: string, host: HostReplay) {
  const events = session.snapshotEvents();
  let index = events.length - 1;
  while (index >= 0 && events[index]!.type !== "assistant/message" && events[index]!.type !== "assistant/attempt") index--;
  if (index < 0) return null;
  const replay = host.replayPrefix(session, id, events.slice(0, index));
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
