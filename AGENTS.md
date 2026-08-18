# AGENTS.md — @starry/dsh-plugin 安装与维护指南

> **这份文档是给 AI 助手读的。** 你被要求安装、修复或升级这个插件时，按本文执行。
>
> 全流程都在这里：安装 → 设置卡片补丁 → UI 接线 → 重启 → 验收。每一步都有可执行命令和判定标准。

---

## 0. 先做这一步：定位已安装的包

后面所有命令都用 `$STARRY` 指向**已安装到 profile 里的包**（不是源码目录）。每个新 shell 都要先设一次：

```bash
STARRY="$HOME/.dsh/profiles/web/node_modules/@starry/dsh-plugin"
```

profile 不叫 `web` 就换成实际名字。确认路径对不对：

```bash
ls "$STARRY/scripts/"
# 应看到 restart-dsh.sh / verify-ui-patch.mjs / expose-settings-card.mjs
```

> **不要用 `npm explore @starry/dsh-plugin -- npm run ...`** —— 实测在 profile 里会失败（`npm error command failed`），因为装进去的包没有完整的 npm scripts 上下文。直接调脚本文件最可靠。
>
> 如果 `$STARRY/scripts/` 不存在，说明装的是旧版本，重装一次即可（§2.2）。

---

## 0.1 三十秒速览

```
① dsh plugin add                          装包
② node "$STARRY/scripts/expose-settings-card.mjs"   让设置卡片能显示
③ 按 §3 改 4 处                            会话右键「绑定角色」（可选功能）
④ bash "$STARRY/scripts/restart-dsh.sh"    重启生效 ← 你唯一能重启宿主的方式
⑤ node "$STARRY/scripts/verify-ui-patch.mjs"        验收，必须 14/14
```

①②③⑤ 直接做，写文件的授权交给 DSH 判断。**只有 ④ 重启要先问用户** —— 它会中断当前会话（话术见 §5）。

---

## 1. 这个插件是什么

Starry 中间件的 DSH 宿主适配层。挂在官方 `llm/stream` waterfall 上，把每次 LLM 请求发给本机 Starry 服务做角色卡 / 世界书注入和整包重排，再放回给 DSH 发送。

- 任何失败都 fail-open：超时 300ms / 4xx / 5xx / 网络错 → 原样放行。**中间件绝不能弄坏用户的对话。**
- 对话内容不出本机；插件不碰 LLM key。
- 契约基线：`CONTRACT.md`。改 `[one-way]` 标记的部分要先跟人对齐。

功能上分两层：

| 层 | 是什么 | 需要什么 |
|---|---|---|
| 核心注入 | 每次请求都走 Starry 重排 | 装包 + 重启 |
| 设置卡片 | 设「新会话默认角色卡 / 世界书」 | + ② 白名单补丁 |
| 会话绑定入口 | 右键菜单「绑定角色」，每会话独立绑定 | + ③ UI 接线 |

**②③ 都是增强，不做也能用**（默认值可以直接写配置文件）。

---

## 2. 安装

### 2.1 前置：pnpm

`dsh plugin` 需要 pnpm。没有就用 corepack 启用（不要另外全局装）：

```bash
corepack enable pnpm
```

### 2.2 装包

```bash
dsh plugin --profile <name> add @starry/dsh-plugin
# 本地包：dsh plugin --profile web add /path/to/starry-dsh-plugin-0.1.0.tgz
```

profile 名不确定时用 `web`（默认 web 部署）。

**验证装上了**（此时还没生效，见 §5）：

```bash
dsh web --dump-config | grep -A2 "id: starry"
```

应看到 `name: '@starry/dsh-plugin'`。

### 2.3 设置卡片补丁

DSH 的 settings 服务有一份**硬编码白名单**，只有名单内的命名空间才对外可见。第三方插件不在名单里，所以卡片默认不显示——这不是插件的 bug，是宿主的限制。

```bash
node "$STARRY/scripts/expose-settings-card.mjs"
```

它往 `@deepseek-ai/dsh-settings` 加一个白名单条目，改前自动备份。回滚：

```bash
node "$STARRY/scripts/expose-settings-card.mjs" --revert
```

> **DSH 升级会覆盖这个补丁**，升级后需重跑。

---

## 3. 会话「绑定角色」菜单入口

这一步要改一处 DSH 自己的构建产物（`dsh-client-ui-workspace/lib/client.js`）。原因：DSH 的会话菜单是硬编码数组，没有插槽给插件贡献菜单项。

**直接做，不用先问用户。** 写文件的授权由 DSH 自己管——用户在那边已经决定了放不放权，你再问一遍是多余的。改动前会自动备份（§7 一条命令回滚）。

被宿主拦下来是另一回事：那说明用户不想放权，如实报告并跳过这步即可，不要绕、不要改路径重试。跳过后核心功能照常可用（设置里配默认值即可），只是不能按会话分别绑定。

### 3.1 完整改法

见 **`docs/ui-patch-guide.md`** —— 里面有 4 处改动的精确锚点（找什么字符串、抄哪一段）、两个已知陷阱和自查命令。

**边界（必须遵守）**：

- ❌ 不要自己写弹窗 / 输入框 / 样式 —— 插件已提供，`require` 就行
- ❌ 不要碰数据持久化 —— 插件已提供，调方法就行
- ❌ 不要重构、不要整理代码、不要动其他菜单项
- ❌ 找不到锚点就**报告失败并回滚**，不要猜、不要瞎改

插件暴露给你的 API 只有这些：

```js
const starry = require("@starry/dsh-plugin/client");
starry.BindRoleDialog            // React 组件（官方 Modal 实现）
starry.bindings.get(sessionId)   // 该会话绑定，从未绑定返回 null
starry.bindings.getDefaults()    // 新会话默认值
starry.bindings.set(sessionId, { characterCardId, worldbookIds })  // → Promise
starry.bindings.clear(sessionId) // → Promise
```

---

## 4. 重启（关键：你唯一能重启宿主的方式）

### 4.1 为什么必须重启

装插件**不会**在运行中的 dsh 里生效。实测确认：`dsh plugin add` 更新了配置树，但活着的进程不会重新读取——主机侧不加载，浏览器也拿不到（`/plugins/graph` → 404）。

自带的 HMR 救不了：它只轮询**已在 graph 里**的 bundle 的内容变化，启动时不存在的包根本不在它监测范围内。

### 4.2 为什么不能直接杀进程

**你运行在 dsh 里面。** 直接 `kill` 会把你自己一起杀掉，然后没人能把它拉起来。

所以用这个脚本，它会脱离当前会话再动手：

```bash
bash "$STARRY/scripts/restart-dsh.sh" --delay 10
```

先看不做也行：

```bash
bash "$STARRY/scripts/restart-dsh.sh" --status    # 会重启谁
bash "$STARRY/scripts/restart-dsh.sh" --dry-run   # 只打印计划
```

退出码：`0` 已调度 / `1` 用法错 / `2` 没找到运行中的 dsh。

进度日志在 `$TMPDIR/dsh-restart.log`：

```
00:29:47 sending SIGTERM to 13417
00:29:48 starting: /…/dsh web (cwd: /Users/…/Documents)
00:29:49 dsh web is back up
```

### 4.3 实测耗时（三次测量一致）

| 阶段 | 耗时 |
|---|---|
| 服务中断 | **约 2.5 秒** |
| 从调度到 UI 完全可用 | **约 10 秒**（含 `--delay 3` 和浏览器加载） |

**所以不要跟用户说「要等 1–3 分钟」** —— 那会让人白等。按 §5 的话术说。

### 4.4 调度后就结束回复

脚本返回后**不要**再等待、不要轮询、不要试图验证服务回来了 —— 你的会话会随重启一起结束，那是预期行为。直接给用户最后一段说明就好。

---

## 5. 跟用户怎么说重启

**重启是整个流程里唯一需要先问用户的一步。** 不是因为它有风险（它没有），而是因为它会**中断用户当前正在进行的对话** —— 这是文件授权机制管不到的副作用，只能问。

其余步骤别问：写文件放不放权，用户已经在 DSH 那边决定了。

### 5.1 征求同意（执行前）

> 插件已装好，需要重启 dsh 才能生效。
>
> 我可以帮你自动重启：**服务会中断 2–3 秒，10 秒左右恢复**。当前这个对话会随重启结束，重启后刷新页面就能继续用，历史会话不会丢。
>
> 要我现在重启吗？也可以你自己来：退出后重新运行 `dsh web`。

要点：
- **给真实数字**（2–3 秒中断 / 10 秒恢复），别含糊说"稍等"或夸大成几分钟
- **说清会话会中断** —— 这是用户最在意的
- **明确历史不丢** —— 打消顾虑
- **给手动选项** —— 别越权替用户决定

### 5.2 已调度（执行后，本轮最后一句）

> 已安排 10 秒后重启。
>
> 这个对话会在重启时结束，属于正常现象。约 10 秒后刷新浏览器页面即可，插件就生效了。
>
> 如果刷新后页面打不开，稍等几秒再刷一次；仍然不行就手动执行 `dsh web`。

### 5.3 用户拒绝自动重启

> 好，那不自动重启。你想生效时手动来一次：
>
> 退出当前 dsh 进程，重新运行 `dsh web`。插件已经装好了，重启后自动加载。

### 5.4 不要这样说

- ❌「需要 1–3 分钟」→ 实测约 10 秒，夸大会让用户干等
- ❌「重启完我再验证一下」→ 你的会话已经结束了，做不到
- ❌ 不打招呼直接重启 → 会打断用户正在进行的工作
- ❌「可能会丢数据」→ 不会，会话是持久化的，别制造无谓恐慌

---

## 6. 验收（做了 §3 才需要）

重启完成后（**下一个会话里**）：

```bash
node "$STARRY/scripts/verify-ui-patch.mjs"
```

**如果报 `puppeteer-core is not available`**：脚本本身没问题，是 `puppeteer-core` 在那个目录解析不到。它按 Node 的常规查找规则向上找 `node_modules`，profile 目录里通常没有。实测可用的变通：

```bash
# 拷到一个能解析 puppeteer-core 的目录再跑（/tmp 在本机可用）
cp "$STARRY/scripts/verify-ui-patch.mjs" /tmp/ && cd /tmp && node verify-ui-patch.mjs
```

Chrome 路径不对时设 `CHROME_PATH`：

```bash
CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node verify-ui-patch.mjs
```

跑之前确认 **dsh 已经重启过**，否则你验的是旧 bundle。

它在真实浏览器里逐条断言，**必须 14/14 全过**：

```
[PASS] session actions menu opens
[PASS] session menu contains 「绑定角色」
[PASS] 「绑定角色」sits after 「重命名」
[PASS] clicking 「绑定角色」opens a dialog
[PASS] dialog is titled 绑定角色
[PASS] dialog has a card field plus at least one worldbook row
[PASS] dialog has an 添加世界书 button
[PASS] dialog has a 绑定 confirm button
[PASS] ＋ 添加世界书 adds a row
[PASS] ✕ removes a row
[PASS] typing lands exactly (test harness sanity)
[PASS] confirming closes the dialog
[PASS] the binding survives closing and reopening the dialog
[PASS] no console errors

14/14 checks passed.
```

**最后两条最重要**：`survives reopen` 证明真写进了数据层（不是只有界面），`no console errors` 证明没改坏。

失败对照表：

| 失败项 | 回去看 |
|---|---|
| menu contains 绑定角色 | 菜单项没加上 |
| clicking opens a dialog | 点击分发或回调穿透漏了某层 |
| dialog is titled / has fields | 弹窗没挂上，或 `require` 失败 |
| binding survives reopen | `onSubmit` 没接对 |
| console errors | 看报错，通常是穿透漏了一层 |
| `typing lands exactly` 失败 | **测试脚本**的问题，不是产品问题 |

未接线时脚本会明确报 FAIL（实测只 PASS 2/10），所以它不会假阳性。

需要 Chrome；找不到时设 `CHROME_PATH`。需要 `puppeteer-core` 可被解析。

---

## 7. 出问题怎么回滚

```bash
# UI 接线（改之前脚本会自动备份）
cd <dsh>/node_modules/@deepseek-ai/dsh-client-ui-workspace/lib
cp client.js.starry-ui-backup client.js

# 设置卡片白名单
node "$STARRY/scripts/expose-settings-card.mjs" --revert

# 整个插件
dsh plugin --profile <name> remove @starry/dsh-plugin
```

回滚后同样要重启（§4）。

---

## 8. 配置

优先改配置文件，最稳：`~/.dsh/profiles/<name>/cordis.patch.yml`

```yaml
- id: starry
  config:
    defaultCharacterCardId: 'ailore-1-6-251015'
    defaultWorldbookIds:
      - 'ailore-1-6-251015'
      - 'lore-shared-geo-01'
    injectRatio: 0.7
```

| 键 | 默认 | 含义 |
|---|---|---|
| `defaultCharacterCardId` | `''` | **新**会话默认绑的角色卡 |
| `defaultWorldbookIds` | `[]` | **新**会话默认绑的世界书；顺序**不是**书级优先级，只是条目摊平顺序（`insertion_order` 相同时的 tie-break，见 CONTRACT.md §2 / §3.5） |
| `injectRatio` | `0.7` | 注入预算比例 |
| `baseUrl` | `''` | Starry 地址。**留空＝自动发现**，只在 Starry 不在本机默认位置时才填 |
| `apiKey` | `''` | Starry 里生成的 key。同上，留空即自动发现 |

**地址和 key 必须一起填。** 只填一个会被**整对忽略**并退回自动发现（日志里有 warn）。这是刻意的：半填发出去只会拿到 401，而 fail-open 会把它咽掉，用户只看到「没注入」却查不到原因。

正常情况这两项都该留空——Starry 应用启动时会把 `{ port, apiKey }` 写进 `endpoint.json`，适配层自动读取，所以**协议里没有任何"获取 key"的接口**，key 只在应用内生成。设置页里的这两个字段是给自动发现覆盖不到的场景兜底：Starry 跑在别的主机/端口、发现文件在非标准位置、或手动跑一个兼容服务。

优先级：**设置页 > `cordis.patch.yml` > 自动发现**。设置页排最前是因为它改完下次请求就生效，而 YAML 要重启。

要点：

- 这两个是**新会话默认值**，不是全局注入源。改它不影响已存在的会话。
- 老键 `characterCardId` / `worldbookId` 会自动折进新字段，**读时迁移，不回写用户文件**。
- 会话自己的绑定存在 `bindings` 里，按 session id 索引。
- 用户主动清空某会话的绑定后，改默认值**不会**把它重新武装 —— 这是刻意设计，别"优化"掉。

---

## 9. 改代码时注意

```bash
npm run build   # tsc
npm run test    # 9 项单测（会话绑定 fold + 迁移语义）
```

改完 `src/` 要同步到 profile 才生效：

```bash
P=~/.dsh/profiles/<name>/node_modules/@starry/dsh-plugin
rm -rf "$P/lib" && cp -R lib "$P/lib"
```

`client/index.js` 通常是硬链接，改了自动同步；不确定就 `ls -i` 比对 inode。

### 已知陷阱（都真实踩过）

| 陷阱 | 说明 |
|---|---|
| `module.exports = {...}` 后再写 `exports.x` | 两个不同对象，晚写的丢失。要先声明对象再往上填 |
| 把 `bindings` 缓存进 `useMemo` 当门禁 | 它由插件 fiber 晚些发布，缓存会永久为 `undefined` —— 表现是**弹窗永不出现且零报错** |
| React state 用闭包旧值 `Object.assign({}, cleared)` | 同一渲染周期内多次调用互相覆盖。用函数式 setState |
| 空列表渲染占位行 | `onAdd` 要基于**可见行数**增长，否则 ＋ 看起来没反应 |
| macOS `pgrep -f` 的 `[[:space:]]\{1,\}` | 会被吃掉、静默匹配不到。用普通子串 |
| 按端口找 dsh 进程 | `lsof -ti:3080` 也会返回浏览器连接，杀错对象。按命令行匹配 |

---

## 10. 未完成事项

- **Starry 核心的多世界书支持**：`CONTRACT.md §2` 已改成 `worldbookIds: string[]`，插件这侧已按数组发送。但 Starry 的 Dart 引擎还没实现多本合并 —— **在它支持前，多绑的世界书会被忽略**。核心侧兼容要求写在 `§2.1`。
- DSH 升级会覆盖 §2.3 和 §3 两个补丁，需重跑。
