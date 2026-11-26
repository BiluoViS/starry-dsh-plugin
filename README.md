# @starry/dsh-plugin

Starry 的 DeepSeek Harness（DSH）宿主适配器。

普通会话由 Starry Gateway 根据默认 profile 与工作区路径绑定选择资源。角色详情的“从DSH中开始对话”创建正常 DSH 会话，自动接入所选角色、关联世界书及绑定 Skill；角色选择保存在该会话的插件记录里。插件不改写完整对话请求：

- `system-prompt/assemble`：取得角色卡文本并加入 `starry:character-card` section。
- `agent/pre-step`：提交本步新用户文本、已注入条目集合和可用预算；返回的世界书条目作为 `user/message` 会话事件持久化。
- 角色 Skill：完整固定包挂入 DSH 原生 SkillRegistry，仅对该角色会话可见；统一 Skill 列表补齐冷会话配置，实际调用使用宿主工具和作用域。
- 角色会话遇到 Starry 暂时不可达时，可用有效离线授权继续装配；无可用授权或出现明确拒绝时，本轮不应用角色，DSH 普通对话仍可使用。
- 角色缓存链路不向 Starry API 发送对话内容；普通 Gateway 沿既有协议接收匹配文本。DSH 自己管理正常模型请求，插件不读取或保存 LLM key。

协议基线见 [CONTRACT.md](./CONTRACT.md)。

## 停服时如何继续使用

提前在线准备角色并完成一次会话核验，等角色页显示「可离线使用至…」。授权最长 8 天，正常联网使用时约每天续一次，以界面日期为准。Starry 暂时不可达时，从 DSH 历史会话继续使用已下载的角色、世界书及 Skill。模型服务和依赖远程服务的 Skill 仍需要各自的连接。

官方 Starry 主面板会在后台准备已发布的网页。准备完成后可用工具栏的「打开离线网页」手动打开本地副本；它不恢复网页登录或云端数据。已有角色会话不需要打开这个网页就能续聊。

## 角色会话的「对话配置」

从「角色」旁的原生页签进入；首条消息前可用角色会话行的「… → 对话配置」。
可以编排提示词、选择用户人设、试跑正则、管理变量和快捷回复。
「应用到本会话」保存会话副本，下次发送使用；「另存为本地预设」和
「设为新会话默认」分别管理可复用副本和新会话初始值。覆盖或删除本地预设不会改旧会话。

配置保存在 DSH 宿主，不同步到 Starry 云端。V1 支持 `{{char}}`、`{{user}}`、
`{{persona_description}}` 和 `{{getvar::变量名}}`；正则只处理预设分段，
快捷回复提供复制文本。可导入和导出 Starry DSH 自身的预设 JSON。

## 本机 Starry CLI

插件安装时先检测 `STARRY_CLI_BIN`、用户级安装记录和 PATH；自动发现的 V1 CLI 须至少为 `v1.0.1`。
复用前核对程序与发行清单一致、四个管理 Skill、各 SKILL.md 直接引用的 references，
以及能力文件声明的可执行格式宿主。自动发现的安装过旧、缺失或不完整时，从 [Starry CLI GitHub Releases](https://github.com/allenvissong-source/starry-cli/releases)
下载固定 `v1.0.1` 的系统/架构包，校验 SHA256SUMS、版本与源码摘要后原子安装。
安装目录属于本机用户：macOS 的 `~/Library/Application Support/starry-cli/runtime`、
Linux 的 `$XDG_DATA_HOME/starry-cli/runtime`（默认 `~/.local/share`），
Windows 的 `%LocalAppData%/starry-cli/runtime`。不同 DSH profile 与其他助手共用，
卸载 DSH 插件时保留 CLI。

宿主提供 `tools` 和 `loader` 时，插件注册原生 `starry_cli` 工具，以绝对路径和
参数数组调用 CLI。包管理器跳过安装脚本时，首次加载工具会完成同样的安装检测。
显式 `STARRY_CLI_BIN` 必须指向完整兼容包的绝对程序路径；残缺时保留具体错误，
不静默换用其他安装。修复自动发现的安装不删除原程序或修改 CLI 用户配置。
CLI 使用自己的用户配置与 `login`，不复制 DSH 的 OAuth 凭证，也不自动登录。
首次运行 `login` 由用户在浏览器批准账号权限。格式宿主和能力文件随 CLI 同目录安装。
独立重试安装可运行 `npm run install-cli`。
工具取消、超时或输出超过 16 MiB 时先请求 CLI 正常退出，1 秒后仍未退出则强制终止；
只有进程关闭后才向宿主返回失败，避免取消后命令继续运行。

请从 Starry 角色详情开始对话。网页和插件须握手确认角色协议 V1，宿主负责准备角色与创建会话。本机宿主扩展及升级核验要求见
[AGENTS.md](./AGENTS.md)。

侧栏把同一账号、同一来源的同一张角色卡放在一个入口。打开已有会话会保留原工作区和所选版本；
新建默认用最新可用版本，也可以从「角色版本」选择旧版。对已有会话应用新版，从下个新回合生效。
旧插件留下的会话需要停机迁移。`scripts/migrate-role-sessions.mjs` 默认只生成迁移计划；
应用前须核对方案摘要并准备可校验备份。无法认证的旧快照保留会话历史，用户可显式重新准备版本。

## Binding authority

工作区资源由 Starry Gateway 管理：

1. 在 Starry 的“网关”页面配置默认 profile。
2. 可按工作区绝对路径配置项目绑定。
3. Gateway 对路径做统一规范化，并按路径段最长前缀选择绑定。
4. 普通 DSH 会话发送原始工作区上下文。角色会话通过已有 OAuth 授权独立读取账号 API，完整资源存入本地快照，使用随插件发布的 Dart JS 核心处理；不回退工作区 Gateway。两类会话都只使用宿主本步的可信模型。

插件不再提供以下能力：

- 独立的 session ID → resource ID 绑定映射；
- 新会话默认角色卡/世界书；
- DSH 右键“绑定角色”菜单；
- `characterCardId`、`worldbookId`、`defaultCharacterCardId`、`defaultWorldbookIds` 配置键；
- 读取期迁移或兼容旧绑定设置。

通用 client 协议仍允许显式 `characterCardId/worldbookIds`，供非 DSH 调用方和独立服务测试使用；这不是 DSH 的绑定来源。

侧栏“角色”区域位于工作区上方；标题右侧的小人加号打开“我的”选择角色。每个角色默认工作区显示为
带小人图标的可折叠分组，名称显示角色名，内部列出多个会话，点击恢复正常会话。
分组只用后端、账号与角色卡 ID；工作区仍归各自会话，普通会话不按同名标题归入角色区。
刷新角色版本会核对源角色名称，离线时显示最近一次核对的名称；
折叠偏好保留，恢复当前会话时展开所属分组。角色会话不在工作区列表重复展示。
小人图标沿用原生文件夹的蓝色描边与浅色填充；行高、悬停展开三角及右侧
菜单/新建会话与工作区对齐。新建会话保留当前角色的资源选择，并重新检查
授权、准备资源，沿用来源会话所在工作区，不创建另一个同名分组。
角色选择、绑定展开及会话回放统一最多接受 256 项角色卡和世界书资源；
分组新建保留原会话的完整选择，包括当前未绑定的显式世界书。
角色专用工作区在原生工作区列表不重复显示；普通项目工作区和其中的普通会话仍正常显示。
角色行统一使用官方 `contextMenu.button` 渲染「…」菜单；
空白角色会话的菜单包含“打开角色详情”入口。置顶、归档、恢复、重命名和分支
均由宿主管理，不要求用户修改 DSH 安装包。插件通过公开 `sidebar.workspaces` 座位组合官方列表，
在渲染前分离普通和角色会话，不再遮蔽重复 DOM 行。原生搜索同时筛选两个分区，
排序、拖拽及归档偏好复用官方状态；运行时工作区和会话归属保留，卸载插件恢复完整原生列表。
长列表每次展开五个非空会话，
当前或需要关注的会话自动露出；归档会话恢复后才能打开。
失焦时恢复静止样式，键盘焦点沿用宿主的输入方式标记；打开其他面板撤销会话高亮。
新建按钮经只读角色接口读取原会话记录，不向原聊天提交读取命令。
首次为某个角色开聊时，DSH 在宿主系统的“文档”目录下创建并注册
`Starry/角色工作区/<稳定角色标识>/`；同一角色的后续新会话复用该工作区，
旧会话不迁移。云端角色需要先保存到
当前账号；插件使用独立 `starry-dsh` OAuth PKCE 授权，复用网页登录完成同意。
角色链路不要求独立 Starry Native 或 Gateway 运行。握手与会话动作不传账号凭证。

角色准备由宿主持久管理，使用同一 requestId 查询进度和重试。只有完整快照落盘并再次核权后
才写角色记录和打开会话。会话续聊保留已选版本；应用更新前可核对世界书版本、绑定、Skill
和保留的会话配置，确认后从下个新回合生效。
账号 API 的只读 GET 连接失败最多重试一次，仍受原操作超时约束；取消和
HTTP 权限错误不重试。分组准备失败后再次点击新建，继续原请求和原会话；
已取消的请求使用新请求。超时提示区分授权核验与角色资源准备。
取消授权不会自动重开；退出或换号撤销插件凭证并清除对应账号缓存。
每步在线核验历史快照及其依赖的当前使用权限，正文处理在本机。Starry 暂不可达时，
可在签名凭证有效期内继续原会话，或显式用一份已下载、完整且凭证有效的快照新建。
离线版本列表只显示符合这些条件的版本；未下载的版本需要联网准备。
已进入 DSH 历史的正文仍由 DSH 保存，不随插件撤权追溯删除。

## Bound Skills

Skill 使用标准 `SKILL.md` 与完整相对目录，不新建运行器。插件读取角色绑定的
`skill_snapshot`，按原字节原子写入不可变快照；不改用独立 Skill 库最新版。
宿主 loader 复用当前已安装的 `dsh-scope`、`dsh-skill-filesystem` 与 `dsh-skill`，
负责原生 YAML 解析、agent 作用域目录、`skill` 工具和手动调用。

作者推荐与使用者配置合并，支持 `always`、`on_demand`、`manual`；
未配置时沿用 Starry 的 `always` 默认值。`eager_paths` 资源随正文加载，
其他文件保留在原包目录供宿主按需读取。普通会话不继承角色 Skill；
恢复、撤权、退出和卸载继续校验或清理对应挂载。

旧授权需重新批准新增的 `catalog.skill.read`、`assets.skill.read` 与
`assets.skill.package.read`，角色读取范围共十项，均为只读。
Skill 所需脚本解释器、工具、MCP 或外部服务仍由 DSH 提供；
声明工具缺失、同名冲突、无效 YAML 和触发限制会给出具体诊断。必要 Skill 不可用会拦住切版，
可选 Skill 因工具、解析或触发限制未能加载时会显示原因，其余 Skill 可继续使用。

侧栏 **Skill**、角色分组 / 会话 / 工作区的 **查看 Skill** 菜单，以及
`/starry-skills` 候选都打开同一列表。列表按所选会话展示角色绑定、
通用 CLI、工作区与其他通用 Skill；角色分组内可切换会话。
全局侧栏按钮的图标、文字、键盘激活及溢出菜单入口都恢复查看当前会话；
菜单和斜杠查看操作保留其明确指定的会话或分组。
同名项显示当前生效来源，优先级以宿主原生注册表的实际结果为准。

角色目录只读当前会话的 V1 选择和本地不可变快照，不写聊天事件、
不激活冷 agent，也不以列表读取授予资源使用权限。尚未运行的会话显示
“已配置”，运行挂载并核验后才显示“当前生效”。列表在选择变化、角色准备、
宿主相关生命周期事件与连接重置时刷新；打开期间每 30 秒刷新，也支持手动刷新。
快照、宿主目录或工具不可用会保留具体原因；迟到结果不会覆盖另一角色的列表。

`starry-character`、`starry-worldbook`、`starry-assets`、`starry-community`
从用户级 CLI 的完整目录注册为共享管理 Skill，保留 references。
它们通过 `starry_cli` 工具执行，使用 CLI 自己的账号；不会从角色名称、
默认工作区或角色 OAuth 记录推断身份。工作区目录沿用宿主 cwd 与 preset 作用域。

官方 DSH 0.2.2-rc.3 的原生斜杠 Skill 缓存不会因角色挂载自动失效，
冷目录也不读取角色快照。插件提供独立的统一列表入口，不修改官方宿主、
原生 `skill` source 或伪造宿主配置事件；原生斜杠候选仍受该缓存限制。

## How it works

```text
DSH ordinary workspace/session
  ├─ system-prompt/assemble ─┐
  └─ agent/pre-step ─────────┼─ workspacePath + optional workspaceId
                             │  + current-step model
                             │  + probe/alreadyInjected/budget
                             v
                  POST /v1/injections:resolve
                             v
                   Starry Gateway resolves binding
                             v
             character card + selected worldbook entries
```

```text
Starry saved role → plugin OAuth + trusted role snapshot API
                 → verified immutable snapshot in the selected host profile
DSH role record  → local Dart JS Worker
                 → character system section + durable worldbook messages
fixed Skill files → agent-scoped native SkillRegistry → native discovery/calls
```

Injected worldbook entries are logged in the session. The plugin uses the book identity, entry UID and body digest to deduplicate them; a changed body can be injected once after an explicit snapshot update.

The current DSH adapter does not invent a model name. The host-agnostic wire field is optional; it is sent only when a host exposes a trustworthy model identifier. Budget still comes from DSH's real token meter when available.

## Install

```bash
dsh plugin --profile <name> add @starry/dsh-plugin
```

Installing updates the profile but does not hot-add the plugin to an already-running DSH process. Restart DSH after installation.

For an agent running inside DSH, the bundled helper can schedule a detached restart:

```bash
STARRY="$HOME/.dsh/profiles/web/node_modules/@starry/dsh-plugin"
node "$STARRY/scripts/restart-dsh.mjs" --status
node "$STARRY/scripts/restart-dsh.mjs" --delay 10
```

The helper is pure Node and works on Windows and POSIX with no extra dependency.

The restart interrupts the current DSH session briefly, so obtain user approval before scheduling it.

## Configuration

The normal path is zero-config endpoint discovery. The Starry app writes `{ port, apiKey }` to its endpoint file and the adapter reads it.

Optional profile configuration:

```yaml
- id: starry
  name: '@starry/dsh-plugin'
  config:
    injectRatio: 0.7
    # endpointFile: '/custom/path/endpoint.json'
    # baseUrl: 'http://127.0.0.1:44777'
    # apiKey: 'sk-starry-...'
    # timeoutMs: 2000
```

| Key | Default | Meaning |
|---|---:|---|
| `injectRatio` | `0.7` | Injection budget ratio. |
| `endpointFile` | platform default | Override the discovery-file path. |
| `baseUrl` / `apiKey` | empty | Manual endpoint override; set both or neither. |
| `timeoutMs` | `2000` | Resolve timeout before fail-open. |
| `oauthClientId` | `starry-dsh` | Registered public OAuth client for role preparation. |

部署的现有 OAuth 配置须注册这个公开客户端，例如
`GO_INTEGRATION_OAUTH_CLIENTS=[{"clientId":"starry-dsh","name":"Starry DSH","redirectUris":["http://127.0.0.1/callback"]}]`。
服务端已有 loopback 动态端口匹配；无需新增接口或复用 `starry-cli` 身份。

On DSH 0.2.2, the browser plugin registers **Starry**, **星团**, **广场**, and **我的** below New Session through
`sidebar.panellist` and displays the webpage through the keyed `main` slot.
DSH retains its sidebar and restores the conversation when a session is selected.
The page defaults to `https://dustarry.com/`. The **角色** section sits directly
above the workspace browser in the expanded desktop sidebar, with the same
heading typography and alignment. It lists Starry role sessions and opens **我的**
when the user chooses a role.
Use **网页地址** in the panel to save another HTTP(S) address in the current browser;
credentials and query parameters are rejected. This address is separate from the
Gateway endpoint. For the local hosted/dev preview, enter `http://127.0.0.1:6193/`.
Previously stored copies of that default now open the online site; other
custom addresses are retained. Save the preview address again to keep using it.
Role OAuth and catalog reads use the API origin identified by the webpage
(`https://api.dustarry.com` for the default site). The API must register `starry-dsh`
as described above; switching the webpage alone does not register the OAuth client.
The footer avatar opens Starry's personal center. A single account thumbnail is
cached locally by webpage origin, account and avatar identity. Unchanged avatars
reuse those bytes; changing accounts or logging out clears the displayed avatar.
Only display metadata and a 64px thumbnail cross the bridge, never credentials.

Desktop DSH uses its supported `dshDesktop.browser` guest lease and an isolated
native `webview`. Starry and its OAuth redirects share that guest's session
partition; plugin consent uses a second approved guest in that same partition
to keep the role page alive. Every guest navigates only after its initial
`about:blank#lease` dom-ready. Provider pages are top-level documents. The official
host retains guest storage only within its current process.
Browser DSH uses an iframe and opens OAuth in a separate
browser window, returning to the original page after the callback completes.
The most recently opened role page stays mounted when returning to chat. Opening
a different role page releases it, so save edits before switching roles.
Refresh and opening the page in the system browser are available in the toolbar.

On the official Starry site in DSH Desktop, sign in and choose **记住此设备（14 天）**
to opt into Web sign-in restoration. Starry uses a dedicated device key stored
by the desktop renderer and establishes a new Web session directly in the guest
on restart. Signing out, changing accounts, revoking the Web session under
**我的设备**, or reaching the expiry ends that authorization. This does not preserve
the whole guest partition or grant the role reader any Web permissions.
Availability requires the coordinated Starry Web and Go API release.

The browser settings card exposes `injectRatio`, `baseUrl`, and `apiKey`, plus connection health. It loads in a separate service scope, so an unavailable settings card does not block the webpage panel. DSH keeps third-party settings namespaces behind an allowlist; to expose the card on a local installation:

```bash
node "$STARRY/scripts/expose-settings-card.mjs"
# revert
node "$STARRY/scripts/expose-settings-card.mjs" --revert
```

A DSH upgrade can replace that allowlist patch; re-run the helper if the card disappears. Binding is never configured in this card—it belongs in Starry Gateway.

## Health states

`GET /v1/health` distinguishes:

- `offline`: Starry is unreachable;
- `not-signed-in`: the service is reachable but no account is attached;
- `unauthorized`: the key was rejected;
- `ready`: the service can answer and reports the currently available asset counts.

The service can still be ready while signed out when the local device library contains usable assets.

## Development

```bash
npm run build
npm run lint    # no-empty-block, no-unused-caught-error, no-floating-promises
npm test
```

`pretest` compiles and runs the static gate before the suite, so `npm test`
cannot go green against stale `lib/` or a swallowed throw.

Package layout:

```text
src/client/   host-agnostic discovery, resolve call, health and wire types
src/dsh/      DSH adapter and injection helpers
client/       browser webpage panel and settings/health card (React 18)
scripts/      settings allowlist, restart helper, static gate
```

Do not restore the old `llm/stream` rewrite path. DSH's request invariant requires model-visible content to be represented by its own session/system-prompt channels; the old rewrite path could appear to run while its rewritten arguments were discarded.
