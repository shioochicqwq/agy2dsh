# agy2dsh

通过 Antigravity CLI 提供的官方 ACP 接入 DeepSeek Harness（DSH），将其转化为标准 DSH `LlmAdapter`，把上下文压缩、前端交互、工具调度、权限模式与系统提示词交由 DSH 及其插件生态自由掌控。

架构边界与历史预设说明见 [架构定位与职责边界](docs/architecture-scope.md)。

---

## 安装

### 运行环境

支持：

- DSH `0.3.0-rc.2` 与 `0.3.0-rc.3`（`engines.dsh: ^0.3.0-rc.2`）
- Linux x64（glibc）
- Windows x64
- Android arm64 / Termux（使用 Google 官方 Android NDK arm64 构建）
- Node ^24.22.3 或 >=26.13.1

DSH 版本兼容性以对应 [Release](https://github.com/shioochicqwq/agy2dsh/releases) 的说明为准。

插件直接使用未经修改的官方 `agy`：按「手动指定路径 → 本机已有 `agy` → 托管拉取 Google 官方 manifest 最新正式版并做 SHA-512 校验」解析，不锁旧版本、不修改官方二进制，也不禁用官方自动更新。本机 `agy` 升级后首次启动会用空 seed 会话自动执行 SQLite 契约自检（DDL 白名单 + 核心表结构/protobuf 校验，不兼容时明确抛出 `AGY_SQLITE_SCHEMA_INCOMPATIBLE` / `AGY_SQLITE_PROTOBUF_INCOMPATIBLE`），通过后记录已验证版本，不适配时明确报错提醒同步。

### 从 GitHub Releases 安装（推荐）

从 [GitHub Releases](https://github.com/shioochicqwq/agy2dsh/releases) 下载对应版本的安装产物 `agy2dsh-<version>.tgz`：

1. **登录 AGY**：

   ```sh
   agy acp --login
   ```

2. **安装插件包**：
   - **DSH Web / CLI**：

     ```sh
     dsh plugin --profile web add "./agy2dsh-<version>.tgz"
     ```

     将 `<version>` 替换为下载的插件版本号。

   - **DSH Desktop**：将 `agy2dsh-<version>.tgz` 解压到固定目录，在 **插件 → 添加插件 → 安装第三方插件** 填入解压后 `package/` 目录的绝对路径并点击 **立即启用**。

3. **开始使用**：在模型选择器中选择 **Antigravity (ACP)** 下的模型即可。

### 开发 / 调试时使用

```sh
git clone https://github.com/shioochicqwq/agy2dsh.git
cd agy2dsh
npm install
dsh plugin --profile web add "$(pwd)"
```

更多安装、升级、回退与卸载细节见 [安装说明](docs/install.md)，配置项与导入说明见 [插件设置与宿主操作](docs/host-actions.md)，平台边界见 [兼容范围](docs/compatibility.md)。

---

## 核心功能

### 1. 走出 AGY

- 通过 Antigravity ACP 接入 DSH，复用 AGY 登录状态，自动发现可用模型及推理档位，无需 API Key 或反代服务。
- 通过官方 `--agent agy2dsh-bridge` 参数加载 `config/agents/agy2dsh-bridge.md`，声明 `tools: []` 与 `excludeDefaultComponents: true`，剥离 AGY 官方提示词与内置工具，由 DSH 完整掌控系统提示词。
- 在 `antigravity-acp` 出站边界过滤 DSH 默认系统提示词头 **You are an AI agent powered by DeepSeek Harness.** 和 `harness-dev-context`，使用 AGY 原生 Identity，避免因 DSH 默认身份触发上游 429，不影响其他提供商与自定义身份。

### 2. 使用你喜欢的 Agent Loop / 工具 / 提示词

- 默认支持 DSH 原生四种 Agent 预设。
- 支持并行工具调用、工具懒加载、动态工具更新及多模态工具结果，优化提示词缓存与超长工具输出处理。
- 兼容 DSH 插件生态，可搭配第三方插件使用，自由修改 Agent Loop、提示词及工具集等。

### 3. 接管上下文

- 使用 DSH 压缩器，避免 AGY 静默截断历史，自动适应不同模型的实际上下文容量。
- 针对 AGY ACP 的输入限制，自动将超过 10 KiB 的纯文本工具输出保存为文件并提供预览，支持超长单段文本拆分输入。
- 当压缩器使用 `antigravity-acp` 模型且输入超过 ACP 限制时，自动收缩超长纯文本工具输出，并支持配置可选的非 AGY 压缩回退模型。
- 支持通过官方钩子实现步级上下文管理，避免在轮次中途上下文超限。
- 基于 AGY 的 SQLite 重建历史（重建前校验 SQLite schema 契约），支持会话内切换 AGY / 非 AGY 模型、回退、分叉及跨模型续接。
- 已移除 `dsh-guarded` 二进制修补与旧版副本锁定；官方自动压缩机制仍有小概率被触发，插件保留 90% 安全余量与官方步级钩子，并在漏网触发时按 `compactor.nativeCheckpointPolicy`（`ask` / `dsh-recompact` / `keep-agy`）处理。

### 4. 数据显示

- Token 统计：读取 AGY 实际用量，分别统计输入、输出、缓存读写及推理 Token。
- 额度探测：在 DSH 内查看 AGY 实时额度（*）。

### 5. 权限模式

- 统一使用 DSH 官方三档权限模式，摆脱 AGY 复杂的权限审批。
- Linux 宿主支持可选 bubblewrap（`bwrap`）进程级文件系统隔离，在 `read-only` 缺少可用隔离时拒绝启动。

### 6. 原生会话导入

- 在插件 WebUI 设置页提供「导入原生 AGY 会话」入口，只读扫描 `~/.gemini/<appDataDir>/conversations/*.db`。
- 导入全程只读原库，不创建或保留额外原生副本，直接将前端可见对话与原生工具结果摘要写入 DSH 会话数据库；导入后自动匹配原工作区路径。

---

## 文档导航

- [架构定位与职责边界](docs/architecture-scope.md)
- [安装、升级与卸载](docs/install.md)
- [插件设置与宿主操作](docs/host-actions.md)
- [平台与版本兼容范围](docs/compatibility.md)

## 许可证

本项目采用 [MIT License](LICENSE)。第三方组件声明见 [NOTICE](NOTICE)。
