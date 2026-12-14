# 平台与版本兼容矩阵

`agy2dsh@0.2.2` 仅支持 DSH `0.3.0-rc.2`。2026-12-14 在 Linux x64、Node 24.22.3、pnpm 12.29.0 上使用独立 HOME 和真实 rc.2 CLI/Web 回归。已验证本地包安装、预设与模型目录、历史 ID 恢复、第三方工具与压缩器、设置读写及卸载。Chromium 验证了桌面和窄屏下的 Web 设置页。使用合成 ACP 和本地摘要路由，未登录 AGY 或调用线上模型。

rc.1 到 rc.2 的升级指南涉及电脑操作插件内置化，本包不声明该插件。核对 rc.2 的 AgentLoop、预设、模型目录、压缩器和设置页接口后，现有插件可以沿用原调用方式。四个编码预设从 rc.2 重新生成，`chat` 仍归上游管理。

## 宿主和客户端历史记录

下表与 Windows 专节保留之前的测试环境和结论。rc.2 在其他系统、Desktop、手机及真实 AGY 账号上的表现尚未验证。

| 组合 | 证据 | 适用边界 |
|---|---|---|
| Linux x64 · Node 24.22.3 · DSH `0.3.0-rc.1` CLI/Web | 实测 CLI、临时 Web、真实 Cordis 服务与第三方工具/压缩器、原版 AGY 1.5.28 和受管 1.5.30 初始化 | 六模式以 Web 组合为准。图形浏览器渲染和 1.5.30 登录后推理未验 |
| Windows x64 build 26100 · Node 26.13.1 · DSH `0.3.0-rc.1` npm CLI/Web | 真机实测 npm `.cmd`、pnpm、临时 Web、嵌套依赖、命名管道、SQLite、MCP 与 AGY 1.5.30 初始化；[Optimized 的 PowerShell](#windows-optimized) 在默认 `workspace-write` 下读写、取消和后台任务通过 | 仅 Windows PowerShell 5.1 可用，无 PowerShell 7；历史 E2 的 Bash 仍不可用。未验 Windows ARM64 或登录后会话 |
| CLI 的 `headless`、`sdk`、`sdk-minimal`、`acp` | Linux 实测默认组合均无四个 Web 预设。headless 实测能安装和移除，但有四条缺失行告警 | 不支持作为完整六模式宿主。`tui` 在该安装中无随附模板。DSH 的 `acp` profile 与插件启动的 `agy acp` 是不同入口 |
| Windows 正式 DSH Desktop | [实机核对](#windows-desktop) 升级到 `0.3.0-rc.1` 并验收插件 `0.2.1` | 当时未安装 AGY，未完成真实 AGY 推理和 Desktop 回退 |
| macOS | 静态审查，查到 `darwin_arm64` manifest | 检查 GUI 的 PATH、可执行权限、`tar`、Unix 套接字和回环。未做 Apple Silicon 或 Intel 实测 |
| Android / Termux 原生 | 平台映射与 `android_arm64` manifest 静态核对 | 须独立确认 Node、SQLite、DSH、可执行私有目录和 Android ABI。不能直接使用 GNU/Linux 包推断可用性，未真机验证 |
| [DSH Go Local](research/dsh-go-local.md) | Ubuntu/PRoot 路径静态审查，已有预检脚本 | 在应用实际环境执行 `node scripts/dsh-go-local-preflight.mjs`，Linux ARM64 用来宾 ABI，不能以 Termux 结果替代。PRoot 不提供可依赖的外部沙箱。休眠、杀进程及恢复未验 |
| [DSH Go Remote](research/dsh-go-remote.md) | 宿主 Web 接口实测。`0.3.0-rc.1` 把模型目录移到 `models/catalog`，仍调用 `session/modelCatalog` 的客户端（含按 Go v1.7.0 资料实现的版本）须先改这一处。既有记录覆盖 Go v1.7.0 资料、Remote 0.6.9 声明及 0.6.10 的离线转发测试 | 在 DSH 宿主安装 bundle 和所需 Remote 插件。独立 Antigravity 后端不经过本插件。未用真实 Go 客户端联调 `0.3.0-rc.1`。Remote 图片上传不代表能显示 Markdown 交付卡、版本或嵌入设置。未验手机配对、Relay 和重连 |

## Windows Optimized

Windows 正式 AGY Optimized 跟随宿主的 shell 选择：读取 DSH 公开的 `ctx.shell.program`，宿主挂载 `dsh-pwsh-sandbox` 时工具声明为 `pwsh`、使用 PowerShell 方言与原生路径，并复用上游 `dsh-pwsh-sandbox` 执行；不再依赖 MSYS2、Git Bash 或 `bash.exe`。冻结 E2 仍保留其 `bash` 声明和原有条件，Unix 仍走 Bash。

dj-pc 上只安装了 Windows PowerShell 5.1（`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`），没有 PowerShell 7。上游 `resolvePwshPath` 把它作为最后回退，本轮实测即走该回退；没有安装或替换任何 PowerShell。

| 权限与操作 | 结果 |
|---|---|
| `workspace-write`（默认） | 经 DSH `windows-acl` 执行器成功运行 `pwsh -Command`：读写工作区内含空格和中文的目录/文件，中文输出正确，退出码 17 与 stderr 同时保留。`notifications/cancelled` 中止前台命令并返回 `cancelled`；后台任务可列出、读取并取消。读和网络仍不受 ACL 限制 |
| `read-only` | 插件在启动执行器前拒绝 `pwsh`。上游在只读下会使用 ConstrainedLanguage，但 AGY MCP 路径不提供 DSH 的升级审批面，因此不放宽 |
| `danger-full-access` | 上游执行器按该模式跳过进程写隔离；仅用于显式对照，插件不会自动切换 |

上游未导出 `dsh-tool-pwsh` / `dsh-tool-bash` 的模型描述（只导出 `apply`、`Config` 和 `name`），因此 MCP 侧保留一份紧凑的工具描述；工具名、方言、可执行文件和执行都来自宿主。`job_list`、`job_output`、`job_kill` 是本插件为 AGY 维护的进程内桥接面，DSH 的 job 注册表不跨进程暴露。

以上覆盖 MCP 与 DSH shell 的实际执行，不含登录后的 AGY 模型调度或 Desktop 操作。E2 启动参数、提示词和工具条件不变。进程树清理依赖 DSH 子进程服务，Job Object 本身不提供文件隔离。历史上 Git Bash 在 ACL 下的 `Win32 error 5` 不再作为产品路径或验收门槛。

## Windows Desktop

2026-12-14 在 dj-pc 完成一次真实 Desktop 升级与 GUI 验收。旧应用 `0.2.2-rc.3` 通过应用内更新升级到官方 `0.3.0-rc.1`；升级前后内置 runtime、签名和用户数据均已核对。

| 项目 | 结果 |
|---|---|
| 应用与内置 runtime | `DeepSeek Harness.exe` 0.3.0-rc.1（ProductVersion 0.3.0.0），`app.asar/dsh` 为 `@deepseek-ai/dsh@0.3.0-rc.1`，Node 24.22.3，Electron 44.11.5，pnpm 11.28.5，Authenticode `Valid` |
| 数据 | `%USERPROFILE%\.dsh` 的 profiles、会话和设置保留；升级前备份在 `D:\dsh-backup-20261214`（不含凭据文件） |
| 插件安装 | 通过插件页“添加插件”输入 `D:\dsh\agy2dsh-0.2.1.tgz` 安装为 `agy2dsh@0.2.1` 并启用；profile bundles 追加 `agy2dsh` |
| 预设 | 新建会话预设菜单显示上游 Standard/Chat/PTC/Minimal/Creator 与 AGY Native、AGY Optimized，共六个产品预设加 Chat |
| 真实推理 | Standard 预设使用已有 DeepSeek 账号和 DeepSeek-V4.1-Flash 完成一轮真实请求 |
| 工具调用 | 同一轮经 `pwsh` 执行 `Get-Location`，轨迹页记录命令与返回路径 `C:\Users\LENOVO\Documents\deepseek-harness\default-workspace` |
| 压缩 | 会话内 `/compact` 成功，提示“已压缩 6 条历史记录（约 1204 tokens）” |
| 恢复 | 终止 Host 触发官方恢复对话框，点“重启”后应用重启，原会话、消息和压缩记录均恢复 |
| 插件卸载/重装 | 完全退出应用后用内置 `dsh.cmd plugin --profile desktop remove agy2dsh` 卸载，profile 回到内置 bundles；再用同一 CLI 安装 `0.2.1`，依赖和 bundle 恢复 |

已通过：

- **插件设置页。** 详情页的 README 下方存在完整配置表单：适配器回退模式、MCP 通道、文件编辑工具（Pi 批量编辑）、AGY 默认身份、Standard 渐进披露、AGY 自动 checkpoint 开关、压缩模型（Native/Optimized）、打开宿主 DSH 配置文件，以及宿主 AGY CLI 状态（未安装、Google 未登录）。`document.querySelector('[data-plugin-config]')` 为真；实际启动批次 URL 含 `agy2dsh/client.js` 且返回 200。此前把单模块组合请求 404 当成模块缺失，是探测方式错误。设置页需要滚动过 README 才能看到，不是没有渲染。

未通过或未完成：

- **AGY Native / AGY Optimized 的真实推理未通过。** 两预设可以选择，模型目录也显示 Antigravity (ACP) 的 Gemini 4 Neon/Hydrogen/Carbon；但 dj-pc 没有安装 `agy.exe`，也没有 `~/.gemini` 登录状态，首个请求失败并明确报告 `Antigravity CLI (agy) not found`。缺少 AGY CLI 与登录，不是插件静默失败。
- 插件详情中的包描述仍是“为 DeepSeek Harness 0.2.3-alpha.3 提供…”，与实际 `engines.dsh = 0.3.0-rc.1` 不一致，属文案问题，修复需重新打包并复验。
- Desktop 回退到 `0.2.2-rc.3` 未实际执行；旧安装器 `D:\dsh\deepseek-harness-0.2.2-rc.3-win-x64.exe` 与数据备份保留，可在需要时回退。

以上闭环以真实 Desktop GUI、模型请求和工具执行为准；插件安装/卸载的最后一步使用了官方内置 CLI（应用完全退出时），不是纯 GUI 操作。未使用模拟测试或 CLI/Web 结果替代上述 Desktop 项。

## 版本与公开接口

| 版本 | 处理方式 |
|---|---|
| DSH `0.3.0-rc.2` | `engines.dsh` 与可选 peer 精确匹配。`dsh.bundle.patch` 经宿主组合，浏览器模块声明 `platform: web`。`models/catalog`、`ctx.sessionData`、`ctx.sessions.prepare(data, {mode})`、`ctx.agents.create/resume/createFromData` 是实际使用的公开接口。预设仍无隐藏字段，目录过滤依赖当版 Cordis accessor。`plugins.bundle.config` 按包名注册，压缩回退设置经 `settings/mutate` 成对保存 |
| 其他 DSH 版本 | 不声明支持。先对照目标安装文档、预设、导出和生命周期，重跑生成器与测试，再决定是否移动版本锁 |
| AGY 1.5.25 / 1.5.26 | 仓库保留历史双通道和单通道记录。本轮用合成用例检查分流。`auto` 对无法解析的版本也回退双通道，急切工具要求 `nc` |
| AGY 1.5.28 / 1.5.30 | 实测上表系统的 `initialize` 和退出。均报告 ACP v1、`loadSession`、resume、fork、close、图片和音频输入能力。两端 1.5.30 空白目录在 `session/new` 返回 `agy-auth-required`，未验证登录后热刷新、工具执行或模型质量 |
| 其他 AGY 版本 | `>=1.5.26` 是工具通道的选择条件。manifest 有下载项和握手成功都不足以确认会话数据库布局、工具事件与实际模型兼容 |

## 行为与数据

- `standard`、`ptc`、`minimal`、`cordis` 使用 DSH 循环。Standard、PTC 和 Creator 默认使用 Pi `edit` 的 `edits[]`，最多 32 处，保留 BOM 和 CRLF，冲突时整批拒绝。Minimal 保留原工具。`stock` 或 `external` 只切换 `edit`，保留 `apply_patch`。
- 默认 `progressiveDisclosure=native`、`standardAutoDefer=true`、`mcpChannelMode=auto`。仅 Standard 自动延迟可确认来自上游的次要工具。第三方同名工具不继承默认，显式 `deferLoading` 优先。第三方预设独立组合，已有 `CompactionEngine` 不再叠加 Basic。用户层替换嵌套插件列表时需要保留自己所需的行。
- `agy-native`、`agy-optimized-preview` 由 AGY 执行循环。旧 `agy-dsh-*` 和 `agy-optimized-e2` 保留原 ID 恢复，新建目录隐藏。E2 冻结，不能当作第七个正式模式。旧 remote 私有库没有自动导入路径。
- 默认 `autoInstall=false`、`workspace-write`、外部沙箱关闭、`turnTimeoutMs=0`、空闲 worker 10 分钟停止。`read-only` 需要可用且已配置的 Linux bubblewrap，非 Linux 不支持该边界。保持原生审批。版本握手不证明文件隔离。可选命令钩子默认关闭，Unix 用本机套接字，Windows 用命名管道。
- ACP 采用子进程 stdio、UTF-8 换行 JSON，MCP 助手还需回环 TCP。会话恢复依赖 SQLite、WAL 和 `VACUUM INTO`，历史不匹配或压缩后按既有规则重建。保留 150,000 字节重放保护。勿让多个进程争用同一个 AGY 状态目录。
- 图片需要模型能力与 DSH 附件读回。原生 Markdown 只接受当前会话、面向用户且符合大小与文件类型约束的快照。音频声明不代表适配器支持音频重放。计划预览不构成批准。

参见 [AGY 安装](https://antigravity.google/docs/cli/install)、[ACP](https://antigravity.google/docs/ide/extensions/acp)、[DSH 指定版本](https://www.npmjs.com/package/@deepseek-ai/dsh/v/0.3.0-rc.2) 及该安装随附的中文 CLI 文档。Go 的客户端和服务端依据见上表所链接的固定提交记录。
