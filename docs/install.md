# 安装、升级与卸载

`agy2dsh 0.3.3` 适配 DSH `0.3.0-rc.2` 的 Web profile 和保留四个原生编码预设的派生环境。兼容运行环境支持 **Linux x64（glibc）和 Windows x64**。使用远程客户端时，请在运行 DSH 的宿主安装。各客户端的范围见[兼容说明](compatibility.md)。

## 安装

1. 使用运行 DSH 的同一用户，在宿主终端运行 `agy acp --login`，并在本机浏览器中按 Google 提示完成授权。已登录可跳过。

   如果 Windows PowerShell 找不到 `agy`，可直接从官方默认安装位置启动登录，无需修改 PATH。

   ```powershell
   & "$env:LOCALAPPDATA\agy\bin\agy.exe" acp --login
   ```

   如果自定义了安装位置，请将引号内的路径替换为 `agy.exe` 的实际绝对路径。

2. 从 [GitHub Releases](https://github.com/shioochicqwq/agy2dsh/releases) 下载对应版本的安装产物 `agy2dsh-<version>.tgz`（例如 `agy2dsh-0.3.3.tgz`），并在 DSH 中安装启用：

   - **DSH Web / CLI**：

     ```sh
     curl -fLO https://github.com/shioochicqwq/agy2dsh/releases/download/v0.3.3/agy2dsh-0.3.3.tgz
     dsh plugin --profile web add ./agy2dsh-0.3.3.tgz
     ```

   - **DSH Desktop**：将 `agy2dsh-0.3.3.tgz` 解压到固定目录（如 `tar -xzf agy2dsh-0.3.3.tgz` 得到 `package/`），在 **插件 → 添加插件 → 安装第三方插件** 填入解压后目录的绝对路径并点击 **立即启用**。本地目录会以链接方式被宿主引用，请保留在固定位置。

   - **开发 / 调试时使用**：

     ```sh
     git clone https://github.com/shioochicqwq/agy2dsh.git
     cd agy2dsh
     npm install
     dsh plugin --profile web add "$(pwd)"
     ```

3. 打开 **插件 → 已安装 → AGY2DSH**。兼容运行环境准备完成后，「宿主 CLI」会显示 `1.5.28 (agy2dsh)`。首次发现已安装的版本不匹配时，宿主会从 Google 自动下载对应历史包并校验。无需降级日常使用的 AGY，也无需配置可执行文件、摘要模型、MCP 服务或全局钩子。

## 第一次使用

- 只使用 AGY 时无需另外配置非 AGY 模型或 API Key。插件会注册 `Antigravity (ACP)` 提供商、发现模型并自动准备运行副本；默认压缩摘要可沿用同一个 AGY 模型。
- 新建会话并选择预设：习惯 AGY 工具时用 **AGY Native**；需要 DSH 工具时用 **Standard、PTC、Minimal、Creator** 或相应的第三方预设。使用 AGY Native 前，请在 DSH 的 **设置 → Agent 预设** 中将它设为 **新任务默认**，然后新建会话。DSH rc.2 只会为新建会话选择 Agent 实现，已创建的空白会话不能就地切换到 AGY Native；直接改选时插件会提示先设默认并新建。
- 在模型选择器中选择 **Antigravity (ACP)** 下的模型即可开始。DSH 会保留既有的全局默认模型，首次使用时手动选择一次 AGY 模型是正常的。选择额外模型只用于跨提供商切换或可选的压缩回退；没有非 AGY 模型时不会产生非 AGY 默认回退，按既有错误处理，不影响正常 AGY-only 首用。Web 关闭编码工具时，PTC 和 Minimal 会按宿主规则隐藏。
- **AGY Native** 保留 AGY 的原生身份，不会附加 DSH 默认的 coding-agent persona；DSH 原生预设通过 AGY 模型运行时替换精确匹配的 DSH 默认身份。组合包会禁用与 AGY 上游路由不兼容的 Web 开发上下文。
- 默认采用低风险原版优先（`compactor.interceptNativeAutoCheckpoint: false`），直接运行未修改的原版 AGY 1.5.28，保留原始哈希与 Windows 数字签名；插件通过按模型先验表与 SQLite 实测持久化、90% 安全余量和官方钩子让 DSH 主动压缩抢先触发，并在漏网触发 AGY 原生自动检查点时按 `compactor.nativeCheckpointPolicy`（默认经 DSH 原生审批窗口二选一，非交互自动回退 DSH 重新压缩）处理。如需强制硬阻断，可在设置页开启可选开关「强制硬阻断 AGY 自动检查点（`dsh-guarded`）」（开启后 Windows 修改副本的原始数字签名会失效，已安装的原版不受影响）。

## 遇到问题

| 现象 | 处理方式 |
|---|---|
| 显示未安装、未登录或登录过期 | 确认 AGY 在运行 DSH 的用户环境中可用，完成官方登录后刷新宿主状态 |
| 兼容运行环境准备失败 | 下载失败时，检查宿主能否访问 Google 存储、磁盘空间是否充足，以及 Linux 上的 `tar` 是否可用。启动失败时，检查目录执行权限和系统应用策略。请保留原有校验值 |
| 未看到预设或模型 | 确认组合包已在当前 profile 启用，宿主版本匹配。AGY 模型位于模型选择器中。Preview 和 E2 只能从已有会话打开 |
| 超限、摘要失败或会话恢复失败 | 参照[压缩与恢复说明](host-actions.md)，保留原会话和状态目录 |

## 升级、回退与卸载

在同一宿主、同一用户和同一 profile 操作。升级前保留上一个包，待相关进程退出、写入停稳后，为绑定库、DSH 会话、附件及依赖的原生历史保留同一时点的一致快照。用插件管理器更新组合包。旧会话仍按原 ID 恢复，不必改写既有记录或默认值。跨状态库版本回退时先另存升级后的数据，再恢复与旧包对应的一致快照。历史 JSON 只作为迁移来源，无法恢复迁移之后的写入。

卸载前将默认预设和模型改为卸载后仍可用的选项。在插件页移除组合包，或在 Web CLI 使用以下命令。

```sh
dsh plugin --profile web remove agy2dsh
```

卸载保留 DSH 会话、`$DSH_HOME/agy2dsh` 下的运行副本和绑定记录，以及 AGY 数据目录。依赖本插件的旧会话需要重新安装兼容版本才能继续。若宿主提示遗留的 `agy2dsh` 设置行找不到对应插件，先确认卸载已生效，备份后仅清理属于本插件的配置。不要整目录删除登录或会话数据。
