import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const stateFile = join(root, ".dart_tool", "core-source.json");
const packageNames = [
  "starry_prompt_compiler", "starry_domain_entities",
  "starry_character_card_codec", "starry_injection_service",
];

export function readCoreSources() {
  const manifest = JSON.parse(readFileSync(join(root, "core-source.json"), "utf8"));
  if (manifest.schemaVersion !== 1 ||
      Object.keys(manifest.packages ?? {}).sort().join() !== [...packageNames].sort().join()) {
    throw new Error("Invalid core-source.json package graph");
  }
  for (const [name, source] of Object.entries(manifest.packages)) {
    if (source.url !== `https://github.com/allenvissong-source/${name}.git` ||
        !/^[a-f0-9]{40}$/.test(source.ref)) {
      throw new Error(`Invalid fixed Git source for ${name}`);
    }
  }
  return manifest.packages;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

function verifySources(directory, packages) {
  for (const [name, source] of Object.entries(packages)) {
    const packageDir = join(directory, name);
    if (git(["rev-parse", "HEAD"], packageDir) !== source.ref) {
      throw new Error(`Cached ${name} does not match its pinned Git commit`);
    }
    if (git(["status", "--porcelain", "--untracked-files=no"], packageDir)) {
      throw new Error(`Cached ${name} has modified tracked files; remove this core cache before rebuilding`);
    }
  }
}

export function prepareCoreSource(localSource) {
  mkdirSync(join(root, ".dart_tool"), { recursive: true });
  if (localSource !== undefined) {
    const service = resolve(root, localSource);
    for (const file of ["pubspec.yaml", "tool/injection_core_js.dart", "tool/injection_core_vm.dart"]) {
      if (!existsSync(join(service, file))) throw new Error(`Local core source is missing ${file}`);
    }
    return { service, source: { kind: "local" } };
  }
  const packages = readCoreSources();
  const key = createHash("sha256").update(JSON.stringify(packages)).digest("hex");
  const cacheRoot = join(root, ".dart_tool", "core-sources");
  const directory = join(cacheRoot, key);
  mkdirSync(cacheRoot, { recursive: true });
  if (!existsSync(directory)) {
    const staging = mkdtempSync(join(cacheRoot, ".fetch-"));
    try {
      for (const [name, source] of Object.entries(packages)) {
        const packageDir = join(staging, name);
        mkdirSync(packageDir);
        git(["init", "--quiet"], packageDir);
        git(["fetch", "--quiet", "--depth=1", source.url, source.ref], packageDir);
        git(["checkout", "--quiet", "--detach", "FETCH_HEAD"], packageDir);
      }
      verifySources(staging, packages);
      renameSync(staging, directory);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  verifySources(directory, packages);
  const service = join(directory, "starry_injection_service");
  const overrides = "dependency_overrides:\n" + packageNames
    .filter(name => name !== "starry_injection_service")
    .map(name => `  ${name}:\n    path: ../${name}\n`).join("");
  writeFileSync(join(service, "pubspec_overrides.yaml"), overrides);
  return { service, source: { kind: "git", packages } };
}

export function recordBuiltCoreSource(service) {
  writeFileSync(stateFile, JSON.stringify({ service }) + "\n");
}

export function builtCoreSource() {
  return JSON.parse(readFileSync(stateFile, "utf8")).service;
}
