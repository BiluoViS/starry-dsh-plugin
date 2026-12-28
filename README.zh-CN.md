<p align="center">
  <img src=".github/assets/starry-logo.png" alt="Starry 标志" width="120" height="120">
</p>
<h1 align="center">Starry for DeepSeek Harness</h1>
<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

在插件授权页配对本机资料库。打开 DSH 角色选择器核对登记 ID，由本机所有者在 Starry 设置的「DSH 固定版授权」中开启引用维护；若要自动安装，还需为同一登录账号开启角色安装。安装授权仅在当前 Host 进程和账号会话有效。

在 DSH 官方 Starry 面板的「广场 / 我的」选择角色，点击「在 DSH 内打开」并确认一次。系统按需获取、安装并打开对应固定版会话，不自动发送消息。也可在侧栏手动选择本机已安装角色和工作区，粘贴 CLI 返回的完整 `edition_id` 核对同名版本。只在授权页输入配对凭证。已有会话换版仅使用原生 DSH 侧栏，不由内嵌网页操作。

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 中，可从已配对资料库选择已安装的角色版本发起对话。插件会载入角色设定、匹配相关世界书条目，并提供角色绑定的 Skill。侧栏的 [Starry](https://dustarry.com) 网页用于浏览和保存资源。

角色 Skill 可单独声明宿主行为增量，避免重复载入角色核心；接通可信宿主解锁源之前，条件参考文件保持关闭。

## 安装

目前可从源码打包。准备 Git 和 Node.js 22 或更新版本，克隆本仓库并编译 TypeScript 源码；不需要 Dart 工具链。已安装角色通过配对的 Workspace Host 解析。完整预览和正式回合使用同一 Rust 编译入口，离线时仍可编辑和保存配置。

在本仓库打包：

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm pack
```

在已安装 Harness 的机器上，将命令中的路径替换为生成的 `.tgz` 文件的绝对路径：

```sh
dsh plugin --profile web add "/path/to/starry-dsh-plugin-VERSION.tgz"
```

重启 Harness。安装已打包的插件无需 Dart 工具链。普通工作区注入使用运行中的 Starry 服务；安装版角色由配对 Workspace Host 读取和编译，不回退其他服务。侧栏的 Starry 网页仍可登录、浏览和保存资源；本机角色对话使用下面的独立配对流程。

## 不打开 Starry 网页，使用本机角色

macOS/Linux 需要同批兼容的 [Starry CLI](https://github.com/BiluoViS/starry-cli) 和完整 Workspace Host 分发包。已有兼容 Host 时直接选原资料库；首次配置可完全用终端，无需安装 Starry 桌面应用或登录账号。

1. 用 `starry-cli device host-install --package 完整包绝对目录 --programs-sha256 官方清单摘要` 安装 Host，再用 `starry-cli device host-start --workspace 私有库绝对目录` 启动或复用。新库可以在受保护的父目录下加 `--create`；使用原库时省略。用 `device host-discover --workspace 同一目录` 确认当前运行的是所选资料库。
2. 资料库所有者持私有管理员凭证运行 `starry-cli device local-reader-invite --workspace-root 私有库绝对目录 --credential-file 管理凭证绝对路径 --output 新邀请文件绝对路径`，无需重启服务。首次建立管理员凭证及从本地导入、冻结角色的命令见 [CLI 说明](https://github.com/BiluoViS/starry-cli/blob/main/README.zh-CN.md#纯终端-workspace-host无需云账号)；普通写入凭证不能签发邀请。
3. 在当前 Harness profile 的授权入口选择「Starry 本机角色库 → 配对本机 Workspace（只读）」。先将私有邀请里的 `connection` 对象粘贴到连接信息框，再把 `ticket` 的值填入单独的秘密输入框。不要发送整个邀请或输入管理员凭证。票据只能使用一次，撤销或失效后由资料库所有者重新签发。
4. 用「从本机角色新建会话」选择库里已安装的版本。已有会话从「对话配置 → 角色版本」查看或更换；原历史保留。首次选版若提示启用引用维护，资料库所有者可用 `device local-reference-authority --workspace-root 私有库绝对目录 --credential-file 管理凭证绝对路径 --client-id 提示中的登记ID --enabled=true` 批准。它只允许该登记保护自己正在用的版本，不增加通用写入权限。

重启服务后保留原资料库和登记，端口变更时插件会重新定位。若提示 Host 不可用，先用 CLI 检查并启动同一目录；不要另建库。已有会话的读取不需要 Starry 网页或作者源，模型和其他工具的联网条件不变。

角色无法运行时，在「对话配置 → 角色版本」点击「检查当前版本」。若版本缺件或损坏，请由资料库管理员用同一固定版的备份在原库执行 `device backup-repair`。检查不会换版、改写会话或发送消息给模型。

## 开发

构建 TypeScript 和唯一浏览器生成物，并优先运行受影响的定向测试：

```sh
npm run build
npm run verify:browser
node --test test/core-worker.test.mjs
```

确需完整本地套件时使用 `npm test`。普通测试不启用 Dart 实测；如需真实注入服务，显式设置 `STARRY_TEST_DART`、绝对 `STARRY_SERVICE_DIR` 与精确 `STARRY_SERVICE_REVISION`。可选 AOT Workspace Host 测试须明确 `STARRY_WORKSPACE_HOST_TEST_EXECUTABLE`、`STARRY_WORKSPACE_HOST_TEST_SOURCE`、`STARRY_WORKSPACE_HOST_TEST_REVISION`；Web preview smoke 须明确 `STARRY_WEB_PERF_SOURCE` 与 `STARRY_WEB_PERF_REVISION`。每个生产者必须是干净 Git 根且匹配指定修订，不隐式切换其他检出；跳过不等于验收。

候选 App 发布源锁与关联仓准备好后，用 `npm run verify:candidate -- --app-root ABS_APP_GIT_ROOT` 检查实际来源。`npm pack` 正式分发必须通过 stock 成员门禁并匹配真实已发行 CLI 提交；本地候选或离线 dry-run 不代表已经发布或实际官方宿主通过。

## 许可证

插件使用 [Apache 2.0](LICENSE)。打包产物中的第三方组件遵循随包附带的许可证声明。
