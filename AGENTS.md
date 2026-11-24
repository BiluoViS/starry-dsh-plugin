# AGENTS.md — @starry/dsh-plugin 安装与维护规则

本仓库是 Starry 的 DSH 宿主适配器。修改时以 `CONTRACT.md`、当前生产代码和测试为准。

## 1. 架构边界

- 普通会话提交 `workspacePath`、可选 `workspaceId` 与本步可信 `model`，Gateway 按默认 profile 或工作区路径最长段前缀选择资源。用户从 Starry 角色详情开始对话时，新建正常 DSH 会话，后台通过现有 OAuth 与 `reading/catalog` 完整读取并核验资源，发布本插件的不可变快照后，用 `/starry-role` 写入 V2 `plugin:starry/role` 记录。角色会话只使用记录选定的本地快照与 Dart JS 核心，不回退 Gateway 或工作区默认选择。
- DSH 不保存独立的 session ID → resource ID 映射，不提供默认角色配置。角色记录是会话的唯一选择来源，`starry.role` 投影仅展示标题；侧栏在工作区上方展示角色入口及角色会话，点击恢复正常会话。
- `system-prompt/assemble` 承载角色卡；`agent/pre-step` 承载世界书条目。
- 世界书条目必须作为带 `source.kind = "starry"` 的 `user/message` 会话事件进入宿主日志；角色卡必须进入 `starry:character-card` section。
- 所有注入失败均 fail-open：不注入，但不得阻断正常对话。
- 对话内容不离开本机；插件不读取 LLM key。
- 会话日志使用当前 DSH 的 `snapshotEvents()`，写角色记录使用当前宿主 peer 的 `appendPluginRecord`。禁止误用旧 CLI 安装包或只提供 `events` 的 mock 证明宿主接线。
- 缓存按宿主 `dshHomePath()`、启动根的 profile URL、后端 origin 与已验证账号隔离。授权与根版本每步重核；两个接缝共享冻结状态。坏摘要在重新准备时清除本插件对应快照并完整重取；磁盘读取/写入错误不得冒充缓存命中。
- **服务端在同级 `starry_injection_service`（Dart），与本仓是协议两端。**
  改协议必须两侧一起改,并实际跑一次端到端注入 —— 两侧各自单测全绿也可能契约
  对不上。服务端那侧的约束见它自己的 `AGENTS.md`。
- `src/client/types.ts` 是宿主无关协议。显式裸 `characterCardId/worldbookIds` 只服务非 DSH 调用方；DSH 角色会话使用完整库地址，不按当前打开的库猜 ID。

禁止恢复：

- `llm/stream` 请求改写；
- `characterCardId` / `worldbookId` / `defaultCharacterCardId` / `defaultWorldbookIds` DSH 配置键；
- `bindings`、session-binding fold、读时迁移；
- DSH workspace bundle 的“绑定角色”UI patch；
- 旧 `/v1/rewrite`、`/v1/plan` 兼容端点。

## 2. 安装

Starry CLI 是独立用户级程序，不能放入 `dshHomePath()` 或 profile 目录。
`postinstall` 与运行时工具初始化共用 `ensureCli()`；下载固定 GitHub Release，
核验摘要/平台/版本后安装完整目录。CLI 配置和登录不继承插件 OAuth。
复用时核验发行清单与程序一致、四个 SKILL.md 及其直接引用的 references、
能力文件声明的可执行格式宿主。自动发现残缺包时安装完整发行；
显式 `STARRY_CLI_BIN` 残缺时明确报错，不静默替换、不修改用户配置。
`starry_cli` 经当前 profile 的 loader 加载宿主 `dsh-tools` peer，
在可卸载的 tools 子作用域注册；不修改全局 PATH 或 `process.env`。
CLI 的四个管理 Skill 在当前 profile 的 skills 子作用域共享注册，完整目录与
references 保留；实际命令经 `starry_cli` 执行，不从角色推断 CLI 登录身份。
角色 Skill 只挂载到该会话的 agent scope。

`/starry-role` 是网页内部自动调用的命令，注册时设置 `hidden: true`；
官方宿主忽略该字段，命令仍可能显示在斜杠候选列表中。
手动误用只返回中文入口引导，授权、资源及协议错误仍保留具体原因。

DSH 0.2.2 的浏览器宿主支持 `sidebar.panellist` 与 `main` keyed slot。
Starry 用同一个 `starry` 标识注册侧栏入口和主面板，追加星团、广场、我的，
底部 `sidebar.footer.action` 头像入口打开个人中心，不修改 DSH 本体。
网页地址默认 `https://dustarry.com/`，可在面板的“网页地址”中修改；
该偏好保存在当前浏览器，不是 Gateway 服务地址，不包含 key 或查询参数。
当前本机 6193 预览使用 hosted/dev 构建；独立账号版必须指向实际 hosted 构建或部署。
部署范围由网页构建配置决定，不从 DSH 握手或连接状态推导。
切回会话由宿主导航恢复，网页面板卸载；切换前应保存未完成的网页编辑。
桌面端通过公开的 `dshDesktop.browser.acquire/release/onOpenRequested` 租约
创建原生 `webview`；必须先以 `about:blank#<lease>` 和批准的 partition 装配，
初始 `dom-ready` 后再导航，卸载时释放租约。插件授权使用第二个同身份、同
partition 的批准租约保留角色原页；每个 guest 内的 OAuth 跳转保持顶层，
不可退回 iframe 内导航或在 Electron 主窗口预开 `about:blank` 弹窗。
普通浏览器端保留 iframe，OAuth 独立弹窗完成后激活原页会话。
头像仅通过展示协议读取，按 origin、账号和头像身份缓存单张缩略图；
不得读取或转发网页凭证。原生 guest 读取前必须核对当前 origin，
禁止在 OAuth 提供商页面执行头像读取。未应用存储补丁的官方宿主只在本次
DSH 进程内保留 partition；应用补丁后，Starry 的规范 origin 使用持久分区。
宿主环境通过 `starry.host.connect` 握手声明 `id=dsh`、runtime 与实例标识，
协议见主应用 `docs/contracts/host-presentation-v1.md`。该标识不是登录或权限凭据。
迟到的头像回复保留一条供后续读取；发布前重新核对账号与头像身份。

跨重启保存 Starry 登录需要宿主存储策略补丁，不能由插件覆盖租约的
`partition`。`scripts/desktop-storage-policy.mjs` 只读取并验证当前宿主、生成
打包前的 bundle 补丁；不修改或重签官方安装包。补丁只为 Starry 的规范 origin 分配
持久分区，并保留租约、sandbox 与其他工作区的原策略。策略验证不等于
Electron 登录重启验收。应用补丁应走宿主的构建和打包流程；原临时分区
退出后不可恢复。

本机 2026-11-17 已获用户授权安装并重签修复包。真实 Chromium localStorage
测试标记在完整退出与新进程间恢复成功，随后删除；DSH 最后以普通模式启动，
临时调试入口已关闭。此项证明存储跨重启保留，不代表已验收真实账号重新登录。
原官方签名包与安装回执保存在
`~/Library/Application Support/Starry/dsh-backups/20261117-storage-policy/`。
首次切换新分区需要重新登录；官方 DSH 升级覆盖补丁后须重新检查存储策略。

```bash
corepack enable pnpm
dsh plugin --profile <name> add @starry/dsh-plugin
```

验证配置树包含插件：

```bash
dsh web --dump-config | grep -A2 "id: starry"
```

运行中的 DSH 不会自动加载新插件，需要重启。安装目录通常为：

```bash
STARRY="$HOME/.dsh/profiles/web/node_modules/@starry/dsh-plugin"
```

若要显示 Starry 的设置/健康卡，可选择性开放 settings namespace：

```bash
node "$STARRY/scripts/expose-settings-card.mjs"
# 回滚
node "$STARRY/scripts/expose-settings-card.mjs" --revert
```

该补丁只开放设置卡，不增加绑定 UI。DSH 升级可能覆盖补丁。

## 3. 重启

插件安装或服务端 bundle 变化后必须重启 DSH。若当前智能体运行在 DSH 内，只能使用脱离当前进程组的 helper：

```bash
node "$STARRY/scripts/restart-dsh.mjs" --status
node "$STARRY/scripts/restart-dsh.mjs" --dry-run
node "$STARRY/scripts/restart-dsh.mjs" --delay 10
```

实现是纯 Node 跨平台脚本（无新依赖）：Windows 用 PowerShell `Get-CimInstance` 枚举进程、`taskkill /T [/F]` 终止，POSIX 用 `ps`/SIGTERM→SIGKILL；`spawn(...,{detached:true}).unref()` 脱离调用进程组。

重启会中断当前会话，执行前必须取得用户同意。脚本返回后不要继续轮询；当前会话随重启结束属于预期行为。

上述脚本匹配 `dsh <mode>` 命令行服务，不能识别 macOS 桌面 App 主进程。
桌面 App 重启须按已核实的 App 绝对路径和进程身份执行；若智能体就在该
DSH 内，同样必须由脱离当前进程组的 helper 完成退出与重新启动。

不要按端口杀进程：浏览器连接也可能占用同一端口。helper 按命令行识别 DSH 服务（`<bin>/dsh <web|tui|serve|desktop>`）。

## 4. 配置

正常情况下依赖 Starry endpoint discovery，不需要手工配置：

```yaml
- id: starry
  name: '@starry/dsh-plugin'
  config:
    injectRatio: 0.7
```

可选键：

| 键 | 默认 | 含义 |
|---|---:|---|
| `injectRatio` | `0.7` | 注入预算比例 |
| `endpointFile` | 平台默认 | 覆盖发现文件路径 |
| `baseUrl` | `''` | 手工服务地址；需和 `apiKey` 同时设置 |
| `apiKey` | `''` | 手工 key；需和 `baseUrl` 同时设置 |
| `timeoutMs` | `2000` | resolve 超时，之后 fail-open |

`baseUrl/apiKey` 只填一项时整对忽略并回到 discovery，同时记录警告。设置页优先于 profile config；profile config 优先于 discovery。

绑定不属于这些设置。请在 Starry“网关”页配置默认 profile 与工作区绑定。

## 5. 修改与验证

```bash
npm run build
npm run lint
npm test
```

`npm test` 的 `pretest` 已串起 `tsc` 与 `node scripts/lint.mjs`，二者任一失败则套件不运行。

静态门禁（`scripts/lint.mjs`，仅用仓内已有的 TypeScript 编译器 API，不引入 ESLint）覆盖：

- `no-empty-block`：空 `{}` 必须显式拒绝；
- `no-unused-caught-error`：`catch (e)` 不读 `e` 即视为静默吞错，必须记录或改写裸 `catch {}`；
- `no-floating-promises`：返回 Promise 的调用必须 `await` / `void` / `return` / `.catch()`。

### React peer 依赖保留依据

`peerDependencies.react: ^18.2.0` 是真实宿主契约，不是历史残留：

- 浏览器半 `client/index.js:32-33` 运行时同步 `require("react/jsx-runtime")` 与 `require("react")`；
- 设置卡全程使用 `react.useState/useEffect`（`client/index.js:322-355`）与 `jsx/jsxs` 运行时；
- DSH web 宿主通过 `dsh.client.inject` 注入 `@deepseek-ai/dsh-client-ui-*`，其自身即 React 18 应用。

删除该 peer 会让 npm 不声明宿主必须提供 React，安装期失去版本对齐。

`peerDependencies["@deepseek-ai/dsh-session"]` 同样是当前宿主契约：
`/starry-role` 使用当前桌面宿主 0.2.2-rc.3 的 `appendPluginRecord` 写入当前会话。命令作用域
注入 `loader` 并以所选 profile URL 为父地址，通过 `loader.internal.import` 加载该 peer；插件
源码目录不一定属于宿主拦截范围，原生动态 import 也不经过 DSH
模块路由。DSH 的 linked package 加载器只将已声明 peer 的模块路由到当前安装；不能让这个导入落到
机器上旧 CLI 的会话包，也不能复制另一份 Session 类参与宿主日志写入。
该 peer 标记 optional，包管理器不另行安装会话模块；角色命令由当前 DSH
宿主提供它，插件本地构建及协议测试不需要第二份宿主。

改动生产 seam 时至少核对：

1. `workspaceFields()` 提交原始绝对工作区路径和可选 workspace id，不在宿主侧折叠大小写或做前缀匹配。
2. 普通 DSH 请求由 Gateway 选择工作区资源；角色会话使用记录内完整 `assetLocators` 和快照引用，后台独立授权读取账号 API，本地核心处理。坏记录、版本变化、撤权不能回退默认角色。V1 开发记录要求显式重新准备。
3. `agent/pre-step` 只对本步新用户文本触发；工具续跑的空 claimed 批次不重复注入。
4. 去重身份使用 `book + uid`，不用本次命中的 `key`。
5. 角色卡文本经过 `sanitizeCardText` 后再进入严格插值的 prompt renderer。
6. 异常、超时、坏响应均 fail-open，并触发健康状态刷新。
7. 配置 schema、浏览器设置卡、`cordis.patch.yml` 与文档不能重新出现旧绑定键。
8. 所有持久化注入消息（含自动 Skill 指令）必须在发布前生成真实 UUID `id`。
   桌面回归必须把本步完整 `decision.messages` 写入实际宿主 Session 后恢复，
   不能只恢复世界书消息而跳过 Skill 消息。

已知陷阱：

- 当前 Cordis 禁止从未声明依赖的外层 context 读取 service。可选的
  `settings`、`workspaces`、`tokenMeter` 分别用 `ctx.inject` 子作用域捕获，
  不把它们升级为顶层必需依赖阻塞插件。浏览器设置卡同样用独立子作用域。
- `apply` 不得返回清理函数，否则 Cordis 会立即回收 settings registration。
- `module.exports = {...}` 后再写 `exports.x` 会写到另一个对象。
- 浏览器设置卡通过 `settingsScope` 访问 Host，需要保留 `connection` 与 `remote` 注入。
- 浏览器角色启动器必须注入 `remote.commands`；`remote` 不包含命名空间的
  依赖声明。用真实 Cordis 验证命令服务的延迟挂载与卸载，普通对象 mock
  不会触发该服务访问门禁。
- 当前 DSH 对无工作区会话禁用输入。新角色会话必须使用宿主按后端和账号库角色标识注册的
  独立工作区（系统文档目录下 `Starry/角色工作区/`），不借用项目工作区。
  注册失败时不创建会话；已存在的会话或同一准备请求的重试保留原工作区。
- `model` 是可选协议字段；只有宿主能提供可信当前模型标识时才透传，禁止猜值。
- 关键验证要运行真实测试/构建；文件存在、静态搜索或 OpenSpec checkbox 不等于生产链已生效。
- macOS 的 `oauth-runtime.test.mjs` 用独立 Electron Node 进程加载安装包中的 Cordis、Session 与 `appendPluginRecord`，验证 profile、凭证事件、提交、回放、两处本地接缝、冻结预算与卸载。它不重启用户的 DSH，不代替桌面授权窗口和真实模型回复验收。
