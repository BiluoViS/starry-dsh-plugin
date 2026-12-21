<p align="center">
  <img src=".github/assets/starry-logo.png" alt="Starry logo" width="120" height="120">
</p>
<h1 align="center">Starry for DeepSeek Harness</h1>
<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

Pair the local library in the plugin authorization screen. Match the registration ID in the DSH character picker with the entry in Starry's device settings. The library owner enables reference maintenance and, for automatic installation, authorizes installation for the same signed-in account. Installation permission lasts only for the current Host process and account session.

In the official Starry panel, select a character in Square or My Library, click **Open in DSH**, and confirm once. Starry acquires and installs the edition as needed, then opens the conversation without sending a message. You can also select an installed character and workspace in the sidebar and check the full `edition_id` from the CLI. Enter pairing credentials only in the authorization screen.

The Starry plugin lets [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) start a chat from a character version installed in a paired local library. It loads the character’s settings, matches worldbook entries, and makes the character’s linked Skills available in the chat. Use the [Starry](https://dustarry.com) panel to browse and save resources.

Role Skills can supply hosted additions separately from their standalone character core. Conditional references stay closed until a trusted host unlock provider is available.

## Install

To build the package from source, use Git and Node.js 22 or later. Clone this repository and build the TypeScript sources; no Dart toolchain is involved. Installed roles use the paired Workspace Host. Full previews and live turns use its Rust compiler. You can edit and save settings offline.

Build the package:

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm pack
```

On a machine with Harness installed, substitute the absolute path to the generated `.tgz` file:

```sh
dsh plugin --profile web add "/path/to/starry-dsh-plugin-VERSION.tgz"
```

Restart Harness. The packaged plugin runs without a Dart toolchain. Snapshot resolution asks the running Starry service, so local character chats need that service available. You can still sign in to Starry in the sidebar to browse and save resources. Local character chats use the separate pairing flow below.

## Use a local character without opening Starry Web

On macOS/Linux, use compatible releases of the [Starry CLI](https://github.com/BiluoViS/starry-cli) and the complete Workspace Host distribution. You can reuse an existing compatible library or set up a new one from the terminal, without the Starry desktop app or a cloud account.

1. Install with `starry-cli device host-install --package ABS_COMPLETE_PACKAGE --programs-sha256 TRUSTED_MANIFEST_DIGEST`. Run `starry-cli device host-start --workspace ABS_PRIVATE_LIBRARY` to start or reuse the Host. For a new library, add `--create` under a protected parent. Use `device host-discover --workspace ABS_PRIVATE_LIBRARY` to confirm the selected library.
2. The library owner issues an invitation without stopping the Host: `starry-cli device local-reader-invite --workspace-root ABS_PRIVATE_LIBRARY --credential-file ABS_ADMIN_FILE --output ABS_NEW_INVITATION`. The [CLI guide](https://github.com/BiluoViS/starry-cli/blob/main/README.md#terminal-only-workspace-host-no-cloud-account) covers initial administrator pairing and how to import and freeze a local character. A regular writer credential cannot issue invitations.
3. In the current Harness profile's authorization screen, choose the Starry local character library (`Starry 本机角色库`) and its read-only Workspace pairing option. Paste the invitation's `connection` object in the first field, then paste only the `ticket` value in the secret field. Do not send the whole invitation or enter an administrator credential. The ticket works once; ask the library owner for a fresh one if access is revoked or the ticket expires.
4. Use “从本机角色新建会话” to start from an installed version. For an existing chat, use Conversation Settings → Character Version (“对话配置 → 角色版本”). The chat history stays in place. If the first selection asks for permission to protect the chosen version, the library owner can approve the indicated registration with `device local-reference-authority --workspace-root ABS_PRIVATE_LIBRARY --credential-file ABS_ADMIN_FILE --client-id REGISTRATION_ID --enabled=true`. This only lets that registration protect the versions its own sessions use.

After a service restart, keep the same library and registration; the plugin can find the Host again if its port changes. If the Host is unavailable, check and start that same library in the CLI. Reading an installed version needs neither Starry Web nor the author's source. Model and tool connectivity requirements are unchanged.

If a character cannot run, use “检查当前版本” (Check current version) in Conversation Settings → Character Version. If the edition is incomplete or damaged, the library administrator can run `device backup-repair` in the original library with the matching backup. The check does not change selection, edit the chat, or send anything to a model.

## Development

Build and test with Node.js only:

```sh
npm run build
npm test
```

The test suite does not set `STARRY_TEST_DART` and does not compile or execute Dart. Snapshot resolution is covered through a local `/v1/core` fixture; the real resolver belongs to the injection service. Set `STARRY_TEST_DART` and `STARRY_SERVICE_DIR` only when you intentionally want the optional end-to-end run against a locally checked-out service.

`npm pack` checks the pinned CLI release for the current platform in a temporary install directory.

## License

The plugin is licensed under [Apache 2.0](LICENSE). Bundled third-party components follow the notices included in the package.
