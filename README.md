# agy2dsh

**Antigravity CLI (`agy`) 接入 DeepSeek Harness (DSH) `0.2.3-alpha.3` 的薄适配插件（Bundle）**——不是新 Harness，而是把官方 `agy acp` 接入 DSH 标准 `LlmAdapter` 与 Agent 体系，让 DSH 原生能力与第三方插件生态自然覆盖 Antigravity 会话。

- **版本钉死**：仅面向 **`@deepseek-ai/dsh@0.2.3-alpha.3`**（不提供跨版本抽象层）。
- **零外部运行时依赖**：纯 Node 24 ESM `.mjs`（内置 `node:sqlite` + `node:net`），支持 `dsh plugin add` 安装与 `dsh plugin remove` 干净卸载。
- **双路径极薄架构**：
  1. **DSH 生态路径（`agy2dsh/llm-provider` → 原生 `@deepseek-ai/dsh-agent-loop`）**：注册完整的 DSH `LlmAdapter`（provider `antigravity-acp`），通过官方 `agy acp --agent agy2dsh-bridge` 的双原生 MCP 通道——**急切通道 `--ide-mcp-port`（`ide-tools`）** 与 **延迟通道 ACP `session/new` / `session/load` stdio `dsh-deferred`**——以及 `_meta.antigravity.systemPrompt.append` 动态透传宿主解析后的系统提示词与 `ToolRegistry` 工具，并在同一 `agy acp` 进程内通过原生 `notifications/tools/list_changed` 热刷新动态增删/变更的工具与 schema。所有 **DSH Native 预设**、**内置原生预设**及**任意第三方 DSH 预设 / 工具 / 压缩器插件**均运行在原生 `ReactLoopAgent` 上，**第三方开发者完全无需了解 `agy2dsh`**。
  2. **AGY 原生对照 / 冻结 E2 路径（`agy2dsh/agent-factory` → `AgyAcpAgent`）**：仅对 `agy-native`（无改动的 Antigravity 原生基线）与 `agy-optimized-e2`（实验性冻结 E2 占位）直连原生 ACP Agent，不注入会破坏原生基线的提示词/工具/外部压缩。
- **零新远程协议**：直接复用 DSH `0.2.3-alpha.3` 原生 Session / Approval / AssistantStream / Typert Remote 协议，支持**未魔改上游 [`ccch1mneyyy/dsh-Go`](https://github.com/ccch1mneyyy/dsh-Go)（v1.7.0）**通过 SSH 或 [`liguobao/ds-harness-remote`](https://github.com/liguobao/ds-harness-remote)（0.6.9）接入。

---

## 三组内置 Harness（6 个预设）与第三方 DSH 预设生态

| 组别 | 预设 ID | 执行路径 | 说明与适用边界 |
|---|---|---|---|
| **1. AGY Native** | `agy-native` | `AgyAcpAgent` 直连原生 ACP | 保留原版提示词、工具与压缩；仅在 DSH 侧呈现本会话公开 Markdown artifacts。 |
| **2. DSH Native** | `standard`、`ptc`、`minimal`、`cordis` | 原生 `ReactLoopAgent`，按用户选择调度模型服务 | 从 alpha.3 正式上游派生，保留提示词和全部预设组件；Standard/PTC/Creator 用 Pi `edits[]` 替代同名 edit，仍保留 apply_patch。Minimal 完全跟随上游。 |
| **3. AGY Optimized** | `agy-optimized-e2` | 冻结 E2 对照 | Native read_file + Pi edits[] + DSH write、bash 和 job 工具。 |
| **3. AGY Optimized** | `agy-optimized-preview` | 独立实验候选 | 工具面与 E2 相同，仅更换常驻指引，便于配额恢复后做受控比较。 |
| **第三方 DSH 预设** | 例如 `my-custom-preset` | 原生 `ReactLoopAgent` | 可以使用 Antigravity 模型。保留自己的 persona、工具、显式 deferral 和压缩器；不会被当成 Standard。 |

**升级与第三方插件。** 新会话用原生四个 ID（继续使用 DSH 自带本地化与模型默认值）。旧 `agy-dsh-*` 会话通过带有 Legacy 标识的兼容项续用，不迁移、不改写会话或现场桥接白名单。部署时，如独立桥接白名单需创建原生模式会话，再由管理员加入对应原生 ID。本分支未改任何现场配置。Cordis 不合并嵌套插件列表，`profile`、`DSH_HOME` 和 `--patch` 仍可整体替换 canonical 配置。如自定义列表已挂同名 `edit`，请只保留一个实现（去掉 `agy2dsh-pi-edit`，或换回上游 tool-fs 的 edit）；第三方 preset 无需改动。可以同时用 `acp.standardAutoDefer: false` 关闭 Standard 默认自动延迟，保留工具自己定义的延迟行为。

**模型身份。** 仅在 DSH 经 `antigravity-acp` 调用 Gemini 主会话时，把完全匹配的上游默认 persona 替换为用户指定的 AGY 1.5.26 generic identity。Creator 的角色附加说明仍保留。不重写未知 persona、不重复注入，不动其他 Provider/模型、辅助调用或 AGY Native；可在 `agy2dsh-llm-provider.config.prompt.identity.enabled` 显式关闭。DSH 模式不注入 AGY artifact 指令，也不再给用户消息套一层 `<USER_REQUEST>`。本插件不做限流或配额绕过。

**AGY Native artifacts。** 只读取当前 ACP 会话 UUID 目录下 `userFacing: true` 的 `.md` + `.md.metadata.json`。轮次内检查变化，把有界 Markdown 快照送进 DSH 原生附件与交付卡，不上传其他会话文件、直接发布可变原始路径或改写 AGY 文件。计划评审复用 DSH 的 `plan-review`；仅在当前会话收到可辨认的原生 `exit_plan_mode` 权限请求时，把明确批准翻译成 AGY 的一次性选项。缺少 UI、计划变更或请求无法关联时不批准。纯预览不是批准，HTML、自定义评论线协议和原生 ACP 模式切换均不模拟。真实版本是否发出匹配的评审请求，仍须实机、不耗推理的握手探测，以及恢复额度后的计划实测验证。

---

## AGY 二进制管理、原生 Google 登录与会话一致性

### 1. AGY 二进制检测与受管安装（不擅自覆盖全局环境）
解析优先级（[src/acp/agy-binary.mjs](./src/acp/agy-binary.mjs)）：
1. 显式配置 `acp.executable` 或环境变量 `AGY_BIN` / `PI_AGY_PATH`
2. 宿主机已安装的 `agy`（`PATH` 或 `~/.local/bin/agy`，**严格尊重已安装版本，绝不覆盖**）
3. 插件隔离受管目录 `$DSH_HOME/agy2dsh/bin/<version>/agy`（仅在用户执行 `agy2dsh install-agy` 或显式设置 `acp.autoInstall: true` 且本机未安装 `agy` 时，从 Google 官方 manifest 拉取并强制校验 `https://storage.googleapis.com` 域名与 **SHA-512** 完整性）。

```bash
# 检查 DSH 0.2.3-alpha.3、agy 二进制、Google 登录状态、nc（MCP 桥所需）与 bwrap
node bin/agy2dsh.mjs check

# 可选：若本机未安装 agy，按官方 manifest + SHA-512 安装到隔离受管目录
node bin/agy2dsh.mjs install-agy
```

### 2. Google 原生登录与凭证生命周期（绝不复制明文凭证）
`agy2dsh` **直接复用 AGY 原生凭证存储**（`<geminiDir>/antigravity-cli/antigravity-oauth-token`）与官方终端登录流程，从不读取/复制/记录 `access_token` 或 `refresh_token` 明文：

```bash
# 只读查看当前登录状态（邮箱、过期时间、是否可刷新；绝不输出 token）
node bin/agy2dsh.mjs auth status

# 调起官方 `agy acp --login` 完成 Google OAuth 登录
node bin/agy2dsh.mjs auth login

# 如当前 agy 支持 ACP auth/logout，可登出
node bin/agy2dsh.mjs auth logout
```
未登录时请求会返回标准 DSH `AUTH` 错误并明确提示执行 `agy acp --login`。

### 3. 模型动态发现、Thinking Level 与历史/状态一致性
- **动态发现**：自动探测 `agy acp` 实时暴露的模型列表、图像多模态能力（`inputModalities`）及 `thought_level`（`low` / `medium` / `high` / `xhigh`），同时兼容裸模型 ID + `thought_level` 与带档位后缀的模型 ID（如 `gemini-4-hydrogen-high`），并注册到 DSH `registerConfigurableProviders` / `registerModelDiscovery`。
- **历史一致性与 Checkpoint/Fork/Rewind**（[src/acp/reconcile.mjs](./src/acp/reconcile.mjs)、[src/acp/conversation-store.mjs](./src/acp/conversation-store.mjs)）：
  - 在 `end_turn` 通过 Node 24 内置 `node:sqlite` 只读读取 AGY 会话高水位标记与 `v2:` 前缀指纹，写入 DSH 持久 `AssistantMessage.source.replayState`（不修改 AGY SQLite schema）。
  - 正常续写/工具返回/模型或 Thinking Level 切换走实时 `resume`（保留 prompt cache）；
  - DSH 会话分支/回溯/编辑/进程重启后，自动匹配最近一致的 `replayState` checkpoint 并通过 `VACUUM INTO` 复制截断出新 UUID 分支会话（`restore`），若不可用则退回带 150 KB 安全上限的 `<conversation-checkpoint>` 重放（`fresh`）；
  - DSH 压缩（内置或第三方 `CompactionEngine`）改写表面历史后，自动感知前缀变化并开启干净新原生会话承接摘要；
  - 165 秒 MCP hold-limit 防护避免长耗时 DSH 工具（如人工审批或长命令）撞上 AGY 180 秒 MCP 超时；超过 8 KiB 的工具文本或多模态图像工具结果自动拆分为 ACP `<tool_result>` prompt 块传输；
  - 正常 `session/prompt` 轮次默认不设固定总时限或 30 分钟空闲超时（`acp.turnTimeoutMs: 0`，支持显式配置正毫秒值作为上限），避免长时间命令/静默推理/人工审批等待被误杀；普通 RPC（`initialize`/`session/new`/`session/load`/`session/set_config_option`/`session/close`）、165s MCP hold-limit、10s `session/cancel` 与 4s `shutdown` 仍保留有限超时，子进程退出/EOF 立即报错并可恢复；
  - 模型容量（`context.contextWindow`）直接跟随 AGY `usage_update.size` 实时观测（如 Gemini `1,048,576`、Claude `1,000,000`），避免硬编码覆盖或重复计入 `cachedReadTokens`，并保留压缩后真实 `0` 占用；
  - 辅助调用（压缩摘要、会话标题等 `options.purpose` 请求）在一次性隔离 ACP 会话中运行，绝不污染主会话。

---

## 第三方 DSH 插件生态使用方式

第三方插件开发者**不需要知道 `agy2dsh` 的存在**，只需遵循标准 DSH `0.2.3-alpha.3` 插件规范发布：

```bash
# 1. 安装 agy2dsh
dsh plugin --profile web add /path/to/agy2dsh

# 2. 像平时一样安装任意第三方 DSH 工具、预设或压缩器插件
dsh plugin --profile web add <third-party-tool-plugin>
dsh plugin --profile web add <third-party-preset-plugin>

# 3. 启动 DSH Web
dsh web --host 127.0.0.1 --port 3080
```

- **第三方工具**：只要插件通过标准 `ctx.tools.register(...)` 注册并启用，`agy2dsh` 会从 DSH `GenerateOptions.tools` 及 `ctx.tools` 动态发现并桥接（AGY `>= 1.5.26` 默认通过单通道 `dsh-tools` + per-tool `_meta["antigravity/alwaysLoad"]` 分流急切与延迟工具，零 `--ide-mcp-port` 与零 `nc` 依赖；AGY `< 1.5.26` 自动回退双通道 `--ide-mcp-port` + `dsh-deferred`）；工具执行、审批、权限、超时、多模态结果完全由 DSH 自身负责，运行时动态注册、schema 变更与卸载通过 MCP `notifications/tools/list_changed` 在**同一 ACP 进程 PID** 内热刷新。
- **第三方预设**：用户在 DSH 预设选择器选中该第三方预设，再将模型选为 `Antigravity (ACP)` 下任意模型即可；完整继承该预设解析后的系统提示词、工具和隔离组件。
- **第三方压缩器与原生阈值协调**：DSH Native 与第三方预设直接使用各自作用域内的 `ctx.compaction`（内置或第三方 `CompactionEngine`）与 `/compact` 命令，不硬编码 basic compactor。启用宿主/外部压缩的路径会向子进程传递 AGY `1.5.15+` 官方文档记录的最高合法比例 `AGY_CLI_AUTO_COMPACT_OVERRIDE=100%`（可通过 `compactor.nativeAutoCompactOverride: ""` 关闭；**AGY Native 默认基线 `compactor.mode: native` 不覆盖**，保留用户原环境与原生行为）。实测 `agy 1.5.26` 中该环境变量在 `agy -p` 生效，但在 `agy acp` 路径尚未观察到序列化拦截效果，因此既有外部/宿主压缩器优先触发策略保持不变。`AGY Native` 显式开启 `compactor.mode: external` 时仅在 `end_turn` 安全边界执行带失败回滚的外部轮换，并在轮换后向标准 DSH `request/context` 写入真实 `usedTokens: 0`。

### 工具渐进披露与回退策略（AGY 1.5.26 原生单通道 + 1.5.25 回退）
- **默认模式（`acp.progressiveDisclosure: 'native'`, `acp.mcpChannelMode: 'auto'`）**：
  - **DSH 决定急切/延迟，AGY 执行原生渐进披露，DSH 执行工具并保留宿主权限**：
    - `standard`（包括旧兼容 ID） 默认仅将内置长尾 Standard 工具标记为延迟（核心编码工具与第三方工具默认急切）；`ptc`/`minimal`/`cordis`/原生预设/第三方预设均不套用 Standard 策略，仅尊重工具自身显式声明的 `deferLoading: true`；`agy-native` 与 `agy-optimized-e2` 保持不变。
    - **AGY `>= 1.5.26`（`unified` 单通道，自动启用）**：利用 AGY 1.5.26 原生变更（client-configured ACP `mcpServers` 默认延迟加载，支持逐工具 `_meta["antigravity/alwaysLoad"]: true` 显式急切声明），将急切与延迟工具合并到**单个** ACP `session/new` / `session/load` stdio `mcpServers` 桥（`dsh-tools` + 纯 Node [src/acp/mcp-stdio-relay.mjs](./src/acp/mcp-stdio-relay.mjs)），**彻底移除 `--ide-mcp-port` 与 `nc`（netcat）依赖**。急切工具在 `tools/list` 携带 `_meta["antigravity/alwaysLoad"]: true` 直接声明为 `mcp_dsh-tools_<name>`；延迟工具省略该标记，由 AGY 延迟注册并通过 `read_resource`（`mcp-schema://dsh-tools/<tool>.json`）+ `call_mcp_tool` 按需调用；单次 `notifications/tools/list_changed` 即可在同一 PID 上原子刷新急切与延迟工具。
    - **AGY `< 1.5.26`（`dual` 双通道自动回退，或显式设 `acp.mcpChannelMode: 'dual'`）**：保留 1.5.25 实测双通道（`--ide-mcp-port` `ide-tools` 承载急切工具 + ACP stdio `dsh-deferred` 承载延迟工具）。
    - **`excludeDefaultComponents: true` 边界（1.5.26 实测确认）**：`agy2dsh-bridge` 保持 `tools: []` + `excludeDefaultComponents: true`（避免注入 AGY 自身身份、规则、本地工具或 `<artifacts>` 样板）。实测确认 AGY 1.5.26 在此配置下仍省略默认 `<mcp_servers>` 提示词段但原生保留 `call_mcp_tool`/`list_resources`/`read_resource`，因此**仅当存在延迟工具时**向 `_meta.antigravity.systemPrompt.append` 尾部追加紧凑 `<mcp_servers>` 索引段；无延迟工具的会话零额外提示词开销。
- **明确回退路径**：
  - 如需切回旧版 DSH `discover_tools` 路径，可显式配置 `acp.progressiveDisclosure: 'fallback'`，并在 Standard 的 profile 插件列表显式加 `agy2dsh/progressive-tools`、`mode: fallback`。没有 `discover_tools` 时保持工具可用，不静默隐藏。
  - 在默认 `native` 模式下，若 `notifications/tools/list_changed` 热刷新超时或上游 transport 不支持，则自动回退到进程重启 + `session/load` / checkpoint 恢复，不破坏会话可用性。

---

## 正交配置、权限与未魔改 `dsh-Go` 远程接入

### 权限预设（作用于 `AGY Native` / 冻结 `E2`；DSH 生态路径下的工具由 DSH 自身权限与审批系统管辖）
| 预设 | 行为 |
|---|---|
| `workspace-write`（默认） | `agy acp --stdio --sandbox`，原生 ACP `session/request_permission` 走 DSH `ctx.approval`，无审批服务时 fail-closed，绝不静默升权。 |
| `danger-full-access` | 需显式 `confirmDanger: true` 后启用 `--dangerously-skip-permissions`；外部压缩器永不继承全权。 |
| `read-only` | 仅在 `permission.sandbox.enabled: true` 且存在 `bwrap` 时通过 `bubblewrap` 只读挂载启用；不可用时报错拒绝。 |

### 未魔改上游 `dsh-Go` 远程接入
上游仓库：`https://github.com/ccch1mneyyy/dsh-Go`（已核对 `v1.7.0`）：
- **SSH 隧道**：在 `dsh-Go`「设置 → 远程主机 → 添加 SSH 主机」直连本机 `dsh web`（默认 `3080`）。
- **DSH Remote（Noise_IK E2EE Relay / WebRTC）**：同 profile 并行安装 `dsh plugin --profile web add ds-harness-remote`（上游 `liguobao/ds-harness-remote` 0.6.9）。

### 卸载与回退
```bash
dsh plugin --profile web remove agy2dsh
```

---

## 已知限制与不适用边界（诚实标注）

1. **版本锁定**：仅支持并实测 `@deepseek-ai/dsh@0.2.3-alpha.3`；不承诺兼容 `0.2.3-alpha.2` 或未来版本。
2. **AGY 内部压缩无法通过 ACP 关闭**：`agy 1.5.25` 未暴露禁用其内部自动压缩的 CLI 参数或 `session/set_config_option` 开关。DSH 生态路径通过 DSH `ctx.compaction`（建议将 DSH 压缩阈值设为低于 AGY 内部阈值）优先触发宿主压缩并在下一轮自动轮换新原生会话，但无法从协议层保证 AGY 永不触发自身压缩。
3. **低版本回退才需 `nc`（netcat）**：AGY `>= 1.5.26` 走单通道 `dsh-tools` stdio 桥，**不再需要 `nc` 或 `--ide-mcp-port`**；仅 AGY `< 1.5.26` 或显式 `acp.mcpChannelMode: 'dual'` 时才依赖 `PATH` 中的 `nc`。
4. **不能通用兼容的插件类型（DSH alpha.3 / ACP 边界）**：
   - 直接假设底层 provider 是原生 HTTP SDK（如拦截 `fetch`、强依赖 OpenAI/Anthropic 专属 wire 字段或 vendor-specific `providerOptions` / `toolUpdate: 'addition-only'` wire 协议）的插件；
   - 依赖在 `AGY Native`（原生 AGY 工具循环）内部注入 DSH 工具/提示词的插件——`AGY Native` 刻意保持无改动基线，需要 DSH 生态插件请使用 DSH Native 或第三方 DSH 预设；
   - 需要模型输出非文本/非工具块（例如原生音频流或提供商私有 server-side tool 协议）的插件（`agy 1.5.26` 声明 `promptCapabilities: { image: true, audio: false, embeddedContext: true }`）。
5. **AGY 1.5.26 MCP 协议边界与热刷新细节**：
   - `agy 1.5.26` 默认单进程 ACP 已支持 `mcpCapabilities.http: true` 与 client `mcpServers` 逐工具 `_meta["antigravity/alwaysLoad"]`；`agy2dsh` 采用纯 Node stdio 桥（`mcp-stdio-relay.mjs`）以在无需 HTTP SSE 长连接的前提下天然支持双向 `notifications/tools/list_changed` 热刷新与同名冲突回退识别。
   - `excludeDefaultComponents: true` 下 AGY 1.5.26 仍省略 `<mcp_servers>` 默认提示词段（但原生保留 `call_mcp_tool`/`read_resource`/`list_resources`）；当且仅当存在延迟工具时，`agy2dsh` 向 `_meta.antigravity.systemPrompt.append` 尾部追加紧凑 `<mcp_servers>` 索引段。
   - AGY 按 `session/prompt` turn 冻结工具声明快照：`notifications/tools/list_changed` 会在同一 PID 内立即刷新 `tools/list`，新工具/新 schema 在下一个 `session/prompt` 生效；若工具在挂起执行期间动态改写了 `ctx.tools`，桥接层会优雅摘除当前挂起 turn 并以新 `session/prompt` 投递工具结果（仍保持**同一 PID 与同一会话、0 次进程重启**）。
6. **旧 remote 适配器会话与权限边界**：
   - 旧 remote 适配器的会话以移动投影格式存于其私有会话库（与 AGY 原生 SQLite `.db` 绑定），无法在不伪造 `session.v4` 历史的前提下无损导入 DSH 时间线；迁移期建议保留 `dsh-agy-remote.service` 作为旧会话只读/兼容通道，新会话直接在 DSH + `agy2dsh` 创建。
   - 旧 remote 适配器的 unit 显式设置 `NoNewPrivileges=yes`（`/proc/<pid>/status` 中 `NoNewPrivs: 1`），因此其下子进程无法执行 `sudo`；迁移至 `dsh-web`（`NoNewPrivs: 0`）后，工具权限严格遵循 DSH 用户选择的权限模式、审批服务与原有宿主授权，绝不通过修改 `sudoers` 或关闭沙箱来静默升权。
7. **实验性 E2 / Android 真机 / 并发状态目录**：`agy-optimized-e2` 仍为冻结实验占位；当前 headless Linux 环境未做 `dsh-Go` Android 真机及公网 Relay 联调；共享默认 `~/.gemini` 时请避免并发运行其他持有 presence lock 的 AGY 进程（并行场景请配置独立 `acp.geminiDir`）。
8. **DSH Web profile 与 `@deepseek-ai/dsh-harness-dev-context`**：实测 `dsh web` 默认挂载的 `@deepseek-ai/dsh-harness-dev-context`（面向 DSH 源码开发者的 Web GUI 提示段）在 DSH Native 模式下通过 AGY 1.5.26 上游转发时会触发上游 `HTTP 429 RESOURCE_EXHAUSTED`。非 DSH 源码开发的生产 `web` profile 建议按 DSH 官方文档在 `cordis.patch.yml` 中显式禁用该行（`- id: harness-dev-context` / `disabled: true`），不会修改既有会话的历史提示词。

---

## 许可证与归属

见 [LICENSE](./LICENSE)（AGPL-3.0-only）与 [NOTICE](./NOTICE)（完整保留私有 dsh-mobile-remote 快照、`can1357/oh-my-pi`、私有 Pareto 快照、`earendil-works/pi`、`@deepseek-ai/dsh-compaction-basic`、`patlux/pi-antigravity-thin-client` 等原始路径、提交哈希与许可证）。


## 维护者：重新生成与离线验证

本插件应装在带上游四个 Web presets 的 DSH 0.2.3-alpha.3 profile，且位于 Web bundle 后。生成器以已安装的 `@deepseek-ai/dsh-web-app` 为源，只改有冲突的 edit 行，保留完整上游配置（包括 `!!js`、分组、提示词与平台开关）。升级宿主时先审阅生成差异，再打包：

```sh
node scripts/generate-presets.mjs /path/to/node_modules/@deepseek-ai/dsh-web-app
node scripts/generate-presets.mjs /path/to/node_modules/@deepseek-ai/dsh-web-app --check
AGY_BIN=/nonexistent npm test
# 有 DSH alpha.3 本地依赖，且 PATH 可用 npm / pnpm 时，再验真实 DSH Web + dsh-Go 协议。
AGY2DSH_DSH_ALPHA3_DIR=/path/to/alpha3-runtime AGY_BIN=/nonexistent AGY2DSH_DISABLE_LIVE_PROBE=1 npm test
```
