import { createHostReplay, type HostReplay } from "./prompt-inspection.js";
import type { BindableSession } from "./inject.js";

type Tree = { import(specifier: string, parent?: string, attributes?: object): Promise<unknown> };
type Entry = { options?: { name?: string }; parent?: { tree?: Tree }; fiber?: { state: number }; moduleNamespace?: unknown };
export type ReplayOwnerScope = {
  loader: { entries(): Iterable<Entry> };
      sessions: { get(id: string): BindableSession | undefined; messageProjections: readonly unknown[] };
      sessionData: object;
    };

export function createMountedReplayReader(scoped: ReplayOwnerScope, active: () => boolean) {
  const owner = (name: string) => {
    const rows = [...scoped.loader.entries()].filter(row => row.options?.name === name && row.fiber?.state === 2);
    return rows.length === 1 ? rows[0] : undefined;
  };
  const read = async (session: BindableSession, id: string): Promise<HostReplay> => {
    const unavailable = () => new Error("当前宿主未提供同一所有者的请求回放；没有发起模型调用。");
    if (!active() || scoped.sessions.get(id) !== session) throw unavailable();
    const store = owner("@deepseek-ai/dsh-session-store");
    const data = owner("@deepseek-ai/dsh-session-data-persisted");
    const tree = store?.parent?.tree;
    const storeModule = store?.moduleNamespace as { SessionStore?: Function; default?: unknown } | undefined;
    const dataOwner = data?.moduleNamespace as { PersistedSessionDataService?: Function } | undefined;
    if (!store || !data || !tree || tree !== data.parent?.tree || !storeModule ||
        typeof storeModule.SessionStore !== "function" || storeModule.default !== storeModule.SessionStore ||
        typeof dataOwner?.PersistedSessionDataService !== "function" ||
        !(scoped.sessions instanceof storeModule.SessionStore) ||
        !(scoped.sessionData instanceof dataOwner.PersistedSessionDataService)) throw unavailable();
    const selectedStore = store.fiber, selectedData = data.fiber;
    const [sessionModule, dataModule] = await Promise.all([
      tree.import("@deepseek-ai/dsh-session"), tree.import("@deepseek-ai/dsh-session-data"),
    ]);
    if (!active() || owner("@deepseek-ai/dsh-session-store") !== store ||
        owner("@deepseek-ai/dsh-session-data-persisted") !== data || selectedStore !== store.fiber ||
        selectedData !== data.fiber || scoped.sessions.get(id) !== session) throw unavailable();
    return createHostReplay({ sessionModule, dataModule, storeModule, sessions: scoped.sessions, sessionData: scoped.sessionData });
  };
  return read;
}
