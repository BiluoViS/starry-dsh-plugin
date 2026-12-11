import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
    if (source.url !== `https://github.com/BiluoViS/${name}.git` ||
        !/^[a-f0-9]{40}$/.test(source.ref)) {
      throw new Error(`Invalid fixed Git source for ${name}`);
    }
  }
  return manifest.packages;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

export function verifyPinnedSources(directory, packages) {
  const canonical = realpathSync(directory);
  for (const [name, source] of Object.entries(packages)) {
    const packageDir = join(canonical, name);
    if (realpathSync(packageDir) !== packageDir ||
        realpathSync(git(["rev-parse", "--show-toplevel"], packageDir)) !== packageDir ||
        git(["rev-parse", "HEAD"], packageDir) !== source.ref) {
      throw new Error(`Cached ${name} does not match its pinned Git commit`);
    }
    const changes = git(["status", "--porcelain=v1", "-z", "--untracked-files=all",
      "--ignored=matching"], packageDir).split("\0").filter(Boolean);
    const generated = new Set([".dart_tool/", "pubspec.lock",
      ...(name === "starry_injection_service" ? ["pubspec_overrides.yaml"] : [])]);
    for (const change of changes) {
      const path = change.slice(3);
      const kind = change.slice(0, 2);
      if ((kind !== "??" && kind !== "!!") || !generated.has(path) ||
          lstatSync(join(packageDir, path.replace(/\/$/, ""))).isSymbolicLink()) {
        throw new Error(`Cached ${name} contains files outside the pinned source and generated dependency state; remove this core cache before rebuilding`);
      }
    }
  }
}

export function verifyResolvedCoreSources(configUrl, packages) {
  const service = dirname(dirname(fileURLToPath(configUrl)));
  for (const name of packageNames) {
    const [pkg, extra] = packages.filter(row => row.name === name);
    const actual = pkg && fileURLToPath(new URL(pkg.rootUri, configUrl));
    const expected = join(dirname(service), name);
    if (!actual || extra || basename(service) !== "starry_injection_service" ||
        realpathSync(actual) !== realpathSync(expected) || pkg.packageUri !== "lib/") {
      throw new Error(`Dart resolved ${name} outside the pinned core source graph`);
    }
  }
}

export function describeLocalCoreSources(service, packages) {
  const configUrl = new URL(".dart_tool/package_config.json", pathToFileURL(`${service}/`));
  verifyResolvedCoreSources(configUrl, packages);
  const sources = {};
  for (const name of packageNames) {
    const directory = realpathSync(join(dirname(service), name));
    const files = {};
    function collect(relative) {
      const full = join(directory, relative);
      const entry = lstatSync(full);
      if (entry.isSymbolicLink()) throw new Error(`Local core source contains a symbolic link: ${name}/${relative}`);
      if (entry.isDirectory()) {
        for (const child of readdirSync(full).sort()) collect(`${relative}/${child}`);
      } else if (entry.isFile() && (relative.endsWith(".dart") ||
          relative === "pubspec.yaml" || relative === "pubspec.lock")) {
        files[relative] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
    for (const relative of ["lib", ...(name === "starry_injection_service" ? ["tool"] : []),
      "pubspec.yaml", "pubspec.lock"]) {
      if (existsSync(join(directory, relative))) collect(relative);
    }
    sources[name] = { head: git(["rev-parse", "HEAD"], directory), files };
  }
  return { kind: "local", packages: sources };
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
      verifyPinnedSources(staging, packages);
      renameSync(staging, directory);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  verifyPinnedSources(directory, packages);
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
