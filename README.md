# agy2dsh

面向 DeepSeek Harness（DSH）`0.3.0-rc.2` 的 **Antigravity ACP 纯模型提供商（Pure LLM Provider）插件**：以官方兼容的合法方式将 Antigravity CLI（`agy acp`）转化为标准 DSH `LlmAdapter`（`antigravity-acp`），把上下文压缩、前端交互、工具调度、权限模式与系统提示词交由 DSH 及其插件生态自由掌控。

架构边界与历史预设说明见 [架构定位与职责边界](docs/architecture-scope.md)。

---

## 安装

支持 **DSH `0.3.0-rc.2`**、**Linux x64（glibc）与 Windows x64** 宿主、Node `^24.22.3` 或 `>=26.13.1`。插件会自动准备并校验 AGY `1.5.28` 兼容运行环境，无需手工修改 AGY 版本或配置外部网关。

### 从 GitHub Releases 安装（推荐）

从 [GitHub Releases](https://github.com/shioochicqwq/agy2dsh/releases) 下载对应版本的安装产物 `agy2dsh-<version>.tgz`：

1. **登录 AGY**（使用运行 DSH 的同一宿主用户；已登录可跳过）：

   ```sh
   agy acp --login
   ```

2. **安装插件包**：
   - **DSH Web / CLI**：

     ```sh
     curl -fLO https://github.com/shioochicqwq/agy2dsh/releases/download/v0.3.3/agy2dsh-0.3.3.tgz
     dsh plugin --profile web add ./agy2dsh-0.3.3.tgz
     ```

   - **DSH Desktop**：将 `agy2dsh-<version>.tgz` 解压到固定目录（如 `tar -xzf agy2dsh-<version>.tgz` 得到 `package/`），在 **插件 → 添加插件 → 安装第三方插件** 填入解压后目录的绝对路径并点击 **立即启用**。

3. **开始使用**：在任意内置或第三方 DSH 预设的模型选择器中选择 **Antigravity (ACP)** 下的模型即可（仅使用 AGY 时无需配置其他模型或 API Key）。

### 开发 / 调试时使用

```sh
git clone https://github.com/shioochicqwq/agy2dsh.git
cd agy2dsh
npm install
dsh plugin --profile web add "$(pwd)"
```

更多安装、升级、回退与卸载细节见 [安装说明](docs/install.md)，配置项与导入说明见 [插件设置与宿主操作](docs/host-actions.md)，平台边界见 [兼容范围](docs/compatibility.md)。

---

## 核心 Provider 能力

### 1. 纯 Provider 零侵入接入与完整生态兼容
- 仅注册 `agy2dsh` 宿主服务与 `agy2dsh-llm-provider`（`antigravity-acp`），不内置预设、不接管 `agent-loop` / `ctx.agents.setFactory`，与 DSH 内置预设（Standard、PTC、Minimal、Creator）及任意第三方预设、第三方 Agent Loop、第三方压缩器、第三方工具插件和平共存、自由替换。
- 完整复用 DSH Web / Desktop 前端与 `dsh-Go` 远程客户端，默认不干预第三方压缩器的模型选择。

### 2. 提示词与身份边界适配
- 通过官方 `--agent agy2dsh-bridge` 参数加载 `config/agents/agy2dsh-bridge.md`，声明 `tools: []` 与 `excludeDefaultComponents: true`，剥离 AGY 官方提示词与内置工具，由 DSH 完整掌控系统提示词。
- 仅在 `antigravity-acp` 出站边界按需替换精确匹配的默认身份，并过滤与 AGY 上游路由不兼容的 Web 开发上下文（如 `harness-dev-context`），不影响其他提供商与自定义身份。

### 3. MCP 工具透传、缓存稳定与并发调度
- 通过 ACP `newSession({ mcpServers })` 统一 MCP 通道暴露 DSH 内置与第三方工具（AGY `< 1.5.26` 自动兼容 `--ide-mcp-port` 双通道）。
- 尊重工具插件显式声明的 `deferLoading` 并映射为 `_meta["antigravity/alwaysLoad"]`；对工具列表按名称确定性排序、对 JSON Schema 递归键规范化，仅在工具目录发生实际变更时发送 `notifications/tools/list_changed`，避免前缀抖动打断上游提示词缓存。
- 同轮并发工具调用单批聚合交付 DSH 并行执行（165 秒挂起保护到期时先行交付已完成快工具并独立 detach 慢工具）；超过 10 KiB（10,240 UTF-8 字节）纯文本工具输出自动落盘至私有临时目录并返回头部预览与定位路径（热会话 0 重建），多模态图片工具结果经 SQLite 历史重建无损传递。

### 4. DSH 压缩器协同、精准用量统计与 SQLite 快照重建
- 使用 Node 24 内置 `node:sqlite`（`DatabaseSync`）只读解析 `gen_metadata` / `steps` / `executor_metadata`，精确提取互不重叠的 `input` / `output` / `cacheRead` / `cacheWrite` / `reasoning`（思考）单步用量（同代拆批不重复计账，也不把上下文占用伪造成未缓存增量 token），并在 `AgyStateStore` 中按模型持久化实测 `model_limits`。
- 当任意内置或第三方 DSH 压缩器产出新的 `messages` 历史（或用户编辑、回退、分叉会话）后，`AgyBridgeHost` 自动通过 SQLite `VACUUM INTO` 独立快照副本重建/分叉并无缝续跑，绝不原地改写活动库。
- 当压缩器使用 `antigravity-acp` 模型时，超窗自动按由大到小策略收缩超长纯文本工具输出，并支持配置可选的非 AGY 压缩回退模型。
- 支持通过 `--gemini-dir` 挂载隔离临时视图注入官方 `PreInvocation` / `PostToolUse` / `Stop` 步级钩子（Unix Socket / Windows Named Pipe），不改写宿主全局钩子配置。
- 默认采用低风险原版 AGY 1.5.28 优先（保留原始哈希与 Windows 数字签名），偶发触发 AGY 原生自动检查点时经 DSH 原生 `ctx.userQuestions.ask` 审批弹窗决定交由 DSH 重新压缩或沿用边界，同时保留可选 `dsh-guarded` 硬阻断开关。

### 5. 权限模式映射与进程沙箱
- 支持将 `read-only` / `workspace-write` 映射到 `--sandbox`、将 `danger-full-access` 映射到 `--dangerously-skip-permissions`。
- Linux 宿主支持可选 bubblewrap（`bwrap`）进程级文件系统隔离，在 `read-only` 缺少可用隔离时拒绝启动。

### 6. 原生 AGY 旧会话只读扫描与隔离导入
- 在插件 WebUI 设置页提供「导入原生 AGY 会话」入口：只读扫描 `~/.gemini/<appDataDir>/conversations/*.db`（自动跳过损坏库、0 步空库、符号链接与内部库，并标记已导入源 UUID）。
- 导入时通过 `VACUUM INTO` 派生独立副本（绝不修改原 AGY `.db` 文件），将可读对话与原生工具结果摘要投影写入新建的 DSH 会话（模型设为 `antigravity-acp`，运行在用户当前默认 DSH 预设与 Agent Loop 上）。

---

## 文档导航

- [架构定位与职责边界](docs/architecture-scope.md)
- [安装、升级与卸载](docs/install.md)
- [插件设置与宿主操作](docs/host-actions.md)
- [平台与版本兼容范围](docs/compatibility.md)

## 许可证

本项目采用 [MIT License](LICENSE)。第三方组件声明见 [NOTICE](NOTICE)。
