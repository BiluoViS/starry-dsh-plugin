import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkWorkspaceCli } from "./verify-release-inputs.mjs";
import { CLI_RELEASE, cliInstallRoot, ensureVerifiedCli, runCli } from "../lib/dsh/cli-runtime.js";

const home = await mkdtemp(join(tmpdir(), "starry-cli-release-check-"));
// Use the real installer and published archive with no existing CLI/config override.
const env = { ...process.env, STARRY_CLI_BIN: "", PATH: "",
  HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_DATA_HOME: home };
try {
  const bin = await ensureVerifiedCli({ home, env });
  const version = JSON.parse((await runCli(bin, ["--version"], { env, timeoutMs: 5000 })).stdout).data;
  checkWorkspaceCli(version);
  const help = await runCli(bin, ["device", "--help"], { env, timeoutMs: 5000 });
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /^\s*device host-discover --workspace\b/m);
  for (const command of ["host-install", "host-start", "local-reader-invite", "local-revoke", "list", "install", "freeze"]) {
    assert.match(help.stdout, new RegExp("^\\s*device " + command + "\\s", "m"));
  }
  const pointer = JSON.parse(await readFile(join(cliInstallRoot({ home, env }), "current.json"), "utf8"));
  console.log(`Verified pinned CLI ${CLI_RELEASE} archive ${pointer.sha256} from ${version.sourceCommit}`);
} finally {
  await rm(home, { recursive: true, force: true });
}
