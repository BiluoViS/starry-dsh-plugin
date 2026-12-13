# DSH 过渡豁免（Rust 单源）

日期：2026-12-13

## 结论

本轮不把 DSH 迁到 HTTP `/v1/injections:resolve` 或 C ABI。DSH 继续使用 `core-source.json` 中的 `starry_prompt_compiler` pin，但 pin 改为 `pre-rust-only` tag 的提交：

`67e8ae51deb9b422809c36b20a870dcce4917144`

该提交保留旧 Dart 包，因此当前 DSH 行为不变；主分支的纯 Rust 仓不再提供 Dart 源码。

## 为什么允许

- DSH 重做尚未开始，本轮不把“重做 DSH”作为 Rust 单源的前置条件。
- `pre-rust-only` tag 是冻结的只读历史，不随主分支演进；P6 删除主分支 Dart 包不影响它。
- 新 DSH 的接入方式（HTTP 或 C ABI）是独立产品决策，不影响编译器、注入服务和 app 的迁移。

## 退出条件

满足任一条件后删除本豁免：

1. 新 DSH 已改走注入服务 HTTP，并完成 E2E；或
2. 新 DSH 已直接使用 C ABI，并完成 E2E；或
3. DSH 明确退役，不再需要编译器。

在此之前，禁止删除 `pre-rust-only` tag，也禁止把主分支重新变成双产物仓库。
