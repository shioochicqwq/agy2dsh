# 平台与版本兼容矩阵

核验日期为 2026-12-12。实测分为包安装、配置组合、临时 Web 进程、合成 ACP 回归和官方 AGY 握手。各层证据分别列出。未调用线上模型。

## 宿主和客户端

| 组合 | 证据 | 适用边界 |
|---|---|---|
| Linux x64 · Node 24.22.3 · DSH CLI/Web | 实测 CLI、临时 Web、Cordis、第三方工具及压缩器、原版 AGY 1.5.28 和受管 1.5.30 初始化 | 六模式以 Web 组合为准。图形浏览器渲染和 1.5.30 登录后推理未验 |
| Windows x64 build 26100 · Node 26.13.1 · npm DSH CLI/Web | 真机实测 npm `.cmd`、pnpm、临时 Web、嵌套依赖、命名管道、SQLite、MCP 与 AGY 1.5.30 初始化 | Optimized 和历史 E2 共用 MCP，文件工具已测，依赖 `/bin/bash` 的命令与后台任务不支持。未验 Windows ARM64、Desktop 或真实登录后会话 |
| CLI 的 `headless`、`sdk`、`sdk-minimal`、`acp` | Linux 实测默认组合均无四个 Web 预设。headless 实测能安装和移除，但有四条缺失行告警 | 不支持作为完整六模式宿主。`tui` 在该安装中无随附模板。DSH 的 `acp` profile 与插件启动的 `agy acp` 是不同入口 |
| DSH Desktop | 按 alpha.3 文档和源码静态审查，模拟 Electron 环境分支 | 只通过 Desktop 所属 profile 管理。Node 助手使用 `ELECTRON_RUN_AS_NODE=1`，仍需应用允许该模式、提供 SQLite 和可解析的宿主服务。应用打包路径、实际加载与界面未验 |
| macOS | 静态审查，查到 `darwin_arm64` manifest | 检查 GUI 的 PATH、可执行权限、`tar`、Unix 套接字和回环。未做 Apple Silicon 或 Intel 实测 |
| Android / Termux 原生 | 平台映射与 `android_arm64` manifest 静态核对 | 须独立确认 Node、SQLite、DSH、可执行私有目录和 Android ABI。不能直接使用 GNU/Linux 包推断可用性，未真机验证 |
| [DSH Go Local](research/dsh-go-local.md) | Ubuntu/PRoot 路径静态审查，已有预检脚本 | 在应用实际环境执行 `node scripts/dsh-go-local-preflight.mjs`，Linux ARM64 用来宾 ABI，不能以 Termux 结果替代。PRoot 不提供可依赖的外部沙箱。休眠、杀进程及恢复未验 |
| [DSH Go Remote](research/dsh-go-remote.md) | 宿主 Web 接口实测。既有记录覆盖 Go v1.7.0 资料、Remote 0.6.9 声明及 0.6.10 的离线转发测试 | 在 DSH 宿主安装 bundle 和所需 Remote 插件。独立 Antigravity 后端不经过本插件。Remote 图片上传不代表能显示 Markdown 交付卡、版本或嵌入设置。未验手机配对、Relay 和重连 |

## 版本与公开接口

| 版本 | 处理方式 |
|---|---|
| DSH `0.2.3-alpha.3` | `engines.dsh` 精确匹配。`dsh.bundle.patch` 经宿主组合，浏览器模块声明 `platform: web`。使用 `agentPresets`、`ctx.tools`、`ctx.llm`、`ctx.compaction`、会话投影和附件服务。alpha.3 没有预设隐藏字段，目录过滤依赖当版 Cordis accessor |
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

参见 [AGY 安装](https://antigravity.google/docs/cli/install)、[ACP](https://antigravity.google/docs/ide/extensions/acp)、[DSH 指定版本](https://www.npmjs.com/package/@deepseek-ai/dsh/v/0.2.3-alpha.3) 及该安装随附的中文 CLI 文档。Go 的客户端和服务端依据见上表所链接的固定提交记录。
