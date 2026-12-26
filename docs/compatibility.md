# 平台与版本兼容范围

`agy2dsh` 支持 **DSH `0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4` 与 `0.3.0-rc.5`**（`engines.dsh: ^0.3.0-rc.2`）。以下按运行 DSH 的宿主判断，远程客户端的操作系统不决定宿主使用哪个 AGY 包。架构定位见[架构定位与职责边界](architecture-scope.md)。

## 当前支持范围

| 项目 | 范围 |
|---|---|
| DSH | 任意基于 DSH `0.3.0-rc.2` / `0.3.0-rc.3` / `0.3.0-rc.4` / `0.3.0-rc.5` 的 Web / Desktop / 自定义 profile。`engines.dsh` 与可选 peer 声明 `^0.3.0-rc.2`（实测 rc.2、rc.3、rc.4、rc.5） |
| 宿主 | Linux x64（glibc）、Windows x64、Android arm64/Termux。Node `^24.22.3` 或 `>=26.13.1`，使用宿主内置 `node:sqlite`、子进程、标准输入输出与本机回环通信 |
| AGY 运行环境 | 使用未经修改的官方 `agy`（优先手动指定路径 → 本机已有 `agy` → 托管拉取 Google 官方 manifest 最新正式版并做 SHA-512 校验）。不锁旧版本、不修改官方二进制、不禁用官方自动更新；Android/Termux arm64 使用 Google 官方 Android NDK arm64 构建 |
| 其他平台 | Linux musl、Linux ARM64、macOS、非 Termux Android 与手机 PRoot 不在自动兼容运行环境的支持范围内 |
| 客户端 | 沿用标准 DSH 协议，兼容 DSH Web、DSH Desktop、未修改上游 `ccch1mneyyy/dsh-Go` Remote 与 `ds-harness-remote` |

插件不维护固定的 AGY 历史副本，也不对官方二进制做任何修补：手动指定路径优先，其次使用本机已有 `agy`，仅在缺失时由托管目录拉取 Google 官方 manifest 最新正式版并通过 SHA-512 校验。绝不覆盖宿主已安装的 AGY。

Android/Termux 上的宿主运行时还需要 DSH 侧保留 Termux 补丁（文件锁 flock 与硬链接回退），这属于 DSH Termux 构建的职责，不是 `agy2dsh` 的补丁；本机 `dsh-termux@0.3.0-rc.3-termux.1` 已包含这些宿主补丁。

插件通过按模型 ID 隔离的冷启动先验默认表（Gemini 4 系列 `512k`、Claude 系列 `200k`、其余 `256k`）、`stateStore` 持久化实测 `localMaxContextTokens`、`90%` 安全余量以及官方步级钩子让 DSH 主动压缩优先触发。若仍漏网触发 AGY 原生自动检查点，按 `compactor.nativeCheckpointPolicy`（默认 `ask` 调用 `ctx.userQuestions.ask` 原生审批弹窗，无交互自动回退 `dsh-recompact`）处理。

本机 `agy` 升级到新版本时，首次启动会自动创建一个空 seed 会话执行 SQLite 契约自检（`assertImportSchema` + `verifyWorkspace`），测完立即清理空会话；通过后把版本记入 `AgyStateStore`，不适配则在启动期明确报错（`AGY_SQLITE_SCHEMA_INCOMPATIBLE` / `AGY_SQLITE_PROTOBUF_INCOMPATIBLE`）并提示同步插件。只有新建且可确认归属的空 seed 会被清理；不同 DSH profile 共享的 AGY 目录不再按文件年龄或 Agent 名猜测并删除孤儿库。

运行中若只有可选的 Token 用量字段不兼容（例如 AGY 1.6.0 的 `gen_metadata.data` 内字段 17），用量按未知处理；可安全采用的 ACP 实测用量仍可回退使用。历史边界、检查点和实际会话内容的解析继续严格校验。

## DSH 0.3.0 RC 的 Basic 压缩器

- **手动压缩**时，`/compact` 保留开头的系统消息和至少最后一个节点，选区边界也不能拆开工具调用与结果。`summary is not smaller than the shadowed content` 表示加上检查点格式后，摘要的估算 token 数不低于本次选中历史的估算值。DSH 会保留原历史。可以用原模型继续任务，等可压缩的历史增多再试。
- **摘要路由**默认优先沿用最近一次回答的模型。单独切换模型选择不会改写已记录的回答。显式设置的 `summarizationProvider` 和 `summarizationModel` 由压缩器处理。实测 AGY 1.6.1 的 ACP 会话没有提供逐请求的输出上限选项，不能依赖 Basic 的 `maxTokens` 限定 AGY 摘要长度。
- **自动压缩**在下一步开始前检查压力。界面的输入占用和压缩器的请求估价可以不同。使用实测用量时，后者包含未缓存输入、缓存读写和输出，推理已计入输出。缺少分步记录时，插件不会把多步工具调用的累计用量填入最后一步。
- 达到阈值后，工具结果裁剪可能已经释放了足够空间，保留近期历史后也可能没有安全选区。同模型自动压缩失败时，当前轮仍可能完成。排查时请对照 `compaction/start`、`compaction/summary` 和 `compaction/end` 的错误信息。

### 图文会话的估算

DSH 根据路由给每个历史节点定价，用于选择压缩范围、保留近期消息和检查摘要收益。即使整轮用量可用，也需要单独估算每个节点。压缩记录中的 `shadowedTokenCount` 是 DSH 的固定启发值，可能与比较摘要大小时使用的路由估价不同。

- 用户图、工具返回图和重复出现的同一张图逐次计价。已卸载的图片或纯文本模型收到 DSH 的文字占位，视觉成本为零。应保留的图片若读取失败，请求会报错。图片文件大小和 Base64 长度不用于计算视觉 token。
- 对未显式指定媒体分辨率的 Gemini 3/4，参考 [Google 的媒体分辨率说明](https://aistudio.google.com/docs/media-resolution)和原版 AGY 1.6.1 在 Hydrogen、Neon 上的本地历史估计，取每张约 1,120 token 与像素数除以 750 向上取整的较大值。DSH 历史按可重建的尺寸估算。该版 AGY 的实时用户输入会将长边限制到 2,000 像素，桥接层对实时请求单独计价，SQLite 重建和工具图片使用实际保留的尺寸。
- 旧版 Gemini 参考 [Google 的图像分块规则](https://aistudio.google.com/docs/tokens)，Claude 参考 [Anthropic 的视觉估算规则](https://platform.claude.com/docs/en/build-with-claude/vision#resolution-and-token-cost)。没有已知规则的图像路由暂用 Gemini 3/4 的估计，缺少有效尺寸时按每次 1,120 token 估算。模型、CLI 版本或媒体配置变化都可能影响精度。估算只用于上下文管理，不写入实际用量。

## DSH 插件生态兼容性

| 生态组件 | 兼容性说明 |
|---|---|
| 内置预设（Standard、PTC、Minimal、Creator 等） | 原样运行在 DSH 自身 `agent-loop` 上，选择 `antigravity-acp` 模型即可使用，不被 `agy2dsh` 覆写 |
| 第三方 Agent Loop 插件 | `agy2dsh` 不禁用 `agent-loop` 也不调用 `ctx.agents.setFactory`，可与任意第三方循环无缝协作 |
| 第三方工具插件 | 通过标准 `ctx.tools.register` 注册的工具（含 `deferLoading: true` 声明）经 MCP 通道完整透传，不替换用户的 `edit` 工具 |
| 第三方压缩器插件 | 默认不抢占第三方压缩器的模型选择；压缩后新 `messages` 由 `AgyBridgeHost` 通过 SQLite `VACUUM INTO` 自动重建续跑；选用 `antigravity-acp` 摘要时正常支持工具输出收缩与可选回退 |
| 历史预设（`agy-native`、`agy-optimized-*`、4 个修改版预设） | 已从当前工作树与包中移除，保留在本地仓库 Git 历史版本中。旧 profile 中残留的预设/编辑后端配置键会被安全忽略 |

## 历史与工具输出边界

- **工具输出落盘**：AGY 的 MCP 纯文本内联上限为 10 KiB（10,240 UTF-8 字节）。`<= 10 KiB` 纯文本工具结果热内联交付；`> 10 KiB` 自动落盘至私有临时目录并返回 `<= 10 KiB` 头部预览与路径，165 秒慢命令恢复后同样复用落盘预览，保持热 ACP 会话 0 重建；多模态图片结果走统一 SQLite 历史重建。
- **SQLite 重建分段**：重建使用独立 `VACUUM INTO` 副本，普通文本按 190,000 UTF-8 字节、工具结果按 48,000 字节的物理预算分段，支持多步消息、并行工具配对与图片。
- **进程权限与隔离**：支持 `--sandbox` / `--dangerously-skip-permissions` 与 Linux `bubblewrap`；`read-only` 必须显式启用外部隔离且有可用的 `bwrap`，否则拒绝启动。Android/Termux 通常没有 `bwrap`；DSH 工具仍由 DSH 的权限系统执行，不能将它视为 AGY 子进程的文件系统隔离。
