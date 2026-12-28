import type { BindableSession } from "./inject.js";
import { isInstalledRoleRecord, readInstalledRole, type InstalledRoleReference } from "./device-role-runtime.js";
import { lastRoleRecord, parseConversationRole, type ConversationRole } from "./role.js";
import type { ConfiguredSkill } from "./native-skills.js";
import { FIXED_ROLE_UNAVAILABLE } from "./native-fixed-role-store.js";

export const SKILL_CATALOG_ROUTE = "/api/starry.skills";
export interface HostSkillSummary {
  name: string;
  description: string;
  source: string;
  provider: string;
  path?: string;
  invocation: { modelInvocable: boolean; userInvocable: boolean };
}
interface HostSkillRegistry {
  list(options: { scope?: object; signal: AbortSignal; cwd?: string }): Promise<HostSkillSummary[]>;
}
export interface HostSkillServices {
  skills: HostSkillRegistry;
  agents: { get(id: string): object | undefined };
  sessionQuery: { observeSession(id: string): Promise<{
    projections?: { values: { workingDirectory?: string; agentPreset?: string } };
    header: { cwd?: string };
    [Symbol.dispose](): void;
  }> };
  workingDirectory: { defaultDirectory?: string };
}
export interface HostSkillPresets {
  acquireScope(id?: string): Promise<{ key: object; [Symbol.asyncDispose](): Promise<void> }>;
  serviceFor(agent: object, name: "skills"): HostSkillRegistry | undefined;
}

/** Use the host's readonly Session composition, including a standing preset for cold sessions. */
export async function listHostSessionSkills(
  services: HostSkillServices, presets: HostSkillPresets | undefined, id: string, signal: AbortSignal,
): Promise<HostSkillSummary[]> {
  const observation = await services.sessionQuery.observeSession(id);
  let lease: Awaited<ReturnType<HostSkillPresets["acquireScope"]>> | undefined;
  try {
    const projections = observation.projections?.values;
    if (!projections) throw new Error("宿主未提供会话投影");
    const agent = services.agents.get(id);
    if (!agent && presets) lease = await presets.acquireScope(projections.agentPreset);
    const registry = (agent && presets?.serviceFor(agent, "skills")) || services.skills;
    return await registry.list({ scope: agent ?? lease?.key, signal,
      cwd: projections.workingDirectory ?? observation.header.cwd ?? services.workingDirectory.defaultDirectory });
  } finally {
    try { observation[Symbol.dispose](); }
    finally { if (lease) await lease[Symbol.asyncDispose](); }
  }
}
export interface SkillCatalogServices {
  findSession(id: string): BindableSession | undefined;
  readSelected?(session:BindableSession,id:string):unknown;
  configured?(role: ConversationRole, id: string): Promise<ConfiguredSkill[]>;
  configuredDevice?(role: InstalledRoleReference, id: string, signal: AbortSignal): Promise<ConfiguredSkill[]>;
  cli(id: string): Promise<ConfiguredSkill[]>;
  host(id: string, signal: AbortSignal): Promise<HostSkillSummary[]>;
}
interface CatalogRow extends Omit<ConfiguredSkill, "source"> {
  source: "role" | "cli" | "workspace" | "general";
  effective: boolean;
  invocation?: HostSkillSummary["invocation"];
  provider?: string;
  shadowedBy?: { source: string; provider: string; path?: string };
}

/** Metadata-only view. It neither activates an Agent nor publishes a role or a Skill. */
export async function serveSkillCatalog(request: Request, services: SkillCatalogServices): Promise<Response> {
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  const reply = (body: object, status = 200) => Response.json(body, { status, headers });
  if (request.method !== "GET") return reply({ message: "Skill 读取只接受 GET 请求" }, 405);
  const id = new URL(request.url).searchParams.get("session");
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return reply({ message: "会话标识无效" }, 400);
  const session = services.findSession(id);
  if (!session) return reply({ message: "会话不存在" }, 404);
  const warnings: string[] = [];
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  const readSelected=services.readSelected??lastRoleRecord;
  const record = readSelected(session,id);
  if(record===FIXED_ROLE_UNAVAILABLE) return reply({message:"会话固定版本不可用，请重新核对"},409);
  const selection = JSON.stringify(record);
  let role: ConversationRole | null = null, edition: InstalledRoleReference | null = null;
  try {
    if (isInstalledRoleRecord(record)) edition = readInstalledRole(record);
    else if (record !== undefined && services.configured) role = parseConversationRole(record);
  } catch (error) { return reply({ message: message(error) }, 409); }
  let configured: ConfiguredSkill[] = [], cli: ConfiguredSkill[] = [], host: HostSkillSummary[] = [];
  let roleReadable = false;
  try {
    if (edition) {
      if (!services.configuredDevice) warnings.push("本机角色 Skill 目录不可用");
      else { configured = await services.configuredDevice(edition, id, request.signal); roleReadable = true; }
    } else if (role && services.configured) { configured = await services.configured(role, id); roleReadable = true; }
  } catch (error) { warnings.push(edition ? "无法读取已安装角色的 Skill 目录" : `角色 Skill：${message(error)}`); }
  try { cli = await services.cli(id); }
  catch (error) { warnings.push(`CLI Skill：${message(error)}`); }
  try { host = await services.host(id, request.signal); }
  catch (error) { warnings.push(`宿主 Skill：${message(error)}`); }
  request.signal.throwIfAborted();
  try {
    const current=readSelected(session,id);
    if (services.findSession(id) !== session || current===FIXED_ROLE_UNAVAILABLE || selection !== JSON.stringify(current)) {
      return reply({ message: "会话角色已变化，请刷新 Skill 列表" }, 409);
    }
  } catch (error) { return reply({ message: message(error) }, 409); }
  // A stale native mount cannot disclose the role on a retired or unreadable selection.
  if (!roleReadable) host = host.filter(item => item.source !== "starry");
  const rows: CatalogRow[] = [...configured, ...cli].map(row => {
    const winner = host.find(item => item.name === row.name);
    const effective = row.enabled && row.mounted && Boolean(winner && row.path && winner.path === row.path
      && (row.source === "role" ? winner.source === "starry" : winner.provider === "starry-cli"));
    return { name: row.name, description: row.description, source: row.source, enabled: row.enabled, mounted: row.mounted,
      path: row.path, reason: row.reason, activation: row.activation, effective, invocation: effective ? winner!.invocation : undefined,
      ...(winner && !effective && winner.path !== row.path ? {
        shadowedBy: { source: winner.source, provider: winner.provider, path: winner.path },
      } : {}) };
  });
  for (const item of host) {
    if (rows.some(row => row.effective && row.name === item.name)) continue;
    rows.push({ name: item.name, description: item.description, path: item.path, provider: item.provider,
      source: item.source === "starry" ? "role" : /^project/.test(item.source) ? "workspace" : "general",
      enabled: true, mounted: true, effective: true, activation: undefined,
      invocation: item.invocation, shadowedBy: undefined });
  }
  return reply({ sessionId: id, role: edition ? { title: edition.titleAtSelection, editionId: edition.editionId }
    : role ? { title: role.titleAtSelection, snapshotId: role.snapshot.id } : null,
    skills: rows, warnings });
}
