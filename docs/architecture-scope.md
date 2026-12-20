# 架构定位与职责边界（Pure Provider Scope）

本文档说明 `agy2dsh` 的架构定位、核心职责边界以及对历史预设的处置原则。

`agy2dsh` 是独立的第三方 DSH 插件，与 Google 无隶属关系，也未声明获得 Google 的批准或认可。

## 1. 核心职责：将 AGY ACP 接入为 DSH Provider

Provider 层承担以下职责：

- **系统提示词、身份处理与工具边界**：通过官方 `--agent agy2dsh-bridge` 参数加载 `config/agents/agy2dsh-bridge.md`，使用官方 Custom Agent 的 `tools: []` 与 `excludeDefaultComponents: true` 配置默认提示词和工具，使 AGY 默认提示词与内置工具不参与会话；具体系统提示词和工具由 DSH 提供和管理。在 Provider 出站边界按匹配规则替换 DSH 默认身份（包括模型切换后残留的内置 coding persona），并过滤与 AGY 上游路由不兼容的上下文（如 `harness-dev-context`）；自定义身份不受影响。
- **ACP MCP 工具透传与并发调度**：通过 `newSession({ mcpServers })`（旧版 `< 1.5.26` 兼容 `--ide-mcp-port` 双通道）透传 DSH 内置或第三方工具，支持 `_meta["antigravity/alwaysLoad"]`、`notifications/tools/list_changed` 同进程热更新、单轮并发工具调用批量聚合以及超 10 KiB 纯文本工具输出自动落盘。
- **步级钩子与隔离视图**：通过 `--gemini-dir` 挂载隔离的临时视图并加载 `PreInvocation` / `PostToolUse` / `Stop` 步级钩子，不修改宿主全局钩子配置。
- **基于 `node:sqlite` 的历史重建、分叉与状态记录**：只读解析 AGY SQLite 状态，以已验证 DDL 白名单与核心表结构契约校验 SQLite 兼容性（不匹配时抛出 `AGY_SQLITE_SCHEMA_INCOMPATIBLE` / `AGY_SQLITE_PROTOBUF_INCOMPATIBLE`），并使用独立快照重建或分叉历史，不原地改写活动数据库；在 `AgyStateStore` 中按模型持久化实测 `model_limits`，并记录已通过 SQLite 契约自检的 AGY 版本。
- **官方 AGY 解析与检查点处理**：解析并使用未经修改的官方 `agy`（解析顺序：手动指定路径 → 本机已有 `agy` → 从 Google 官方 manifest 托管拉取最新正式版并执行 SHA-512 校验），不锁定旧版本、不修改官方二进制、不禁用官方自动更新；本机 `agy` 升级后首次启动时使用空 seed 会话自动执行 SQLite 自检。插件通过 90% 安全余量与官方步级钩子使 DSH 主动压缩（compaction）优先触发；当 AGY 原生自动检查点（checkpoint）被触发时，通过 `ctx.userQuestions.ask` 原生审批弹窗进行决策。
- **权限映射与进程隔离**：将 DSH 权限模式映射到 `--sandbox` / `--dangerously-skip-permissions` 参数，并支持 Linux `bubblewrap`（`bwrap`）进程沙箱。
- **原生 AGY 会话只读扫描与投影导入**：只读扫描 `~/.gemini/<appDataDir>/conversations/*.db`，不修改原数据库，也不创建或保留额外原生副本；将前端可见对话与原生工具结果摘要写入新建的 DSH 会话数据库（绑定 `antigravity-acp` 并自动匹配原工作区路径，运行在用户当前默认 DSH 预设与 Agent Loop 上）。

## 2. 明确不属于 `agy2dsh` 的职责

以下能力由 **DSH 核心及其插件生态**负责，`agy2dsh` 不内置这些实现，也不接管相关选择：

- **Agent Loop 与编排策略**（`agent-loop` / `ctx.agents.setFactory`）
- **Agent 预设编排与提示词工程**（Standard、PTC、Minimal、Creator 或任意第三方预设）
- **文件编辑工具替换**（如 Pi 批量编辑 `profile-fs` / `pi-edit`）与工具渐进披露策略（如 Standard 专属自动延迟）
- **压缩器实现与压缩模型选择策略**（内置 `@deepseek-ai/dsh-compaction-basic` 或任意第三方压缩器插件）

## 3. 历史预设与插件边界

- **不修改内置 `agent-loop`**：`cordis.patch.yml` 仅注册 `agy2dsh` 与 `agy2dsh-llm-provider` 两个服务，不禁用内置 `agent-loop`，也不调用 `ctx.agents.setFactory`。
- **不含内置预设**：此前曾包含的 5 个预设（4 个修改版 DSH 预设 `standard` / `ptc` / `minimal` / `cordis` + `agy-native` 及早期兼容别名）已从当前工作树与发行包中移除，**保留在本地仓库的 Git 历史版本中**（例如 `v0.3.3` 及更早提交）以供参考或回溯。
- **第三方插件兼容性**：
  - 第三方 `agent-loop` 插件可接管会话循环，`agy2dsh` 不调用 `ctx.agents.setFactory`。
  - 第三方工具插件按标准 `ctx.tools.register` 注册（含显式 `deferLoading` 声明），`agy2dsh` 原样透传，不替换用户的 `edit` 工具。
  - 第三方压缩器插件自行决定压缩模型与压缩时机，`agy2dsh` 不修改其模型选择；当压缩器产出新的 `messages` 历史后，`AgyBridgeHost` 通过 SQLite `VACUUM INTO` 快照重建历史并继续运行；若压缩器选择 `antigravity-acp` 模型，则同样应用超长工具输出收缩与可选非 AGY 回退保护。
