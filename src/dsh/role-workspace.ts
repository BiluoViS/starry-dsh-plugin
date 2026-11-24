import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { promisify } from "node:util";
import { locatorTarget } from "./catalog-reader.js";
import { parseRoleSelection } from "./role.js";

export const ROLE_WORKSPACE_ROUTE = "/api/starry.role-workspace";

type Run = (file: string, args: string[]) => Promise<string>;
const runNative: Run = async (file, args) => (await promisify(execFile)(file, args, {
  encoding: "utf8", windowsHide: true, timeout: 5_000,
})).stdout;

export async function documentsDirectory(platform = process.platform, run = runNative): Promise<string> {
  let output: string;
  switch (platform) {
    case "darwin":
      output = await run("osascript", ["-e", "POSIX path of (path to documents folder from user domain without folder creation)"]);
      break;
    case "win32":
      output = await run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath([Environment+SpecialFolder]::MyDocuments, [Environment+SpecialFolderOption]::DoNotVerify)"]);
      break;
    case "linux":
      output = await run("xdg-user-dir", ["DOCUMENTS"]);
      break;
    default:
      throw new Error(`Documents directory lookup is unavailable on ${platform}`);
  }
  const directory = output.replace(/[\r\n]+$/, "");
  if (!(platform === "win32" ? win32 : posix).isAbsolute(directory)) {
    throw new Error("System Documents directory is unavailable");
  }
  return directory;
}

export interface RoleWorkspaceRegistry {
  create(path: string, title: string): Promise<{ id: string }>;
}

function reply(body: object, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

async function workspaceChild(parent: string, segment: string): Promise<string> {
  const directory = join(parent, segment);
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!(await lstat(directory)).isDirectory()) throw new Error("Starry role workspace path is not a directory");
  return directory;
}

/** Called by the DSH connection's owner-only Fetch route. No path comes from the page. */
export async function prepareRoleWorkspace(
  request: Request, registry: RoleWorkspaceRegistry, warn: (error: unknown) => void,
  resolveDocuments = documentsDirectory,
): Promise<Response> {
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    return reply({ message: "角色工作区请求格式无效" }, 415);
  }
  let role: ReturnType<typeof parseRoleSelection>;
  try {
    role = parseRoleSelection(await request.json());
  } catch {
    return reply({ message: "角色工作区参数无效" }, 400);
  }
  const character = role.assetLocators.find(locator => locatorTarget(locator).type === "character")!;
  const key = createHash("sha256").update(JSON.stringify([role.backendId, character])).digest("hex");
  try {
    const documents = await resolveDocuments();
    request.signal.throwIfAborted();
    await mkdir(documents, { recursive: true });
    const starry = await workspaceChild(await realpath(documents), "Starry");
    const roles = await workspaceChild(starry, "角色工作区");
    const directory = await workspaceChild(roles, key);
    request.signal.throwIfAborted();
    const workspace = await registry.create(directory, role.title);
    return reply({ workspaceId: workspace.id });
  } catch (error) {
    warn(error);
    return reply({ message: "无法准备角色工作区，请检查系统“文档”目录和 DSH 工作区权限" }, 500);
  }
}
