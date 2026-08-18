# 会话「绑定角色」菜单入口 — UI 接线指南

> **这份文档是给 AI 读的。** 如果你是负责安装本插件的 AI 助手，请按此完成最后一步接线。
>
> 数据层、弹窗组件、验收脚本都已写好，你**只需要接 4 处线**，不需要写任何组件、样式或存储逻辑。

---

## 0. 你要做什么

在 DSH 的会话右键菜单里，「重命名」下方加一项「绑定角色」，点击后弹出本插件已提供的对话框。

```
重命名          ← 原生
绑定角色        ← 你要加的
分叉会话        ← 原生
归档会话        ← 原生
```

## 1. 为什么需要你改，而不是插件自己注册

DSH 的会话菜单是**硬编码数组**，没有插槽（slot）可供插件贡献菜单项 —— 全包检索确认过没有 `slots.declare` 之类的扩展点。同理，RPC 方法表也是主机侧硬编码的，插件加不了新方法。

所以这一步只能修改 DSH 自身的产物文件。这不是理想方案，但目前唯一可行。

## 2. 边界（重要）

**只改下面列出的 4 处。**

- ❌ 不要重构、不要整理代码、不要改其他菜单项
- ❌ 不要自己写弹窗、输入框、样式 —— 已经写好了，`require` 就行
- ❌ 不要碰数据持久化 —— 已经写好了，调方法就行
- ❌ 改不动就报告失败，**不要猜、不要瞎改**

## 3. 目标文件

```
<dsh 安装目录>/node_modules/@deepseek-ai/dsh-client-ui-workspace/lib/client.js
```

定位方式：

```bash
node -e "console.log(require('fs').realpathSync(require('child_process').execSync('which dsh').toString().trim()))"
```

从该路径向上找 `node_modules/@deepseek-ai/dsh-client-ui-workspace/lib/client.js`。

**改之前先备份**：

```bash
cp client.js client.js.starry-ui-backup
```

⚠️ 这是构建产物，不是源码。类名是构建期哈希（如 `YDXeBa_sessionRow`），行号会随版本漂移。**所以下面全部用「找这个字符串」定位，不要用行号。**

---

## 4. 四处改动

### 4.1 菜单项

**找**：`const sessionMenuItems = [`

它下面第一个条目是 `id: "rename"`。**在 rename 条目之后**插入一个同构条目：

```js
{
    id: "starryBindRole",
    label: "绑定角色",
    icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconUserOutline16, {})
},
```

> 图标用 `IconUserOutline16`（已确认存在于 primitives）。文案直接写中文字面量即可 —— 原生项走 `t(...)` i18n，但插件文案没有注册到 locale 表，硬编码是此处的正确做法。

### 4.2 点击分发

**找**：`if (id === "rename") onRename(node.id, row.title);`

在其**后面**加一行：

```js
if (id === "starryBindRole" && onStarryBindRole !== undefined) onStarryBindRole(node.id, row.title);
```

### 4.3 回调穿透（3 层）

`onStarryBindRole` 需要从根组件传到 `SessionNodeItem`。跟着**已有的 `onRename`** 走一遍即可。

实测确认的 5 个落点（rc.6）：

| # | 改什么 | 找这个字符串 | 怎么改 |
|---|---|---|---|
| 1 | `SessionNodeItem` 参数 | `function SessionNodeItem({ node, currentId, now, onOpen, onRename,` | `onRename,` 后加 `onStarryBindRole,` |
| 2 | `SessionTree` 参数 | `function SessionTree({ useSessions, startSession,` | `onSessionRename,` 后加 `onStarryBindRole,` |
| 3 | `FlatList` 参数 | `function FlatList({ useSessions, open, forkSession,` | `onSessionRename,` 后加 `onStarryBindRole,` |
| 4 | 传给行组件（**2 处**） | `onRename: onSessionRename,` | 后加一行 `onStarryBindRole: onStarryBindRole,` |
| 5 | 根组件传给两个列表（**2 处**） | `onSessionRename,`＋换行＋`onSessionArchive,` | 两者之间加 `onStarryBindRole,` |

> #4 和 #5 各有 2 处（树形列表和平铺列表各一套），**都要改**，漏一个就只有一种视图能用。
> 改完 `grep -c onStarryBindRole client.js` 应该是 **8**（3 个参数 + 2 处传参 + 2 处列表 + 1 处分发）。

### 4.4 挂载弹窗

在根组件（持有 `sessionRenameTarget` 等 state 的那个）里：

**第一步，加 state**。找 `const [sessionRenameTarget` 那一组 `useState`，在旁边加：

```js
const [starryBindTarget, setStarryBindTarget] = (0, react.useState)(null);
const starryPlugin = (0, react.useMemo)(() => {
    // Required lazily: the plugin's fiber must have run `apply` before
    // `bindings` is published, and a module-scope require would run too early.
    try { return require("@starry/dsh-plugin/client"); }
    catch { return null; }
}, []);
```

**第二步，加回调**。与 `onRename` 的传法一致，把这个函数作为 `onStarryBindRole` 传下去：

```js
const onStarryBindRole = (0, react.useCallback)((sessionId, currentTitle) => {
    setStarryBindTarget({ sessionId, currentTitle });
}, []);
```

**第三步，渲染弹窗**。找原生会话重命名的 `Modal`（搜 `open: sessionRenameTarget !== null`），在它**前面**加：

```js
starryPlugin !== null && starryPlugin.BindRoleDialog !== undefined && (0, react_jsx_runtime.jsx)(starryPlugin.BindRoleDialog, {
    open: starryBindTarget !== null,
    sessionTitle: starryBindTarget === null ? undefined : starryBindTarget.currentTitle,
    initial: starryBindTarget === null
        ? { characterCardId: "", worldbookIds: [] }
        : starryPlugin.bindings === undefined
            ? { characterCardId: "", worldbookIds: [] }
            : (starryPlugin.bindings.get(starryBindTarget.sessionId)
                ?? starryPlugin.bindings.getDefaults()),
    onClose: () => { setStarryBindTarget(null); },
    onSubmit: (binding) => starryPlugin.bindings === undefined
        ? Promise.reject(new Error("Starry 插件尚未就绪，请稍后重试。"))
        : starryPlugin.bindings.set(starryBindTarget.sessionId, binding),
}),
```

> `initial` 的回落顺序是有意的：会话已有绑定就显示它，从未绑定过则显示「新会话默认值」，这样用户第一次打开看到的就是会实际生效的值。

### ⚠️ 这里有个坑，实测踩过

**不要把 `starryPlugin.bindings` 缓存进 `useMemo`，也不要用它做渲染门禁。**

插件的 `bindings` 是它自己的 fiber 跑 `apply()` 时才挂上去的，**可能晚于 workspace 组件挂载**。如果你写成：

```js
// ❌ 错误：挂载时 bindings 还是 undefined，之后永远进不去
starryPlugin !== null && starryPlugin.bindings !== undefined && jsx(...)
```

结果是菜单项在、点击有反应、但**弹窗永远不出现，且控制台一个错都没有** —— 极难定位。

正确做法：门禁只看 `BindRoleDialog`（模块级导出，一定在），`bindings` 在**点击时**才读。上面的代码已经是正确写法，照抄即可。

---

## 5. 插件提供的 API（你只需要用这些）

```js
const starry = require("@starry/dsh-plugin/client");

starry.BindRoleDialog            // React 组件，官方 Modal 实现
starry.bindings.get(sessionId)   // 该会话的绑定，从未绑定返回 null
starry.bindings.getDefaults()    // 新会话默认值
starry.bindings.set(sessionId, { characterCardId, worldbookIds })  // → Promise
starry.bindings.clear(sessionId) // → Promise
```

`BindRoleDialog` 的 props：`open` / `initial` / `sessionTitle` / `onClose` / `onSubmit`。

弹窗内部已实现：角色卡输入、可增删的多行世界书、＋添加、✕移除、Enter 提交、中文输入法防误触、错误提示。**你不需要碰这些。**

---

## 6. 改完必须跑验收

**先重启 dsh**，否则改动不生效（客户端 bundle 在启动时装配）：

```bash
STARRY="$HOME/.dsh/profiles/web/node_modules/@starry/dsh-plugin"
bash "$STARRY/scripts/restart-dsh.sh" --delay 5
```

这个脚本会脱离当前会话、延迟若干秒后重启 dsh —— **如果你是运行在 dsh 里的 AI，这是你唯一能重启宿主的方式**（直接杀进程会连你自己一起杀掉）。进度写在 `$TMPDIR/dsh-restart.log`。

等 dsh 回来后跑验收：

```bash
node "$STARRY/scripts/verify-ui-patch.mjs"
```

它会在真实浏览器里逐条断言：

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
[PASS] confirming closes the dialog
[PASS] the binding survives closing and reopening the dialog
[PASS] no console errors
```

**全 PASS 才算完成。** 有 FAIL 就按它指的那一项回去改 —— 每条失败都对应上面某一处接线：

| 失败项 | 回去看 |
|---|---|
| menu contains 绑定角色 | §4.1 |
| clicking opens a dialog | §4.2 / §4.3（回调没穿到底） |
| dialog is titled / has fields | §4.4（弹窗没挂上或 require 失败） |
| binding survives reopen | §4.4 的 `onSubmit` |
| console errors | 看报错，通常是 §4.3 漏了某层 props |

未接线时脚本会明确报 FAIL（实测：只 PASS 2/10），所以它不会假阳性。

## 7. 出错怎么回滚

```bash
cp client.js.starry-ui-backup client.js
```

然后重启 `dsh web`。

## 8. 需要知道的两件事

1. **DSH 升级会覆盖这个改动**，需要重跑本指南。这是改产物文件的固有代价。
2. **这是可选增强**。不做这一步，插件的核心注入、设置卡片（默认角色卡 / 默认世界书）都照常工作，只是没有右键菜单入口 —— 用户可以改配置文件来设默认值。所以**如果你改不动，请如实报告并跳过，不要破坏已经能用的部分**。
