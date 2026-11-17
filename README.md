# @starry/dsh-plugin

Starry 的 DeepSeek Harness（DSH）宿主适配器。

它不会在 DSH 内保存角色卡或世界书绑定，也不会改写完整对话请求。DSH 只提交当前工作区上下文，Starry Gateway 根据默认 profile 与工作区路径绑定选择资源：

- `system-prompt/assemble`：取得角色卡文本并加入 `starry:character-card` section。
- `agent/pre-step`：提交本步新用户文本、已注入条目集合和可用预算；返回的世界书条目作为 `user/message` 会话事件持久化。
- 任意超时、网络错误、4xx/5xx 或监听器异常均 fail-open：本步不注入，但不阻断对话。
- 对话内容不离开本机；插件不读取或保存 LLM key。

协议基线见 [CONTRACT.md](./CONTRACT.md)。

## Binding authority

Starry Gateway 是唯一绑定权威：

1. 在 Starry 的“网关”页面配置默认 profile。
2. 可按工作区绝对路径配置项目绑定。
3. Gateway 对路径做统一规范化，并按路径段最长前缀选择绑定。
4. DSH 发送原始 `workspacePath`、可选 `workspaceId` 与宿主在本步 prompt assembly 捕获的可信 `model`，不发送角色卡或世界书 ID，也不猜默认模型或复用上一轮模型。

插件不再提供以下能力：

- session ID 绑定；
- 新会话默认角色卡/世界书；
- DSH 右键“绑定角色”菜单；
- `characterCardId`、`worldbookId`、`defaultCharacterCardId`、`defaultWorldbookIds` 配置键；
- 读取期迁移或兼容旧绑定设置。

通用 client 协议仍允许显式 `characterCardId/worldbookIds`，供非 DSH 调用方和独立服务测试使用；这不是 DSH 的绑定来源。


## Desktop storage policy

The desktop host needs a storage-policy fix to retain Starry login across restarts.
`node scripts/desktop-storage-policy.mjs --patch-file <output.patch>` verifies
the installed host and generates a patch for its packaging process. Only the
canonical Starry origin receives a persistent partition; lease ownership, the
guest sandbox and other workspaces keep their existing policy. The command
does not modify or re-sign the installed application. Policy tests do not
replace an Electron login and restart acceptance test.

## How it works

```text
DSH workspace/session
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

The browser settings card exposes `injectRatio`, `baseUrl`, and `apiKey`, plus connection health. DSH keeps third-party settings namespaces behind an allowlist; to expose the card on a local installation:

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
client/       browser settings/health card (React 18, required by the host bundle)
scripts/      settings allowlist, restart helper, static gate
```

Do not restore the old `llm/stream` rewrite path. DSH's request invariant requires model-visible content to be represented by its own session/system-prompt channels; the old rewrite path could appear to run while its rewritten arguments were discarded.
