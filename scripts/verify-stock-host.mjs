import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function verifyDistributionMembers(files) {
  const paths = new Set(files.map(file => file.path));
  if (paths.has("scripts/migrate-role-sessions.mjs")) {
    throw new Error("Retired legacy session migration cannot be distributed");
  }
  for (const path of ["client/index.js", "LICENSE", "NOTICE"]) {
    if (!paths.has(path)) throw new Error(`Missing mandatory plugin member: ${path}`);
  }
}

export function verifyPluginFiles(files, read) {
  for (const { path } of files) {
    if (/(?:^|\/)(?:core|core-source|dart-worker)(?:\/|\.|$)|\.dart$/i.test(path)) {
      throw new Error(`Unexpected bundled compiler artifact: ${path}`);
    }
    if (/\.(?:asar|dll|dylib|exe|node|so|patch|diff|wsb)$/i.test(path)) {
      throw new Error(`Unexpected host artifact: ${path}`);
    }
    if (!/\.(?:[cm]?js|json|ya?ml)$/i.test(path)) continue;
    const source = read(path);
    if (/persist:starry-site-|desktopStoragePatch|patchDesktopBrowserStorage|desktop-storage-policy/i.test(source)) {
      throw new Error(`Desktop storage override: ${path}`);
    }
    if (/starry-(?:desktop-owner-documents|desktop-public-role|desktop-windows-public-role|native-public-role|owned-session-open|p7-native-owner|native-edition-reader)|installDesktopStarryPublicRole|preload-starry-session-view/i.test(source)) {
      throw new Error(`Custom desktop dependency: ${path}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.env.npm_execpath) throw new Error("Run this check through npm pack (prepack).");
  const [pack] = JSON.parse(execFileSync(process.execPath,
    [process.env.npm_execpath, "pack", "--dry-run", "--ignore-scripts", "--json"],
    { encoding: "utf8" }));
  verifyDistributionMembers(pack.files);
  verifyPluginFiles(pack.files, path => readFileSync(path, "utf8"));
  console.log(`Checked ${pack.files.length} plugin files for custom desktop dependencies`);
}
