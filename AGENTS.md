# AGENTS.md — @starry/dsh-plugin 安装与维护规则

本仓库是 Starry 的 DSH 宿主适配器。修改时以 `CONTRACT.md`、当前生产代码和测试为准，不恢复历史 session-binding 或请求整包改写方案。

## 1. 架构边界

- Starry Gateway 是唯一绑定权威。DSH 提交 `workspacePath`、可选 `workspaceId` 与宿主在本步 prompt assembly 捕获的可信 `model`；Gateway 按默认 profile 或工作区路径最长段前缀选择角色卡和世界书。DSH 不猜默认模型，也不读取上一轮 request context。
- DSH 不保存 session ID → resource ID 绑定，不提供“绑定角色”右键菜单，也不接受默认角色卡/世界书配置。
- `system-prompt/assemble` 承载角色卡；`agent/pre-step` 承载世界书条目。
- 世界书条目必须作为带 `source.kind = "starry"` 的 `user/message` 会话事件进入宿主日志；角色卡必须进入 `starry:character-card` section。
- 所有注入失败均 fail-open：不注入，但不得阻断正常对话。
- 对话内容不离开本机；插件不读取 LLM key。
- **服务端在 `D:\Starry-1.07\starry_injection_service`(Dart),与本仓是协议两端。**
  改协议必须两侧一起改,并实际跑一次端到端注入 —— 两侧各自单测全绿也可能契约
  对不上。服务端那侧的约束见它自己的 `AGENTS.md`。
- `src/client/types.ts` 是宿主无关协议。显式 `characterCardId/worldbookIds` 只服务非 DSH 调用方，不得重新接回 DSH 配置或 session storage。

禁止恢复：

- `llm/stream` 请求改写；
- `characterCardId` / `worldbookId` / `defaultCharacterCardId` / `defaultWorldbookIds` DSH 配置键；
- `bindings`、session-binding fold、读时迁移；
- DSH workspace bundle 的“绑定角色”UI patch；
- 旧 `/v1/rewrite`、`/v1/plan` 兼容端点。

## 2. 安装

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

实现是纯 Node 跨平台脚本（无新依赖）：Windows 用 PowerShell `Get-CimInstance` 枚举进程、`taskkill /T [/F]` 终止，POSIX 用 `ps`/SIGTERM→SIGKILL；`spawn(...,{detached:true}).unref()` 脱离调用进程组。旧 bash 重启脚本已删除。

重启会中断当前会话，执行前必须取得用户同意。脚本返回后不要继续轮询；当前会话随重启结束属于预期行为。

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

改动生产 seam 时至少核对：

1. `workspaceFields()` 提交原始绝对工作区路径和可选 workspace id，不在宿主侧折叠大小写或做前缀匹配。
2. DSH 请求不含角色卡/世界书 ID；选择权只在 Gateway。
3. `agent/pre-step` 只对本步新用户文本触发；工具续跑的空 claimed 批次不重复注入。
4. 去重身份使用 `book + uid`，不用本次命中的 `key`。
5. 角色卡文本经过 `sanitizeCardText` 后再进入严格插值的 prompt renderer。
6. 异常、超时、坏响应均 fail-open，并触发健康状态刷新。
7. 配置 schema、浏览器设置卡、`cordis.patch.yml` 与文档不能重新出现旧绑定键。

已知陷阱：

- `apply` 不得返回清理函数，否则 Cordis 会立即回收 settings registration。
- `module.exports = {...}` 后再写 `exports.x` 会写到另一个对象。
- 浏览器设置卡通过 `settingsScope` 访问 Host，需要保留 `connection` 与 `remote` 注入。
- `model` 是可选协议字段；只有宿主能提供可信当前模型标识时才透传，禁止猜值。
- 关键验证要运行真实测试/构建；文件存在、静态搜索或 OpenSpec checkbox 不等于生产链已生效。
