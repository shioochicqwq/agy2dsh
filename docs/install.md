# 安装、升级与卸载

`agy2dsh` 是面向 **DSH `0.3.0-rc.2` / `0.3.0-rc.3` / `0.3.0-rc.4` / `0.3.0-rc.5` / `0.4.0-alpha.1`（预览）** 的纯 Antigravity ACP 模型提供商插件（零内置预设、不劫持 `agent-loop`）。兼容运行环境支持 **Linux x64（glibc）、Windows x64 与 Android arm64/Termux**。使用远程客户端时，请在运行 DSH 的宿主安装。架构边界见[架构定位与职责边界](architecture-scope.md)，平台与版本范围见[兼容说明](compatibility.md)。

## 安装

1. 使用运行 DSH 的同一用户，在宿主终端运行 `agy acp --login`，并在本机浏览器中按 Google 提示完成授权。已登录可跳过。

   如果 Windows PowerShell 找不到 `agy`，可直接从官方默认安装位置启动登录，无需修改 PATH：

   ```powershell
   & "$env:LOCALAPPDATA\agy\bin\agy.exe" acp --login
   ```

   如果自定义了安装位置，请将引号内的路径替换为 `agy.exe` 的实际绝对路径。

2. 从 [GitHub Releases](https://github.com/shioochicqwq/agy2dsh/releases) 下载对应版本的安装产物 `agy2dsh-<version>.tgz`，并在 DSH 中安装启用：

   - **DSH Web / CLI**：

     ```sh
     curl -fLO https://github.com/shioochicqwq/agy2dsh/releases/download/v0.5.0-alpha.1/agy2dsh-0.5.0-alpha.1.tgz
     dsh plugin --profile web add ./agy2dsh-0.5.0-alpha.1.tgz
     ```

   - **DSH Desktop**：将 `agy2dsh-<version>.tgz` 解压到固定目录（如 `tar -xzf agy2dsh-<version>.tgz` 得到 `package/`），在 **插件 → 添加插件 → 安装第三方插件** 填入解压后目录的绝对路径并点击 **立即启用**。本地目录会以链接方式被宿主引用，请保留在固定位置。

   - **开发 / 调试时使用**：

     ```sh
     git clone https://github.com/shioochicqwq/agy2dsh.git
     cd agy2dsh
     npm install
     dsh plugin --profile web add "$(pwd)"
     ```

3. 打开 **插件 → 已安装 → AGY2DSH**。「宿主 CLI」会直接显示当前官方 `agy` 版本、来源与 SQLite 兼容自检状态。插件按「手动指定路径 → 本机已有 `agy` → 托管拉取 Google 官方 manifest 最新正式版并做 SHA-512 校验」解析，不锁旧版、不修改官方二进制、不禁用官方自动更新；本机 `agy` 升级后首次启动会自动用空 seed 会话执行 SQLite 契约自检并在完成后立即清理，不适配时明确报错提醒同步。Android/Termux arm64 使用官方 Android NDK arm64 构建。无需降级日常使用的 AGY，也无需配置可执行文件、MCP 服务或全局钩子。

## 第一次使用

- 只使用 AGY 时无需另外配置非 AGY 模型或 API Key。插件会注册 `Antigravity (ACP)` 提供商、发现模型并按官方路径解析 `agy`；默认摘要可沿用同一个 AGY 模型。
- 直接使用你喜欢的任意 DSH 内置预设（如 Standard、PTC、Minimal、Creator）或任意第三方预设、第三方 Agent Loop、第三方工具与第三方压缩器，在模型选择器中选中 **Antigravity (ACP)** 下的模型即可开始。
- DSH 会保留既有的全局默认模型，首次使用时手动选择一次 AGY 模型是正常的。选择额外非 AGY 模型仅用于跨提供商切换或可选的压缩回退。
- 出站经过 `antigravity-acp` 时，插件按需替换精确匹配的 DSH 默认身份并剥离与 AGY 上游路由不兼容的 Web 开发上下文（如 `harness-dev-context`），不会影响非 AGY 模型或其他插件。
- 始终直接运行未修改的官方 `agy`；插件结合按模型先验表、SQLite 实测持久化、90% 安全余量与官方步级钩子让 DSH 主动压缩抢先触发，并在漏网触发 AGY 原生自动检查点时按 `compactor.nativeCheckpointPolicy`（默认经 DSH 原生审批弹窗二选一，非交互自动回退 DSH 重新压缩）处理。

## 遇到问题

| 现象 | 处理方式 |
|---|---|
| 显示未安装、未登录或登录过期 | 确认 AGY 在运行 DSH 的用户环境中可用，完成官方登录后刷新宿主状态 |
| 官方 `agy` 解析或 SQLite 自检失败 | 检查手动配置的 `agy` 路径、本机登录状态、Google 存储访问与磁盘空间；若提示 `AGY_SQLITE_SCHEMA_INCOMPATIBLE` 或 `AGY_SQLITE_PROTOBUF_INCOMPATIBLE`，说明本机 `agy` 版本与当前插件 SQLite 契约不适配，请记录错误中的版本、DDL 哈希与差异字段并同步更新插件 |
| 未看到 AGY 模型 | 确认插件已在当前 profile 启用且 DSH 版本满足 `^0.3.0-rc.2` 或 `0.4.0-alpha.1`。AGY 模型位于模型选择器的 **Antigravity (ACP)** 分组下 |
| 历史版本（如 `agy-native`）的旧会话 | 历史 5 个预设保留在本地仓库 Git 历史版本（`v0.3.3` 及更早提交）中；当前纯 Provider 版本不再内置预设。如需继续本地 AGY CLI 对话，可通过设置页「导入原生 AGY 会话」以纯只读方式导入到当前默认 DSH 预设 |
| 超限、摘要失败或会话恢复失败 | 参照[设置与恢复说明](host-actions.md)，保留原会话和状态目录 |

## 升级、回退与卸载

在同一宿主、同一用户和同一 profile 操作。升级前保留上一个包，待相关进程退出、写入停稳后，同时为 profile 目录与状态库 `$DSH_HOME/agy2dsh/sessions.json.sqlite` 保留同一时点的一致快照。用插件管理器更新插件包；若需跨状态库 schema 版本回退，必须连同状态库快照一起恢复。历史 JSON 只作为迁移来源，无法恢复迁移之后的写入。

卸载前将默认模型改为卸载后仍可用的选项。在插件页移除插件，或在 Web CLI 使用以下命令：

```sh
dsh plugin --profile web remove agy2dsh
```

卸载保留 DSH 会话、`$DSH_HOME/agy2dsh` 下的状态与绑定记录，以及 AGY 数据目录。若宿主提示遗留的 `agy2dsh` 设置行找不到对应插件，先确认卸载已生效，备份后仅清理属于本插件的配置。不要整目录删除登录或会话数据。
