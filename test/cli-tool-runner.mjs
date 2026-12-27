import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, chmod, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { registerCliTool } from "../lib/dsh/cli-tool.js";
import { CLI_SKILL_NAMES, cliExecutableDigest } from "../lib/dsh/cli-runtime.js";

const host = "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/";
const { Context, Service } = await import(host + "cordis/lib/index.js");
const { ToolsService } = await import(host + "dsh-tools/lib/index.js");
class SystemPrompt extends Service {
  constructor(ctx) { super(ctx, "systemPrompt"); }
  tools() { return () => undefined; }
}
const root = new Context(), scratch = await mkdtemp(join(tmpdir(), "starry-cli-native-"));
const previous = process.env.STARRY_CLI_BIN;
const previousDigest = process.env.STARRY_CLI_SHA256;
try {
  const binary = join(scratch, "starry-cli");
  await writeFile(binary, `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' '{"data":{"version":"1.0.0","releaseId":"test-release","sourceDigest":"test-source","deviceHostDiscovery":1,"workspaceHostLayout":2,"workspaceCompilerReceiptAbi":1,"os":"darwin","arch":"${process.arch === "arm64" ? "arm64" : "amd64"}"}}'
elif [ "$1" = "--help" ]; then
  printf '%s\\n' 'Starry CLI'
else
  printf '%s\\n' 'native-call'
fi
`);
  await chmod(binary, 0o755);
  await writeFile(join(scratch, "release-manifest.json"), JSON.stringify({
    version: "1.0.0", releaseId: "test-release", source: { sourceDigest: "test-source" }, skills: CLI_SKILL_NAMES,
  }));
  await writeFile(join(scratch, "file-capabilities.json"), JSON.stringify({
    fileImportExport: false, imagePreparation: false,
  }));
  for (const name of CLI_SKILL_NAMES) {
    await mkdir(join(scratch, name, "references"), { recursive: true });
    await writeFile(join(scratch, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Native CLI fixture\n---\n[Commands](references/commands.md)\n`);
    await writeFile(join(scratch, name, "references", "commands.md"), "Native commands");
  }
  process.env.STARRY_CLI_BIN = binary;
  process.env.STARRY_CLI_SHA256 = await cliExecutableDigest(binary);
  await root.plugin(SystemPrompt);
  await root.plugin(ToolsService);
  const controller = new AbortController();
  const fiber = await root.plugin({ inject: ["tools"], async apply(ctx) {
    ctx.effect(() => () => controller.abort());
    await registerCliTool(ctx, specifier => import(host + specifier.split("/")[1] + "/lib/index.js"), controller.signal);
  } });
  const definition = root.tools.get("starry_cli");
  assert.equal(definition.name, "starry_cli");
  assert.deepEqual(definition.parameters.required, ["argv"]);
  const result = await definition.execute({ argv: ["identity"] }, { signal: controller.signal });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), "native-call");
  await assert.rejects(definition.execute({ argv: [12] }, { signal: controller.signal }), /invalid arguments/);
  await fiber.dispose();
  assert.equal(root.tools.get("starry_cli"), undefined);
  console.log("verified native DSH CLI tool schema, local execution and scope disposal");
} finally {
  if (previous === undefined) delete process.env.STARRY_CLI_BIN;
  else process.env.STARRY_CLI_BIN = previous;
  if (previousDigest === undefined) delete process.env.STARRY_CLI_SHA256;
  else process.env.STARRY_CLI_SHA256 = previousDigest;
  await root.fiber.dispose();
  await rm(scratch, { recursive: true, force: true });
}
