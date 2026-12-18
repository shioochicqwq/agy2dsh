# 架构定位与职责边界（Pure Provider Scope）

本文档说明 `agy2dsh` 的架构定位、核心职责边界以及对历史预设的处置原则。

## 1. 核心职责：将 AGY ACP 合法转为 DSH Provider

`agy2dsh` 是一个**纯模型提供商（Pure LLM Provider）插件**，其核心且唯一的职责是：通过官方 Antigravity CLI（`agy acp`）协议，将 AGY 推理能力以标准 DeepSeek Harness（DSH）`LlmAdapter`（提供商 ID：`antigravity-acp`）的形式接入 DSH `0.3.0-rc.2`/`0.3.0-rc.3`/`0.3.0-rc.4`。

Provider 层完整承担以下能力：

- **无侵入提示词接管**：通过 `--agent agy2dsh-bridge`（声明 `tools: []` 与 `excludeDefaultComponents: true`）剥离 AGY 官方默认提示词与内置工具，在 Provider 边界精确替换默认身份并过滤与 AGY 上游路由不兼容的上下文（如 `harness-dev-context`）。
- **ACP MCP 工具透传与并发调度**：通过 `newSession({ mcpServers })`（旧版 `< 1.5.26` 兼容 `--ide-mcp-port` 双通道）透传任意 DSH 内置或第三方工具，支持 `_meta["antigravity/alwaysLoad"]`、`notifications/tools/list_changed` 同进程热更新、单轮并发工具调用批量聚合以及超 10 KiB 纯文本工具输出自动落盘。
- **步级钩子与隔离视图**：通过 `--gemini-dir` 挂载隔离临时视图注入 `PreInvocation` / `PostToolUse` / `Stop` 步级钩子，不改写宿主全局钩子配置。
- **基于 `node:sqlite` 的无损历史重建与分叉**：只读解析 AGY SQLite 状态，以已验证 DDL 白名单与核心表结构契约校验 SQLite 兼容性（不匹配明确抛出 `AGY_SQLITE_SCHEMA_INCOMPATIBLE` / `AGY_SQLITE_PROTOBUF_INCOMPATIBLE`），再使用独立快照重建/分叉历史，绝不原地改写活动库；在 `AgyStateStore` 中按模型持久化实测 `model_limits`，并记录已通过 SQLite 契约自检的 AGY 版本。
- **官方 AGY 解析与原生检查点治理**：直接解析并使用未经修改的官方 `agy`（手动指定路径 → 本机已有 `agy` → 托管拉取 Google 官方 manifest 最新正式版并做 SHA-512 校验），不锁旧版本、不修改官方二进制、不禁用官方自动更新；本机 `agy` 升级后首次启动用空 seed 会话自动执行 SQLite 自检。通过 90% 安全余量与官方步级钩子让 DSH 主动压缩优先触发，偶发触发原生自动检查点时经 `ctx.userQuestions.ask` 原生审批弹窗决策。
- **权限映射与进程隔离**：支持 `--sandbox` / `--dangerously-skip-permissions` 映射与 Linux `bubblewrap`（`bwrap`）进程沙箱。
- **原生 AGY 旧会话只读扫描与纯投影导入**：只读扫描 `~/.gemini/<appDataDir>/conversations/*.db`，不修改原库也不创建或保留额外原生副本，直接将前端可见对话与原生工具结果摘要写入新建的 DSH 会话数据库（绑定 `antigravity-acp` 并自动匹配原工作区路径，运行在用户当前默认 DSH 预设与 Agent Loop 上）。

## 2. 明确不属于 `agy2dsh` 的职责

以下能力属于 **DSH 核心及其插件生态**的职责，不由 `agy2dsh` 内置或强行接管：

- **Agent Loop 与编排策略**（`agent-loop` / `ctx.agents.setFactory`）
- **Agent 预设编排与提示词工程**（Standard、PTC、Minimal、Creator 或任意第三方预设）
- **文件编辑工具替换**（如 Pi 批量编辑 `profile-fs` / `pi-edit`）与工具渐进披露策略（如 Standard 专属自动延迟）
- **压缩器实现与压缩模型选择策略**（内置 `@deepseek-ai/dsh-compaction-basic` 或任意第三方压缩器插件）

## 3. 历史预设与零劫持保证

- **不禁用、不劫持 `agent-loop`**：`cordis.patch.yml` 仅注册 `agy2dsh` 与 `agy2dsh-llm-provider` 两个服务，不再禁用内置 `agent-loop`，也完全不调用 `ctx.agents.setFactory`。
- **零内置预设**：此前曾包含的 5 个预设（4 个修改版 DSH 预设 `standard` / `ptc` / `minimal` / `cordis` + `agy-native` 及早期兼容别名）已从当前工作树与发行包中移除，**完整保留在本地仓库的 Git 历史版本中**（例如 `v0.3.3` 及更早提交）以供参考或回溯。
- **100% 第三方插件可替换性**：
  - 第三方 `agent-loop` 插件可自由接管会话循环，无需与 `agy2dsh` 争夺 `ctx.agents.setFactory`。
  - 第三方工具插件按标准 `ctx.tools.register` 注册（含显式 `deferLoading` 声明），`agy2dsh` 原样透传，不替换用户的 `edit` 工具。
  - 第三方压缩器插件默认完全自主决定压缩模型与压缩时机，`agy2dsh` 绝不抢占其模型选择；当压缩器产出任意新 `messages` 历史后，`AgyBridgeHost` 自动通过 SQLite `VACUUM INTO` 快照重建无缝续跑；若压缩器本身选择 `antigravity-acp` 模型，则自动享受超长工具输出收缩与可选非 AGY 回退保护。
