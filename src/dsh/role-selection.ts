import type { BindableSession } from "./inject.js";
import { conversationRole, parseRoleSelection, type ConversationRole } from "./role.js";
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
    const role = conversationRole(session);
    if (!role) return reply({ message: "当前会话未关联角色" }, 409);
    const selection = parseRoleSelection({ version: 2, title: role.title,
      backendId: role.snapshot.backendId, accountId: role.snapshot.accountId,
      assetLocators: role.assetLocators, expectedVersions: {} });
    const status = availability?.(role);
    return reply({ role: selection, ...(status ? { status } : {}) }, 200);
  } catch (error) {
    return reply({ message: error instanceof Error ? error.message : "无法读取角色" }, 409);
  }
}
