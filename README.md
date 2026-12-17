# agy2dsh

将 Antigravity CLI（AGY）以原生插件组合包的形式接入 DeepSeek Harness（DSH）`0.3.0-rc.2`：既可保留 DSH 原生预设与第三方插件生态并将推理交给 AGY，也可使用完整的 AGY Native 预设。

---

## 安装

支持 **DSH `0.3.0-rc.2`**、**Linux x64（glibc）与 Windows x64** 宿主、Node `^24.22.3` 或 `>=26.13.1`。插件会自动准备并校验 AGY `1.5.28` 兼容运行环境，无需手工修改 AGY 版本或配置外部网关。

### 从 GitHub Releases 安装（推荐）

从 [GitHub Releases](https://github.com/shioochicqwq/agy2dsh/releases) 下载对应版本的安装产物 `agy2dsh-<version>.tgz`（例如 `agy2dsh-0.3.3.tgz`）：

1. **登录 AGY**（使用运行 DSH 的同一宿主用户；已登录可跳过）：

   ```sh
   agy acp --login
   ```

2. **安装组合包**：
   - **DSH Web / CLI**：

     ```sh
     curl -fLO https://github.com/shioochicqwq/agy2dsh/releases/download/v0.3.3/agy2dsh-0.3.3.tgz
     dsh plugin --profile web add ./agy2dsh-0.3.3.tgz
     ```

   - **DSH Desktop**：将 `agy2dsh-0.3.3.tgz` 解压到固定目录（如 `tar -xzf agy2dsh-0.3.3.tgz` 得到 `package/`），在 **插件 → 添加插件 → 安装第三方插件** 填入解压后目录的绝对路径并点击 **立即启用**。

3. **开始使用**：在模型选择器选择 **Antigravity (ACP)** 下的模型即可（仅使用 AGY 时无需配置其他模型或 API Key）。使用 **AGY Native** 前，在 **设置 → Agent 预设** 中将其设为「新任务默认」再新建会话；Standard、PTC、Minimal、Creator 等 DSH 原生预设可直接选择 AGY 模型。

### 开发 / 调试时使用

```sh
git clone https://github.com/shioochicqwq/agy2dsh.git
cd agy2dsh
npm install
dsh plugin --profile web add "$(pwd)"
```

更多安装、升级、回退与卸载细节见 [安装说明](docs/install.md)，配置项说明见 [插件设置与宿主操作](docs/host-actions.md)，平台与预设边界见 [兼容范围](docs/compatibility.md)。

---

## 主要功能

### 1. DSH 压缩器与步级上下文接管
- 由 DSH 压缩器主导历史压缩，取代 AGY 黑盒原生截断；纯 AGY 压缩超窗时按仿 Codex 策略仅由大到小收缩纯文本工具输出并在单次调用内完成，亦支持配置可选的非 AGY 压缩回退模型。
- 通过 `--gemini-dir` 挂载隔离临时视图注入 `config/hooks.json`，注册官方 `PreInvocation` / `PostToolUse` / `Stop` 钩子（Unix Socket / Windows Named Pipe）逐轮逐工具校验上下文预算，不改写宿主全局钩子配置。
- 默认保持原版 AGY 二进制不变（保留原始哈希与 Windows 数字签名），结合按模型隔离的先验表、持久化实测上限与安全余量让 DSH 主动压缩抢先触发；偶发触发原生自动检查点时通过 DSH 原生审批 `ctx.userQuestions.ask`（`intent: { kind: 'approval' }`）交由用户决定保留并对齐边界或交回 DSH 压缩器重压缩（非交互环境自动回退 DSH 重压缩），同时保留可选 `dsh-guarded` 硬阻断拦截开关。

### 2. 直接读写 SQLite 会话库
- 使用 Node 24 内置 `node:sqlite`（`DatabaseSync`）只读解析 `gen_metadata` / `steps` / `executor_metadata`，获取真实单步 `usage`、模型本地 `maxContextTokens` 与裁剪边界。
- 压缩重建、历史重写与会话分叉全部在 SQLite `VACUUM INTO` 生成的独立快照副本上写入 `steps` / `parent_references` / `gen_metadata` 并分配新会话 UUID，绝不原地改写活动库。
- 支持只读扫描本机 `~/.gemini/<appDataDir>/conversations/*.db` 原生 AGY 旧会话并通过 `VACUUM INTO` 派生隔离副本导入为 DSH 会话（默认 `agy-native` 无损 `session/load` 续跑，亦可选 `standard` / `ptc` / `minimal` / `cordis` 桥接模式），原 AGY 数据库字节保持不变并自动标记源 UUID 防止重复导入。
- 插件会话映射、已确认检查点边界与按模型隔离的 `model_limits` 持久化在独立 `AgyStateStore`（SQLite），并按引用自动回收已删除会话的自有副本。

### 3. 提示词接管
- 通过官方 `--agent agy2dsh-bridge` 参数加载 `config/agents/agy2dsh-bridge.md`，声明 `tools: []` 与 `excludeDefaultComponents: true`，不改二进制即可关闭 AGY 内置工具与默认系统提示词组件，由 DSH 完整接管提示词。
- DSH 原生预设通过 AGY 推理时按需替换精确匹配的默认身份并剥离与 AGY 上游路由不兼容的 Web 开发上下文；AGY Native 预设则保留 AGY 原生身份与提示词。

### 4. 工具接管与并发调度
- 通过 ACP `newSession({ mcpServers })` 统一 MCP 通道暴露 DSH 原生与插件工具（AGY `< 1.5.26` 自动兼容 `--ide-mcp-port` 双通道）。
- 使用 `_meta["antigravity/alwaysLoad"]: true` 区分常驻与按需懒加载工具，通过 `notifications/tools/list_changed` 在同一进程内动态热更新工具列表。
- 同轮并发工具调用单批聚合交付 DSH 真并行执行（165 秒挂起保护到期时先行交付已完成快工具并独立 detach 慢工具）；超过 10 KiB（10,240 UTF-8 字节）纯文本输出自动落盘至私有临时目录并返回头部预览与 `read`/`grep` 定位路径（热会话 0 重建），多模态图片工具结果经统一 SQLite 历史重建无损传递。

### 5. 权限模式与进程沙箱
- 将 `read-only` / `workspace-write` 映射到 `--sandbox`，将 `danger-full-access` 映射到 `--dangerously-skip-permissions`（需显式确认）。
- Linux 宿主支持可选 bubblewrap（`bwrap`）进程级文件系统隔离，在 `read-only` 缺少可用隔离时拒绝启动。
- AGY Native 的 ACP 权限与计划评审请求全部路由至 DSH 原生审批服务。

### 6. 前端与 DSH 插件生态
- 以标准 DSH `LlmAdapter`（`antigravity-acp`）接入并附带独立 AGY Native（`agy-native`）Agent 预设，支持 Standard、PTC、Minimal、Creator 及第三方预设、工具与压缩器无缝协同。
- 内置标准 DSH 插件设置页、原生 AGY 会话导入面板与宿主状态诊断面板，完整复用 DSH Web / Desktop、`dsh-Go` 远程客户端及第三方 DSH 插件生态。

---

## 文档导航

- [安装、升级与卸载](docs/install.md)
- [插件设置与宿主操作](docs/host-actions.md)
- [平台与版本兼容范围](docs/compatibility.md)

## 许可证

本项目采用 [MIT License](LICENSE)。第三方组件声明见 [NOTICE](NOTICE)。
