# agy2dsh

agy2dsh 是 DeepSeek Harness（DSH）的 Antigravity ACP 适配插件，通过官方 ACP 协议与扩展机制，实现 Antigravity 与 DSH 工具生态、会话管理及交互界面的集成。插件通过 Antigravity CLI（`agy acp`）将 Antigravity 的模型能力注册为标准 DSH `LlmAdapter`，上下文压缩、前端交互、工具调度、权限模式与系统提示词由 DSH 及其插件生态提供和管理。

架构边界与历史预设说明见 [架构定位与职责边界](docs/architecture-scope.md)。

---

## 安装

### 运行环境

支持：

- DSH `0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4` 与 `0.3.0-rc.5`；新增 `0.4.0-alpha.1` 预览兼容（`engines.dsh: ^0.3.0-rc.2 || 0.4.0-alpha.1`）。其他 0.4 版本须重新验证。
- Linux x64（glibc）
- Windows x64
- Android arm64 / Termux（使用 Google 官方 Android NDK arm64 构建）
- Node ^24.22.3 或 >=26.13.1

DSH 版本兼容性以对应 [Release](https://github.com/shioochicqwq/agy2dsh/releases) 的说明为准。

插件会自动查找并匹配本地 AGY；若未安装 AGY CLI，则按官方来源下载并安装。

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

### 1. Antigravity ACP 集成

- 通过 Antigravity ACP 接入 DSH，复用 AGY 登录状态，自动发现可用模型及推理档位，无需 API Key 或反向代理服务。
- 通过官方 `--agent agy2dsh-bridge` 参数加载 `config/agents/agy2dsh-bridge.md`，使用官方 Custom Agent 的 `tools: []` 与 `excludeDefaultComponents: true` 配置来控制 AGY 默认提示词与内置工具；会话中的具体系统提示词和工具由 DSH 提供和管理。
- 在 `antigravity-acp` 出站边界过滤 DSH 默认系统提示词头 **You are an AI agent powered by DeepSeek Harness.** 和 `harness-dev-context`，使用 AGY 原生 Identity，避免因 DSH 默认身份触发上游 429，不影响其他提供商与自定义身份。

### 2. Agent Loop、工具与提示词

- 默认支持 DSH 原生四种 Agent 预设。
- 支持并行工具调用、工具懒加载、动态工具更新及多模态工具结果，优化提示词缓存与超长工具输出处理。
- 兼容 DSH 插件生态，可与第三方插件配合使用，并支持修改或替换 Agent Loop、提示词及工具集。

### 3. 上下文同步与管理

- 使用 DSH 压缩器管理上下文，适配不同模型的实际上下文容量，减少 AGY 静默截断历史的情况。
- 针对 AGY ACP 的输入限制，自动将超过 10 KiB 的纯文本工具输出保存为文件并提供预览，支持超长单段文本拆分输入。
- 当压缩器使用 `antigravity-acp` 模型且输入超过 ACP 限制时，自动收缩超长纯文本工具输出，并支持配置可选的非 AGY 压缩回退模型。
- 支持通过官方步级钩子进行轮次内上下文管理，降低中途上下文超限的风险。
- 基于 AGY 的 SQLite 重建历史，支持会话内切换 AGY / 非 AGY 模型、回退、分叉及跨模型续接。
- AGY 自动压缩机制仍可能被触发；插件保留 90% 安全余量与官方步级钩子，以优先触发 DSH 压缩，并支持在 AGY 自动压缩生成检查点后移除该检查点，由 DSH 重新压缩。

### 4. 数据显示

- Token 统计：读取 AGY 实际用量，分别统计输入、输出、缓存读写及推理 Token。
- 额度探测：在插件设置的「宿主 CLI」中查询 AGY 账号各模型组的剩余额度及重置时间；使用官方 `agy usage --json`，不发起模型推理。需 AGY 1.5.22+，并由宿主[启用额度查询](docs/host-actions.md#宿主-cli-与管理权限)。

### 5. 权限模式

- 与 DSH 权限系统集成：使用 DSH 官方三档权限模式，权限策略由 DSH 管理，并通过参数映射应用于 AGY 调用。
- Linux 宿主支持可选 bubblewrap（`bwrap`）进程级文件系统隔离，在 `read-only` 缺少可用隔离时拒绝启动。

### 6. 原生会话导入

- 在插件 WebUI 设置页提供「导入原生 AGY 会话」入口，只读扫描 `~/.gemini/<appDataDir>/conversations/*.db`。
- 直接将前端可见对话与原生工具结果摘要写入 DSH 会话数据库；导入后自动匹配原工作区路径。

---

## 文档导航

- [架构定位与职责边界](docs/architecture-scope.md)
- [安装、升级与卸载](docs/install.md)
- [插件设置与宿主操作](docs/host-actions.md)
- [平台与版本兼容范围](docs/compatibility.md)

## 许可证

本项目采用 [MIT License](LICENSE)。第三方组件声明见 [NOTICE](NOTICE)。
