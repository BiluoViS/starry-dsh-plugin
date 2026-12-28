import { DeviceRoleRuntime, type DevicePairingGrant } from "./device-role-runtime.js";
import { normalizeEditionBinding } from "./device-host-discovery.js";

type Prompt = { kind: "text" | "secret"; message: string; placeholder?: string };
export interface WorkspaceAuthorizationHost {
  registerFlow(flow: {
    key: string;
    label: string;
    methods: readonly { id: string; label: string }[];
    run(session: { signal: AbortSignal; prompt(prompt: Prompt): Promise<string>; commit(record: DevicePairingGrant): Promise<void> }): Promise<void>;
  }): () => void;
}

/** Use the host's user-driven credential flow; the plugin exposes no ticket API or tool. */
export function registerWorkspacePairingAuthorization(host: WorkspaceAuthorizationHost, runtime: DeviceRoleRuntime): () => void {
  return host.registerFlow({
    key: runtime.credentialKey,
    label: "Starry 本机角色库",
    methods: [{ id: "workspace-read", label: "配对本机 Workspace（只读）" }],
    async run(session) {
      if (typeof session.commit !== "function") throw new Error("This Harness host does not support safe Workspace pairing commits");
      const raw = await session.prompt({ kind: "text", message: "粘贴 Workspace Host 的连接信息（不含配对票据）",
        placeholder: '{"origin":"http://127.0.0.1:12345","workspaceId":"…","instanceId":"…","componentsDigest":"…","workspaceRoot":"…"}' });
      if (typeof raw !== "string" || raw.length > 4096) throw new Error("Workspace Host 连接信息无效");
      let value: unknown;
      try { value = JSON.parse(raw); }
      catch { throw new Error("Workspace Host 连接信息不是 JSON"); }
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Workspace Host 连接信息无效");
      const fields = value as Record<string, unknown>;
      const { origin, workspaceId, instanceId, componentsDigest, workspaceRoot } = fields;
      if (Object.keys(fields).length !== 5 || typeof origin !== "string" || typeof workspaceId !== "string" ||
          typeof instanceId !== "string" || typeof componentsDigest !== "string" || typeof workspaceRoot !== "string") {
        throw new Error("Workspace Host 连接信息无效");
      }
      const identity = normalizeEditionBinding({ origin, workspaceId, instanceId, componentsDigest, workspaceRoot });
      const current = await runtime.preflightPairing(identity, session.signal);
      current.throwIfAborted();
      const ticket = await session.prompt({ kind: "secret", message: "粘贴本机 Workspace 的一次性配对票据；只申请设备库读取权限" });
      await runtime.pairViaAuthorization(identity, ticket.trim(), current, record => session.commit(record));
    },
  });
}
