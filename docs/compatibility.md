# 平台与版本兼容范围

`agy2dsh` 支持 **DSH `0.3.0-rc.2` 与 `0.3.0-rc.3`**（`engines.dsh: ^0.3.0-rc.2`）。以下按运行 DSH 的宿主判断，远程客户端的操作系统不决定宿主使用哪个 AGY 包。架构定位见[架构定位与职责边界](architecture-scope.md)。

## 当前支持范围

| 项目 | 范围 |
|---|---|
| DSH | 任意基于 DSH `0.3.0-rc.2` / `0.3.0-rc.3` 的 Web / Desktop / 自定义 profile。`engines.dsh` 与可选 peer 声明 `^0.3.0-rc.2`（实测 rc.2、rc.3） |
| 宿主 | Linux x64（glibc）、Windows x64、Android arm64/Termux。Node `^24.22.3` 或 `>=26.13.1`，使用宿主内置 `node:sqlite`、子进程、标准输入输出与本机回环通信 |
| AGY 运行环境 | 固定 Google 原版 **1.5.28** 对应平台构建。Linux/Android 历史包为压缩包，使用系统 `tar` 提取；Windows 历史包为可执行文件。Android 使用官方 `android-arm/cli_android_arm64.tar.gz`（Android NDK arm64）构建 |
| 其他平台 | Linux musl、Linux ARM64、macOS、非 Termux Android 与手机 PRoot 不在自动兼容运行环境的支持范围内 |
| 客户端 | 沿用标准 DSH 协议，兼容 DSH Web、DSH Desktop、未修改上游 `ccch1mneyyy/dsh-Go` Remote 与 `ds-harness-remote` |

插件在 `$DSH_HOME/agy2dsh/runtime/1.5.28/<平台>/` 下分别管理 `original` 与可选 `dsh-guarded` 运行副本。首次准备优先复制匹配的本机原版；不匹配时从 Google 固定历史发行地址下载并核对 SHA-512，再校验原版及目标副本的 SHA-256 与版本。绝不覆盖宿主已安装的 AGY。

默认采用**低风险原版优先**（`compactor.interceptNativeAutoCheckpoint: false`）：新会话默认运行 `original` 中未修改的 AGY 1.5.28，完整保留原哈希与 Windows Google 数字签名；通过按模型 ID 隔离的冷启动先验默认表（Gemini 4 系列 `512k`、Claude 系列 `200k`、其余 `256k`）与 `stateStore` 持久化实测 `localMaxContextTokens`、原版模式 `90%` 安全余量以及官方步级钩子让 DSH 主动压缩优先触发。若原版模式下仍漏网触发 AGY 原生自动检查点，按 `compactor.nativeCheckpointPolicy`（默认 `ask` 调用 `ctx.userQuestions.ask` 原生审批弹窗，无交互自动回退 `dsh-recompact`）处理。

「强制硬阻断 AGY 自动检查点（`dsh-guarded`）」（`compactor.interceptNativeAutoCheckpoint: true`）保留为可选高级开关。**Windows 上修改后的 `dsh-guarded` 副本不再具有有效的 Google 原始数字签名。** 详见[插件设置与宿主操作](host-actions.md)。

Android/Termux arm64 目前只支持原版 `original` 运行副本；`dsh-guarded` 二进制补丁仅针对已验证的 x64 构建实现，在 ARM64 上开启会返回 `AGY_GUARDED_UNSUPPORTED`。请保持 `compactor.interceptNativeAutoCheckpoint: false`。

## DSH 插件生态兼容性

| 生态组件 | 兼容性说明 |
|---|---|
| 内置预设（Standard、PTC、Minimal、Creator 等） | 原样运行在 DSH 自身 `agent-loop` 上，选择 `antigravity-acp` 模型即可使用，不被 `agy2dsh` 覆写 |
| 第三方 Agent Loop 插件 | `agy2dsh` 不禁用 `agent-loop` 也不调用 `ctx.agents.setFactory`，可与任意第三方循环无缝协作 |
| 第三方工具插件 | 通过标准 `ctx.tools.register` 注册的工具（含 `deferLoading: true` 声明）经 MCP 通道完整透传，不替换用户的 `edit` 工具 |
| 第三方压缩器插件 | 默认不抢占第三方压缩器的模型选择；压缩后新 `messages` 由 `AgyBridgeHost` 通过 SQLite `VACUUM INTO` 自动重建续跑；选用 `antigravity-acp` 摘要时正常支持工具输出收缩与可选回退 |
| 历史预设（`agy-native`、`agy-optimized-*`、4 个修改版预设） | 已从当前工作树与包中移除，保留在本地仓库 Git 历史版本中。旧 profile 中残留的预设/编辑后端配置键会被安全忽略 |

## 历史与工具输出边界

- **工具输出落盘**：AGY 1.5.28 的 MCP 纯文本内联上限为 10 KiB（10,240 UTF-8 字节）。`<= 10 KiB` 纯文本工具结果热内联交付；`> 10 KiB` 自动落盘至私有临时目录并返回 `<= 10 KiB` 头部预览与路径，保持热 ACP 会话 0 重建；多模态图片结果走统一 SQLite 历史重建。
- **SQLite 重建分段**：重建使用独立 `VACUUM INTO` 副本，普通文本按 190,000 UTF-8 字节、工具结果按 48,000 字节的物理预算分段，支持多步消息、并行工具配对与图片。
- **进程权限与隔离**：支持 `--sandbox` / `--dangerously-skip-permissions` 与 Linux `bubblewrap`；`read-only` 缺少可用 `bwrap` 时拒绝启动。Android/Termux 默认没有 `bwrap`，`workspace-write` 使用 AGY 原生 `--sandbox`，`read-only` 预设不可用。
