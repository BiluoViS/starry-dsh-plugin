#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const service = fileURLToPath(new URL("../../starry_injection_service/", import.meta.url));
const output = join(root, "core");
mkdirSync(output, { recursive: true });
execFileSync(process.env.STARRY_TEST_DART ?? "dart", [
  "compile", "js", "-O2", "tool/injection_core_js.dart",
  "-o", join(output, "injection_core.js"),
], { cwd: service, stdio: "inherit" });
const digest = createHash("sha256").update(readFileSync(join(output, "injection_core.js"))).digest("hex");
writeFileSync(join(output, "manifest.json"), JSON.stringify({ schemaVersion: 1, sha256: digest }) + "\n");
