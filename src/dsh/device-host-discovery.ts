import { realpath } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import { verifiedWorkspaceDiscoveryCli, runCli } from "./cli-runtime.js";
import { normalizeEditionHost, type EditionHostIdentity } from "./workspace-edition-reader.js";

export interface EditionHostBinding extends EditionHostIdentity {
  workspaceRoot: string;
}

export function normalizeEditionBinding(host: EditionHostBinding): Readonly<EditionHostBinding> {
  const identity = normalizeEditionHost(host);
  const root = host.workspaceRoot;
  if (typeof root !== "string" || !isAbsolute(root) || normalize(root) !== root || root.includes("\0")) {
    throw new Error("An explicit Workspace Host root is required");
  }
  return Object.freeze({ ...identity, workspaceRoot: root });
}

/** Only public discovery: never install, start a service, or read its admin connection file. */
export async function discoverEditionHost(host: EditionHostBinding, signal: AbortSignal): Promise<EditionHostIdentity> {
  signal.throwIfAborted();
  const root = await realpath(host.workspaceRoot).catch(() => "");
  if (root !== host.workspaceRoot) throw new Error("找不到配对时选择的资料库目录。请恢复原目录；如果已明确迁移，请重新配对。");
  const binary = await verifiedWorkspaceDiscoveryCli();
  if (!binary) throw new Error("请安装同批兼容的 Starry CLI，以定位原资料库。");
  const result = await runCli(binary, ["device", "host-discover", "--workspace", root], { signal, timeoutMs: 5000 });
  if (result.exitCode !== 0) {
    let code: unknown;
    try { code = JSON.parse(result.stderr)?.error?.code; }
    catch { code = undefined; }
    if (code === "host_incompatible") {
      throw new Error("CLI 无法验证本机 Host。请检查安装目录和权限，并使用同批 V1 工作区分发包内的 CLI。");
    }
    throw new Error("原 Workspace Host 未运行或未通过验证。请用 Starry CLI 检查并启动原资料库，再重试。");
  }
  let row: Record<string, unknown>;
  try { row = JSON.parse(result.stdout); }
  catch { throw new Error("Invalid Workspace Host discovery"); }
  if (row?.status !== "identity_verified" || typeof row.origin !== "string" ||
      row.workspace_id !== host.workspaceId || typeof row.instance_id !== "string" ||
      row.components_sha256 !== host.componentsDigest) {
    throw new Error("Discovered Workspace Host does not match pairing");
  }
  if (row.protocol_version !== undefined || row.contract_digest !== undefined) {
    if (row.protocol_version !== 1 || row.contract_digest !== host.componentsDigest ||
        (host.protocolVersion !== undefined && host.protocolVersion !== row.protocol_version) ||
        (host.contractDigest !== undefined && host.contractDigest !== row.contract_digest)) {
      throw new Error("Discovered Workspace Host has a different execution contract");
    }
    if ((host.nodeId !== undefined && row.node_id !== undefined && row.node_id !== host.nodeId) ||
        (host.authorityId !== undefined && row.authority_id !== undefined && row.authority_id !== host.authorityId) ||
        (host.streamId !== undefined && row.stream_id !== undefined && row.stream_id !== host.streamId)) {
      throw new Error("Discovered Workspace Host does not match pairing");
    }
    // V1 Rust Host generates a fresh per-process `instance_id` on every restart while keeping
    // `workspace_id`, execution contract, and stable `/identity` (`node_id`/`authority_id`/`stream_id`).
    return normalizeEditionHost({
      ...host,
      origin: row.origin,
      instanceId: row.instance_id,
      protocolVersion: row.protocol_version,
      contractDigest: row.contract_digest,
    });
  }
  if (row.instance_id !== host.instanceId) {
    throw new Error("Discovered Workspace Host does not match pairing");
  }
  if (host.protocolVersion !== undefined) throw new Error("Missing V1 execution contract in discovery");
  return normalizeEditionHost({ ...host, origin: row.origin });
}
