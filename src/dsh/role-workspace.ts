import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { promisify } from "node:util";
import { locatorTarget } from "./catalog-reader.js";
import type { RoleSelection } from "./role.js";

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

async function dedicatedKeyWorkspace(
  keySource: readonly unknown[], title: string, registry: RoleWorkspaceRegistry, signal: AbortSignal,
  resolveDocuments: () => Promise<string>,
): Promise<string> {
  const key = createHash("sha256").update(JSON.stringify(keySource)).digest("hex");
  const documents = await resolveDocuments();
  signal.throwIfAborted();
  await mkdir(documents, { recursive: true });
  const starry = await workspaceChild(await realpath(documents), "Starry");
  const roles = await workspaceChild(starry, "角色工作区");
  const directory = await workspaceChild(roles, key);
  signal.throwIfAborted();
  return (await registry.create(directory, title)).id;
}

export async function dedicatedRoleWorkspace(
  role: RoleSelection, registry: RoleWorkspaceRegistry, signal: AbortSignal,
  resolveDocuments = documentsDirectory,
): Promise<string> {
  const character = role.assetLocators.find(locator => locatorTarget(locator).type === "character")!;
  return dedicatedKeyWorkspace([role.backendId, character], role.title, registry, signal, resolveDocuments);
}

/** Installed editions have no cloud locator; the paired edition is the stable identity. */
export async function dedicatedInstalledRoleWorkspace(
  pairingId: string, editionId: string, title: string, registry: RoleWorkspaceRegistry, signal: AbortSignal,
  resolveDocuments = documentsDirectory,
): Promise<string> {
  return dedicatedKeyWorkspace(["starry.installed-role", pairingId, editionId], title, registry, signal, resolveDocuments);
}
