import type { BindableSession } from "./inject.js";
import { conversationRole, lastRoleRecord, roleIntent, type ConversationRole } from "./role.js";
import type { RoleAvailability } from "./local-runtime.js";

export const ROLE_SELECTION_ROUTE = "/api/starry.role-selection";

/** Read the owning session's selection without executing a chat command. */
export function serveRoleSelection(
  request: Request,
  findSession: (id: string) => BindableSession | undefined,
  availability?: (role: ConversationRole) => RoleAvailability | undefined,
): Response {
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  const reply = (body: object, status: number) => Response.json(body, { status, headers });
  if (request.method !== "GET") return reply({ message: "角色读取只接受 GET 请求" }, 405);
  const id = new URL(request.url).searchParams.get("session");
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return reply({ message: "角色会话标识无效" }, 400);
  try {
    const session = findSession(id);
    if (!session) return reply({ message: "角色会话不存在" }, 404);
    const record = lastRoleRecord(session);
    if (!record) return reply({ message: "当前会话未关联角色" }, 409);
    const selection = roleIntent(record);
    let role: ConversationRole | null;
    try { role = conversationRole(session); }
    catch {
      return reply({ role: selection,
        status: { state: "unavailable", message: "历史角色快照未认证；本会话保留历史，当前不应用角色" } }, 200);
    }
    if (!role) return reply({ message: "当前会话未关联角色" }, 409);
    const status = availability?.(role);
    return reply({ role: selection, snapshot: { id: role.snapshot.id, characterVersion: role.characterVersion },
      ...(status ? { status } : {}) }, 200);
  } catch (error) {
    return reply({ message: error instanceof Error ? error.message : "无法读取角色" }, 409);
  }
}
