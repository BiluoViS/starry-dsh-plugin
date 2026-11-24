# @starry/dsh-plugin

Starry 的 DeepSeek Harness（DSH）宿主适配器。

普通会话由 Starry Gateway 根据默认 profile 与工作区路径绑定选择资源。角色详情的“从DSH中开始对话”创建正常 DSH 会话，自动接入所选角色、关联世界书及绑定 Skill；角色选择保存在该会话的插件记录里。插件不改写完整对话请求：

- `system-prompt/assemble`：取得角色卡文本并加入 `starry:character-card` section。
- `agent/pre-step`：提交本步新用户文本、已注入条目集合和可用预算；返回的世界书条目作为 `user/message` 会话事件持久化。
- 角色 Skill：完整固定包挂入 DSH 原生 SkillRegistry，仅对该角色会话可见；原生目录、工具和手动调用保持宿主行为。
- 任意超时、网络错误、4xx/5xx 或监听器异常均 fail-open：本步不注入，但不阻断对话。
- 角色缓存链路不向 Starry API 发送对话内容；普通 Gateway 沿既有协议接收匹配文本。DSH 自己管理正常模型请求，插件不读取或保存 LLM key。

协议基线见 [CONTRACT.md](./CONTRACT.md)。

## 本机 Starry CLI

插件安装时先检测 `STARRY_CLI_BIN`、用户级安装记录和 PATH 中兼容的 V1 CLI。
复用前核对程序与发行清单一致、四个管理 Skill、各 SKILL.md 直接引用的 references，
以及能力文件声明的可执行格式宿主。自动发现的安装缺失或不完整时，从 [Starry CLI GitHub Releases](https://github.com/allenvissong-source/starry-cli/releases)
下载固定 `v1.0.0` 的系统/架构包，校验 SHA256SUMS、版本与源码摘要后原子安装。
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

`/starry-role` 由网页自动调用，在支持 `hidden` 的宿主中不显示为斜杠命令候选。
请从 Starry 角色详情开始对话，无需手动输入命令。本机宿主扩展及升级核验要求见
[AGENTS.md](./AGENTS.md)。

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

侧栏“角色”区域位于工作区上方；选择角色打开“我的”，角色会话列表由
`plugin:starry/role` 的标题投影生成，点击恢复正常会话。云端角色需要先保存到
当前账号；插件使用独立 `starry-dsh` OAuth PKCE 授权，复用网页登录完成同意。
角色链路不要求独立 Starry Native 或 Gateway 运行。握手与会话动作不传账号凭证。

角色准备采用同一 requestId 的 submit/status/commit；网页等待与刷新恢复使用
同一接收会话。只有完整快照落盘并再次核权后才写角色记录和打开会话。
取消授权不会自动重开；退出或换号撤销插件凭证并清除对应账号缓存。
每步只在线核验身份、根版本和使用资格，正文处理在本机；断网时本步不新增注入。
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
声明工具缺失、同名冲突、无效 YAML 和触发限制会给出具体诊断。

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
Starry saved role → plugin OAuth + existing reading/catalog API
                 → complete immutable account/profile/backend snapshot
DSH role record  → local Dart JS Worker
                 → character system section + durable worldbook messages
fixed Skill files → agent-scoped native SkillRegistry → native discovery/calls
```

Injected worldbook entries are logged in the session, so DSH can replay and compact them. The plugin scans those events and sends `alreadyInjected`, preventing the same entry from being appended twice.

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
`about:blank#lease` dom-ready. Provider pages are top-level documents. The unpatched official
host retains storage only within its current process. With the storage-policy
repair below, Starry retains its origin's storage across desktop restarts.
Browser DSH uses an iframe and opens OAuth in a separate
browser window, returning to the original page after the callback completes.
Save webpage edits before switching panels, because the webpage is unmounted.
Refresh and opening the page in the system browser are available in the toolbar.

The desktop host needs a storage-policy fix to retain login across restarts.
`node scripts/desktop-storage-policy.mjs --patch-file <output.patch>` reads and
verifies the installed host and prepares that fix. Only Starry's canonical
webpage origin receives a stable `persist:starry-site-…` partition; other
workspaces and the host's lease and sandbox checks retain their existing policy.
The command does not modify or re-sign the installed desktop application.
Apply the patch to DSH's `lib/main.js` bundle before its host packaging process;
the verified module is `lib/types/browser-guests.js`. The bundled crypto import
is verified before preparing the patch. Changing a signed `app.asar` in place invalidates its resource
seal. The policy verification is not an Electron login/restart acceptance test.
The old temporary partition cannot be recovered after its process exits.

On this development Mac, the user-authorized repair was installed and re-signed
on 2026-11-17. An actual Chromium localStorage marker at `http://127.0.0.1:6193`
survived a complete desktop exit and a new process, then was removed. DSH was
finally launched normally with the temporary inspector disabled. This verifies
storage retention; the first login in the new partition is still required.
The official signed backup and installation receipt are under
`~/Library/Application Support/Starry/dsh-backups/20261117-storage-policy/`.
An official DSH upgrade may overwrite the host policy and require reapplying it.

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
