import type { Context } from "@deepseek-ai/cordis";
import { cliExecutableDigest, findVerifiedLocalCli, runCli } from "./cli-runtime.js";
import type { HostImporter } from "./native-skills.js";

export async function registerCliTool(ctx: Context, importer: HostImporter, signal: AbortSignal): Promise<string> {
  const local = await findVerifiedLocalCli();
  if (!local) throw new Error("无已校验本地 Starry CLI；需要时请显式运行插件的 install-cli 命令。");
  const { binary, sha256 } = local;
  const { defineTool } = await importer("@deepseek-ai/dsh-tools");
  signal.throwIfAborted();
  const tools = (ctx as unknown as { tools: { register(definition: unknown): () => void } }).tools;
  ctx.effect(() => tools.register(defineTool({
    name: "starry_cli",
    description: "调用本机 Starry CLI。argv 是不含可执行文件名的参数数组；使用 --help 查询命令，--input 指向本机 JSON 文件。首次账号连接运行 login，由用户批准权限；写入仍需用户授权。CLI 配置独立于 DSH。watch 为持续监听，应交给宿主调度。不得把凭证放入参数。",
    parameters: {
      argv: { type: "array", required: true, items: { type: "string" } },
      workingDirectory: { type: "string", description: "本机绝对目录，用于解析相对输入文件路径" },
    },
    output: {
      schema: { type: "object", additionalProperties: false, properties: {
        exitCode: { type: "integer", required: true },
        stdout: { type: "string", required: true },
        stderr: { type: "string", required: true },
      } },
      render: (_args: unknown, value: unknown) => JSON.stringify(value),
    },
    timeoutMs: 660_000,
    execute: async (args: { argv: string[]; workingDirectory?: string }, exec: { signal: AbortSignal }) => {
      const checkedSignal = AbortSignal.any([signal, exec.signal]);
      checkedSignal.throwIfAborted();
      if (await cliExecutableDigest(binary) !== sha256) throw new Error("本机 Starry CLI 已改变；请重新校验。");
      checkedSignal.throwIfAborted();
      return await runCli(binary, args.argv, { cwd: args.workingDirectory, signal: checkedSignal });
    },
  })));
  return binary;
}
