#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { describeLocalCoreSources, prepareCoreSource, recordBuiltCoreSource, verifyPinnedSources, verifyResolvedCoreSources } from "./core-source.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
if (args.length !== 0 && (args.length !== 2 || args[0] !== "--source")) {
  throw new Error("Usage: node scripts/build-core.mjs [--source <local-service-directory>]");
}
const { service, source } = prepareCoreSource(args[1]);
const dart = process.env.STARRY_TEST_DART ?? "dart";
execFileSync(dart, ["pub", "get"], { cwd: service, stdio: "inherit" });
const serviceUrl = pathToFileURL(service + "/");
const configUrl = new URL(".dart_tool/package_config.json", serviceUrl);
const packages = JSON.parse(readFileSync(configUrl, "utf8")).packages;
if (source.kind === "git") {
  verifyPinnedSources(join(service, ".."), source.packages);
  verifyResolvedCoreSources(configUrl, packages);
}
const compiledSource = source.kind === "local" ? describeLocalCoreSources(service, packages) : source;
const output = join(root, "core");
mkdirSync(output, { recursive: true });
execFileSync(dart, [
  "compile", "js", "-O2", "--no-source-maps", "tool/injection_core_js.dart",
  "-o", join(output, "injection_core.js"),
], { cwd: service, stdio: "inherit" });
const digest = createHash("sha256").update(readFileSync(join(output, "injection_core.js"))).digest("hex");
const inputs = readFileSync(join(output, "injection_core.js.deps"), "utf8").trim().split(/\r?\n/);
const sdkInput = inputs.find(input => input.endsWith("/lib/_internal/dart2js_platform.dill"));
if (!sdkInput) throw new Error("Cannot locate the Dart SDK license from the compiled core inputs");
const notices = [["Dart SDK", new URL("../../LICENSE", sdkInput)]];
const ownPackages = new Set(["starry_injection_service", "starry_domain_entities", "starry_character_card_codec", "starry_prompt_compiler"]);
for (const pkg of packages) {
  if (ownPackages.has(pkg.name)) continue;
  const url = new URL(`${pkg.rootUri.replace(/\/+$/, "")}/`, configUrl);
  const library = new URL(pkg.packageUri ?? "lib/", url);
  if (inputs.some(input => input.startsWith(library.href))) {
    notices.push([pkg.name, new URL("LICENSE", url)]);
  }
}
writeFileSync(join(output, "THIRD_PARTY_NOTICES.txt"), notices
  .map(([name, license]) => `${name}\n${"=".repeat(name.length)}\n${readFileSync(license, "utf8").trimEnd()}\n`)
  .join("\n"));
if (source.kind === "local" &&
    JSON.stringify(compiledSource) !== JSON.stringify(describeLocalCoreSources(service, packages))) {
  throw new Error("Local core sources changed during compilation; rebuild from one source snapshot");
}
writeFileSync(join(output, "manifest.json"), JSON.stringify({ schemaVersion: 1, sha256: digest, source: compiledSource }) + "\n");
recordBuiltCoreSource(service);
