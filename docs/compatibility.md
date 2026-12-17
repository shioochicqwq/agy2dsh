# 平台与版本兼容范围

`agy2dsh 0.3.2` 仅适配 **DSH `0.3.0-rc.2`**。以下按运行 DSH 的宿主判断。远程客户端的操作系统不决定宿主使用哪个 AGY 包。

## 当前支持范围

| 项目 | 范围 |
|---|---|
| DSH | Web profile、保留四个上游编码预设的派生组合，以及官方 Desktop `0.3.0-rc.2` 的隔离 profile。`engines.dsh` 与可选 peer 精确匹配 `0.3.0-rc.2`。其他 Desktop 版本需先看应用内置的 DSH 版本 |
| 宿主 | Linux x64（glibc）、Windows x64。Node `^24.22.3` 或 `>=26.13.1`，使用宿主提供的 `node:sqlite`、子进程、标准输入输出和本机回环通信 |
| AGY 运行环境 | 固定 Google 原版 **1.5.28** 对应平台构建。Linux 历史包为压缩包，使用系统 `tar` 提取。Windows 历史包为可执行文件 |
| 其他平台 | Linux musl、ARM64、macOS、Android、Termux 与手机 PRoot 不在自动兼容运行环境的支持范围内。其他版本的 AGY 可以留在系统中使用 |
| 客户端 | 本插件沿用 DSH 协议。Web、Desktop、[DSH Go Remote](research/dsh-go-remote.md) 和 [Go Local](research/dsh-go-local.md) 各有独立的界面与验收范围。RCM 还受其桥接和服务端目录策略约束 |

插件在 `$DSH_HOME/agy2dsh/runtime/1.5.28/<平台>/` 下分别管理 `dsh-guarded` 和 `original` 运行副本。旧 `dsh` 缓存不覆盖。已校验的缓存可复用。首次准备优先复制匹配的本机原版。已安装的构建不匹配时，从 Google 固定的历史发行地址下载并核对 SHA-512，再校验原版及目标副本的 SHA-256 和版本。遇到不支持的平台、校验失败或无法执行时会报错，不会覆盖现有 AGY。

插件默认采用**低风险原版优先**（`compactor.interceptNativeAutoCheckpoint: false`）：新会话默认运行 `original` 中未修改的 AGY 1.5.28，完整保留原哈希与 Windows Google 数字签名；通过按模型 ID 隔离的冷启动先验默认表（Gemini 4 系列 `512k`、Claude 系列 `200k`、其余 `256k`）与 `stateStore` 持久化实测 `localMaxContextTokens`、原版模式 `90%` 安全余量（headroom）以及合法官方 `PreInvocation` / `PostToolUse` 钩子，使 DSH 主动压缩优先于 AGY 原生自动检查点触发。若原版模式下仍漏网触发 AGY 原生自动检查点，按 `compactor.nativeCheckpointPolicy` 处理（默认 `ask` 调用 DSH 原生审批窗口固定二选一，无交互前端自动回退 `dsh-recompact`；亦可选 `dsh-recompact` 或 `keep-agy`）。

「强制硬阻断 AGY 自动检查点（`dsh-guarded`）」（`compactor.interceptNativeAutoCheckpoint: true`）保留为可选高级开关。开启后新会话运行 `dsh-guarded` 副本，关闭自动检查点并在发送前拒绝未经检查点授权的前缀裁剪；旧的自定义路径和哈希需要清除或更新为[已核验的副本](retention-20261215.md)。**Windows 上修改后的 `dsh-guarded` 副本不再具有有效的 Google 原始数字签名。** 两种模式均保留 DSH 压缩能力。详见[设置与恢复](host-actions.md)。

## 预设与第三方接入

| 入口 | 新建和恢复 | 工具与权限 |
|---|---|---|
| AGY Native（`agy-native`） | 正式可用。可在 AGY 与 DSH 已注册的模型间切换 | AGY 原生工具。DSH 处理实际收到的 ACP 权限请求和当前会话的 Markdown 交付物 |
| Standard、PTC、Minimal、Creator（`standard`、`ptc`、`minimal`、`cordis`） | 正式可用。选 `antigravity-acp` 即接入 AGY 推理 | DSH 执行循环和工具。PTC 保留 `run_code`，Minimal 保留持久 shell 与图片读取，Creator 保留自定义 DSH 的工具 |
| 第三方预设、工具和压缩器 | 按标准 DSH 接口接入，保留预设的默认模型和作用域 | 工具由 DSH 注册、执行和审批。已有压缩器时不叠加默认引擎 |
| `agy-optimized-preview`、`agy-optimized-e2` | **仅恢复旧会话**。从新建列表移除，显式新建或切换到这两项也会被拒绝。旧默认值读取为 `agy-native` | 保留原 ID 和历史执行方式。E2 维持冻结行为 |
| `agy-dsh-standard`、`agy-dsh-ptc`、`agy-dsh-minimal`、`agy-dsh-cordis` | 旧会话按原 ID 恢复。新建目录使用对应的 DSH 原生 ID，旧默认值按对应原生 ID 读取 | 沿用对应的 DSH 预设 |

宿主维护自己的 Chat 预设和编码工具开关。关闭编码工具时，Web 可隐藏 PTC、Minimal。旧默认值映射不改写已有会话和持久配置。独立的旧 Remote 私有会话库不自动导入 DSH 时间线。

- **第三方工具**　通过 `ctx.tools.register` 注册并在预设中启用。Standard、PTC、Creator 的 Pi `edit` 每次最多 32 处修改，冲突时整批拒绝。若第三方插件注册同名工具，可在设置中选择「第三方 edit」。依赖特定厂商 HTTP 请求、私有协议字段或直接将 DSH 工具注入 AGY 原生循环的扩展没有通用兼容保证。
- **权限和附件**　AGY Native 的原生操作受 AGY 和宿主进程约束。只读启动要求已配置且可用的 Linux bubblewrap，缺少隔离时拒绝启动。图片需要模型支持且附件可读。计划预览不会自动授权工具执行。
- **历史与工具输出**　经 AGY 1.5.28 实测与反汇编确认，`McpToolConfig.MaxOutputBytes = 0x2800`（10240 纯文本 UTF-8 字节）。DSH 推理桥对 `<= 10 KiB` 纯文本工具结果热内联交付；`> 10 KiB` 纯文本工具结果落盘至私有临时目录并返回 `<= 10 KiB` 头部预览与 `read`/`grep` 定位路径，保持热 ACP 会话 0 重建；多模态图片结果走统一 SQLite 历史重建。重建时使用独立 SQLite 副本，保留多步消息、并行工具配对及图片；普通文本按 190,000 个 UTF-8 字节、工具结果按 48,000 字节的物理预算分段。模型窗口、工具裁剪和摘要保留范围另计。见[本次验收](audit-20261215.md)和[已发布版本的历史证据](research/native-host-services-audit.md)。

## 历史验证记录

以下记录按当时版本保留，范围限于所列样本。旧版界面、缺少登录或配额等现象不作为当前版本的安装条件或部署结论。

| 时间与环境 | 当时的观察 |
|---|---|
| 2026-12-14，Linux x64，Node 24.22.3，DSH rc.2，插件 0.2.2 | 隔离 Web 完成安装、预设恢复、第三方扩展、设置读写和卸载。Chromium 检查了桌面与窄屏设置页。另有原版 AGY 1.5.28 的本地回环和独立联网验收，见[研究记录](research/native-host-services-audit.md) |
| 2026-12-13，DSH rc.1，CLI/Web | Linux x64 和 Windows x64 验证过临时 Web、第三方工具、压缩、恢复与卸载。此前两端 1.5.30 的空目录探测完成握手，`session/new` 返回 `agy-auth-required`。握手本身不能验证登录后的推理和 SQLite 格式 |
| 旧版 CLI 与移动端调查 | 当时默认 `headless`、`sdk`、`sdk-minimal`、`acp` 组合缺少四个 Web 预设。Go Remote 研究覆盖客户端资料、旧 Remote 转发及 `session/modelCatalog` 迁往 `models/catalog` 的差异。Go Local 调查基于 Ubuntu/PRoot 预检 |

### Windows Desktop

2026-12-16，dj-pc 的官方 Desktop `0.3.0.0`（文件版本 `0.3.0-rc.2`，内置 Node `24.22.3`、Chrome 152）通过隔离 `DSH_HOME` 和独立 Electron 用户数据目录完成插件入口验收，未替换或重启正式 Desktop。通过官方插件页从本地目录安装并点击「立即启用」候选 `0.3.1`；`agy2dsh` 的包文件与交付包逐一哈希一致，自动准备的 `dsh-guarded` 副本就绪且 SHA-256 与既有 Windows 验收一致。设置页显示 AGY 登录已就绪、ACP 模型目录列出 8 个模型、「由 DSH 接管压缩」默认开启。

首次请求曾因为新建会话先按 DSH 默认 Standard 创建，再在界面改选 AGY Native，实际仍走 Standard 的 AGY 桥接；该路径携带的 Web 开发上下文与 AGY 上游路由不兼容，收到 `429 RESOURCE_EXHAUSTED`。修复后组合包禁用该开发上下文，Standard 等 DSH 原生预设使用 AGY 模型可正常返回。AGY Native 需要在 **设置 → Agent 预设** 中设为新任务默认后新建会话；已创建会话不能就地换成 AGY Native，插件会明确拒绝并提示新建。真正 AGY Native 路径保留 AGY 原生身份，不再附加 DSH 默认 coding-agent persona；ACP 用量按 DSH 扁平 `TokenUsage` 写入，并兼容旧嵌套用量记录的只读投影。修复后官方 Desktop 使用 `Gemini 4 Hydrogen` Low 完成 AGY Native 返回 `DESKTOP-AGY-OK`，正常退出重启后同一会话恢复并完成续接 `DESKTOP-AGY-2`；Standard 加 AGY 模型也返回 `DESKTOP-AGY-OK`。正式用户配置、会话和现有插件未改动。

2026-12-14，dj-pc 通过应用内更新从 `0.2.2-rc.3` 升至 `0.3.0-rc.1`。内置 Node 24.22.3、Electron 44.11.5、pnpm 11.28.5，应用签名有效，原 profiles 和会话保留。通过插件页安装 `agy2dsh 0.2.1`，当时的菜单还包含 Optimized。Standard 使用 DeepSeek 完成请求并调用 `pwsh` 执行 `Get-Location`，`/compact` 压缩 6 条历史，重启 Host 后会话与摘要恢复。退出应用后通过内置 CLI 完成卸载和重装，未执行 Desktop 版本回退。

已更正当时的设置页判断。单模块探测返回 404，实际启动批次包含客户端模块并返回 200，配置表单位于详情页 README 下方。该次机器未安装 AGY 且未登录，未取得 AGY 请求成功结果。旧包详情的宿主版本文案已在后续版本更新。

### Windows Optimized

2026-12-13 的旧 Preview 在 Windows x64 build 26100、Node 26.13.1 上跟随 `ctx.shell.program` 选择 `pwsh`，实际使用 Windows PowerShell 5.1。默认 `workspace-write` 经 Windows ACL 执行器验证了含空格及中文的路径、标准错误、退出码 17、前台取消和后台任务。只读模式在启动前拒绝。更早的 Git Bash 对照在 ACL 下出现 `Win32 error 5`。这些结果仅描述当时的 MCP 与 shell 执行，Preview 和 E2 现仅保留旧会话兼容。
