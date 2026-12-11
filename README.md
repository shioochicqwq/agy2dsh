# agy2dsh

**Antigravity CLI (`agy`) 接入 DeepSeek Harness (DSH) `0.2.3-alpha.3` 的薄适配插件（Bundle）**——不是新 Harness，而是把官方 `agy acp` 接入 DSH 标准 `LlmAdapter` 与 Agent 体系，让 DSH 原生能力与第三方插件生态自然覆盖 Antigravity 会话。

- **版本钉死**：仅面向 **`@deepseek-ai/dsh@0.2.3-alpha.3`**（不提供跨版本抽象层）。
- **零外部运行时依赖**：纯 Node 24 ESM `.mjs`（内置 `node:sqlite` + `node:net`），支持 `dsh plugin add` 安装与 `dsh plugin remove` 干净卸载。
- **两条执行路径，共用 DSH 会话和前端**：DSH Native 保留原生 ReactLoopAgent、工具注册和执行；经 Antigravity 推理时，由 AgyBridgeHost 用 ACP 和原生 MCP 的挂起点交换工具调用与结果，不是直连模型 API。AGY Native 和 AGY Optimized 仍由 AGY 执行循环；DSH 承担正式模式的宿主管理。
- **不实现新远程协议**：上游 DSH Go Remote 与手机 PRoot Local 是独立链路。见 [Remote 验收及限制](docs/research/dsh-go-remote.md) 和 [Local 预检及限制](docs/research/dsh-go-local.md)。

## 正式模式与实验对照

| 模式 | ID | 循环、提示词与工具 | 宿主压缩与权限 |
|---|---|---|---|
| AGY Native | `agy-native` | AGY 原生循环、提示词和工具；DSH 展示本会话 Markdown artifacts | DSH CompactionEngine；原生 ACP 授权请求映射到 DSH，原生工具还受 AGY/宿主进程约束 |
| DSH Native | `standard`、`ptc`、`minimal`、`cordis` | DSH ReactLoopAgent、生成式上游预设、Provider Identity；AGY ACP 仅作推理桥 | 各预设作用域内的 DSH 引擎、工具权限与审批 |
| AGY Optimized | `agy-optimized-preview` | AGY 循环加候选提示词和工具；不宣称优于原版 | 同 AGY Native |
| 实验对照 | `agy-optimized-e2` 等 | 不作为正式产品模式；E2 实验源码冻结 | 不以产品策略改写对照条件 |

**升级与第三方插件。** 新会话用原生四个 ID（继续使用 DSH 自带本地化与模型默认值）。旧 `agy-dsh-*` 会话通过带有 Legacy 标识的兼容项续用，不迁移、不改写会话或现场桥接白名单。部署时，如独立桥接白名单需创建原生模式会话，再由管理员加入对应原生 ID。本分支未改任何现场配置。Cordis 不合并嵌套插件列表，`profile`、`DSH_HOME` 和 `--patch` 仍可整体替换 canonical 配置。同作用域已有同名 `edit` 时，在设置选择 **第三方 edit**，重载配置后由该插件独立注册；也可选 Pi 或 DSH 原生。三种模式均保留 stock `apply_patch`，Minimal 与独立第三方预设不变。alpha.3 的公开工具接口不提供注册来源。插件记录固定上游组件注册的实际定义；Standard 默认延迟其中的次要工具，自定义同名工具不继承该默认。显式 `deferLoading` 优先，`acp.standardAutoDefer: false` 可关闭默认。不会自动接管同名第三方 edit。恢复 stock edit 可用 `node scripts/generate-presets.mjs <dsh-web-app-package-dir> --stock-edit-overlay` 生成覆盖。

**模型身份。** DSH 经 `antigravity-acp` 调用任何模型（包括 Gemini、Claude）时，把完全匹配的上游默认 persona 替换为用户指定的 AGY 1.5.26 generic identity。Creator 的角色附加说明仍保留。不重写未知 persona、不重复注入，不动其他 Provider；没有默认 persona 的辅助调用保持原样，AGY Native 保留原生身份；可在统一插件配置的 `prompt.identity.enabled` 显式关闭。DSH 模式不注入 AGY artifact 指令，也不再给用户消息套一层 `<USER_REQUEST>`。本插件不做限流或配额绕过。

**AGY Native artifacts。** 只读取当前 ACP 会话 UUID 目录下 `userFacing: true` 的 `.md` + `.md.metadata.json`。轮次内检查变化，把有界 Markdown 快照送进 DSH 原生附件与交付卡，不上传其他会话文件、直接发布可变原始路径或改写 AGY 文件。计划评审复用 DSH 的 `plan-review`；仅在当前会话收到可辨认的原生 `exit_plan_mode` 权限请求时，把明确批准翻译成 AGY 的一次性选项。缺少 UI、计划变更或请求无法关联时不批准。纯预览不是批准，HTML、自定义评论线协议和原生 ACP 模式切换均不模拟。真实版本是否发出匹配的评审请求，仍须实机、不耗推理的握手探测，以及恢复额度后的计划实测验证。

---

## 官方 WebUI 设置

在 DSH Web 的已安装插件列表打开 **Antigravity 适配器**。页面显示宿主 CLI 安装状态、可用版本、本机 Google 登录状态和预计 MCP 通道；压缩模型沿用 DSH 模型目录。Pi / 原生 / 第三方 edit 选择需重载配置，独立第三方预设仍各自管理。管理安装、更新和交互登录默认关闭，需宿主明确授予动作和浏览器 Origin；没有交互式宿主终端时只能在宿主终端发起官方登录。详情见[宿主管理与安全边界](docs/host-actions.md)。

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
- **压缩**：DSH Native 保留各自作用域的 `ctx.compaction`。AGY Native 和 Preview 使用当前预设生效的 `CompactionEngine` 服务；第三方引擎可按 DSH 原生预设合成机制替换 `compaction-basic` 行，不需要 agy2dsh 专用适配器。默认包装器在作用域已有压缩服务时不再挂载 Basic。压缩后以 DSH 可见历史与附件引用重建 ACP 会话，主模型选择不由摘要模型替换。`AGY_CLI_AUTO_COMPACT_OVERRIDE=100%` 只是阈值提示，不能作为关闭开关。

### 可选：使用独立补丁副本拦截 AGY 自动 checkpoint

默认关闭，不改变 `acp.executable` 或现有查找顺序。只为正式 AGY ACP 会话及 `antigravity-acp` 主模型请求选择副本；冻结 E2、模型探测、宿主安装/登录和辅助摘要请求继续走原路径。先由宿主管理员验证补丁**只关闭自动 checkpoint**，且适配目标系统/架构，再把副本放入宿主专用、工作区和非信任进程不可写的目录。配置后才能使用 WebUI 开关；路径和摘要不提供浏览器写入能力。

```yaml
compactor:
  interceptNativeAutoCheckpoint: false # 验证副本并配置下列字段后，才显式开启
  nativeCheckpointExecutable: /absolute/path/to/verified/agy-nocompact
  nativeCheckpointSha256: "<该已验证补丁副本的完整 SHA-256>"
```

开启后，每次启动选定的 worker 前检查副本为独立可执行文件且符合 SHA-256 pin；校验失败拒绝启动，不静默回退。pin 只核对字节，不证明补丁语义或平台兼容。副本启动禁用自动更新；插件不下载、生成或覆盖补丁。关闭开关并重载现有会话/宿主所属 profile 即可恢复原路径。

**AGY 1.5.28 A/B：**据宿主操作者实测，独立的 Linux x86-64 八轮 A/B 中，原版出现 **2** 次自动 checkpoint，补丁副本为 **0**。本仓库没有该次运行的原始日志或副本哈希，未在本分支重跑。这不同于上传的 Android aarch64 静态验证副本；两者不能互换。A/B 验证的是原生自动 checkpoint，不是 ACP 出站请求与 DSH 历史的对账，也不是轮内压缩。

### 轮内压缩：交接执行器，不改写模型请求

- **DSH Native（包括 Standard）**：由 alpha.3 的 `BasicCompactionEngine` 监听 `agent/pre-step`，在 DSH 已提交工具结果、准备下一步时压缩。[同轮回归](test/dsh-ecosystem-compat.test.mjs)用真实 DSH 引擎和 token meter、隔离的摘要 fixture 路由及 ACP/MCP 测试 worker，验证主 ACP prompt 仍停在工具挂起点时只调用一次摘要；主桥接根据改写后的 DSH 历史旋转 ACP 会话，保留工具结果并继续**同一个 DSH turn**。它没有改写 AGY 的 HTTP 请求，也不证明同 profile 的第二个 AGY 进程能绕开 presence lock。
- **AGY Native / Preview（可选注入的轮内交接）**：[`openStepLoopback`](src/acp/step-loopback.mjs) 只实现生成请求的屏障：请求到达时不读或改写 `contents`，也不向上游发送；回滚会释放原请求一次。它只接受明确指定的本机 Gemini 兼容端点，不代理 OAuth 或携带凭证的请求；模型发现及 `countTokens` 不受影响，SSE 和上游错误原样转发，不重试。[`_continueAtGeneration`](src/dsh-plugin/acp-agent.mjs) 通过构造参数 `stepBarrier` 显式注入，**默认 worker 不注入**，也没有持续请求体改写。若 owner 在隔离回环上注入屏障，流程是：暂停旧会话的后续生成 → 等本轮**一个**已批准的 `run_command` 产生真实终态 ACP 结果（稳定 `toolCallId`，后台任务已排空）→ 用候选 ACP 会话准备交接 → 调用当前 preset **已有的** `compactIfNeeded('pressure')` 一次（摘要必须走已验证独立的非 AGY 路由）→ 用现有 replay 编码把压缩后的 DSH 历史与一条 `agy-native-handoff` 开发者消息送入候选会话 → 取消并确认旧 prompt 退出、退役屏障、关闭旧会话 → 在**同一个 DSH turn** 里由候选会话继续推理。工具结果在 replay 中是带 `id`/`name` 的 `<tool_result>` 历史文本，不是新会话的 `functionResponse`；工具不会重放，调用 ID 保持 DSH 记录的稳定值。

**原生工具的最小安全替代：**AGY 1.5.28 的 ACP `session/prompt` 跨整个 turn，`session/update` 只是通知，[`agy-acp.mjs`](src/acp/agy-acp.mjs) 的 stdio 客户端也没有逐步 ACK；后台任务文件只作只读状态快照，不是所有权/完成协议。因此交接**只在真实终态结果已经到达后**推进，不伪造错误来触发重试，也不靠取消旧工具来“暂停”。已验证 `session/cancel` 会终止仍运行的原生命令（见下）；在终态结果到达前让新会话接管，需要上游提供不取消工具的 prompt 退役/租约，本仓库没有该接口，也不声称已支持。旧会话暂停期间不设额外的固定秒数：由 hold 住的生成请求、用户取消和已配置的 ACP prompt 超时共同限定，因此真实任务可以继续运行到终态。出现多个调用、非 `bash` 工具、启动态/无 `exit_code` 的 receipt、输出超过 32 KiB、或任务状态不可读时，释放原请求并回退到原来的 prompt 与轮次边界 rebind；已提交摘要不重复生成，不把旧 `functionResponse` 当作新会话能接管的原生调用。

**实测范围（全部为本地 fixture，没有调用线上模型）：**Linux x86-64 原版 AGY 1.5.28 + [现有 Gemini fixture](test/fixtures/real-agy-loopback-smoke.mjs)：
- `--tool-gate`：本地端点收到携带原生工具结果的后续生成后暂不响应；只获一次批准的后台命令在等待期间写入 marker，ACP turn 尚未结束；释放后同一 turn 正常结束，仅一次工具调用。证明等待 HTTP 响应不阻塞该后台任务。
- `--tool-handoff`：先让旧会话在命令仍运行（marker 尚不存在）时挂起其下一次生成；真实 `run_command` 终态经 ACP `tool_call_update` 到达后，只调用一次摘要（fixture 记录 `sourceCalls=1`），候选 ACP 会话收到压缩历史并可继续，旧推理没有被转发（`old-inference-forwarded` 不存在）、候选请求不含 `functionResponse`、命令只执行一次（marker 内容为单个 `x`），整个交接仍在同一个 DSH turn 内（1 个 `turn/start`、2 个 `step/start`、1 个成功 `compaction/end`）。
- `--tool-cancel`：在命令已启动后调用 `session/cancel`，命令在 8 秒观察窗内没有写出 marker，ACP 只得到中断结果。该实测失败说明「取消旧 prompt 但让原生任务继续」不受支持，因此交接必须等真实终态，不能提前迁移。

fixture 已收到这些 HTTP 请求，和 relay 测试验证的「未发往上游」是两个不同断言。上述结果只覆盖本机原版 AGY + fixture；没有对线上模型、真实用户 profile 或生产 worker 做验收。

**仍需 AGY 提供的接口：**绑定 `(worker, session, prompt, step)` 的生成前租约，能原子阻止后续推理而让原生工具继续；稳定任务 ID 与可查询的终态/排空标记；以及**不取消工具**的 prompt 退役确认。得到这些契约前，本实现只在真实终态到达后交接，且不把 loopback 屏障当作原生跨会话 API。若候选在确认切换前失败，释放原请求；若 DSH 已提交但原生交接失败，保留 checkpoint 并显式报告，不把未经对账的旧历史伪装成成功。DSH Native 不依赖该 ACP 扩展：工具由 DSH 管理，已提交的结果按稳定 ID 作为带标签的历史重放；先验证 replay 再退役挂起的 MCP prompt，不直接重放工具或改写模型请求。

### 工具渐进披露与回退策略（AGY 1.5.26 原生单通道 + 1.5.25 回退）
- **默认模式（`acp.progressiveDisclosure: 'native'`, `acp.mcpChannelMode: 'auto'`）**：
  - **DSH 决定急切/延迟，AGY 执行原生渐进披露，DSH 执行工具并保留宿主权限**：
    - Standard 默认延迟可确认来自上游注册的次要工具；其余未声明的工具仍保持急切。所有预设都保留自己的显式披露策略。AGY Native 和冻结 E2 不借用这条 DSH ToolRegistry 路径。
    - **AGY `>= 1.5.26`（`unified` 单通道，自动启用）**：利用 AGY 1.5.26 原生变更（client-configured ACP `mcpServers` 默认延迟加载，支持逐工具 `_meta["antigravity/alwaysLoad"]: true` 显式急切声明），将急切与延迟工具合并到**单个** ACP `session/new` / `session/load` stdio `mcpServers` 桥（`dsh-tools` + 纯 Node [src/acp/mcp-stdio-relay.mjs](./src/acp/mcp-stdio-relay.mjs)），**彻底移除 `--ide-mcp-port` 与 `nc`（netcat）依赖**。急切工具在 `tools/list` 携带 `_meta["antigravity/alwaysLoad"]: true` 直接声明为 `mcp_dsh-tools_<name>`；延迟工具省略该标记，由 AGY 延迟注册并通过 `read_resource`（`mcp-schema://dsh-tools/<tool>.json`）+ `call_mcp_tool` 按需调用；单次 `notifications/tools/list_changed` 即可在同一 PID 上原子刷新急切与延迟工具。
    - **AGY `< 1.5.26`（`dual` 双通道自动回退，或显式设 `acp.mcpChannelMode: 'dual'`）**：保留 1.5.25 实测双通道（`--ide-mcp-port` `ide-tools` 承载急切工具 + ACP stdio `dsh-deferred` 承载延迟工具）。
    - **`excludeDefaultComponents: true` 边界（1.5.26 实测确认）**：`agy2dsh-bridge` 保持 `tools: []` + `excludeDefaultComponents: true`（避免注入 AGY 自身身份、规则、本地工具或 `<artifacts>` 样板）。实测确认 AGY 1.5.26 在此配置下仍省略默认 `<mcp_servers>` 提示词段但原生保留 `call_mcp_tool`/`list_resources`/`read_resource`，因此**仅当存在延迟工具时**向 `_meta.antigravity.systemPrompt.append` 尾部追加紧凑 `<mcp_servers>` 索引段；无延迟工具的会话零额外提示词开销。
- **明确回退路径**：
  - 如需切回旧版 DSH `discover_tools` 路径，可显式配置 `acp.progressiveDisclosure: 'fallback'`，并在 Standard 的 profile 插件列表显式加 `agy2dsh/progressive-tools`、`mode: fallback`。没有 `discover_tools` 时保持工具可用，不静默隐藏。
  - 在默认 `native` 模式下，若 `notifications/tools/list_changed` 热刷新超时或上游 transport 不支持，则自动回退到进程重启 + `session/load` / checkpoint 恢复，不破坏会话可用性。

---

## 权限与客户端

三组模式的实际调用链、原生预设与实验边界见 [第二轮核心审计](docs/research/native-host-services-audit.md)。

- DSH Native 工具仍在 DSH ToolRegistry、权限和审批链内运行。
- AGY Native 与 Preview 通过 DSH 判断可映射的 ACP 权限请求。**只有实际发来的请求能被映射**，不等于对所有原生工具的操作系统级隔离；没有可验证的安全选项时不静默同意。
- DSH WebUI、[DSH Go Remote](docs/research/dsh-go-remote.md) 和 [Android PRoot Local](docs/research/dsh-go-local.md) 有不同能力和验收标准。官方 Remote 的图片附件链路不能证明 Markdown artifact 展示。

### 卸载与回退
```bash
dsh plugin --profile web remove agy2dsh
```

---

## 已知限制与不适用边界（诚实标注）

1. **版本锁定**：目标及离线测试为 `@deepseek-ai/dsh@0.2.3-alpha.3`；不承诺兼容 `0.2.3-alpha.2` 或未来版本。
2. **原版 AGY 内部压缩不能保证关闭**：已知 ACP 接口没有可验证的禁用开关。DSH Native 使用自身作用域的引擎；AGY Native/Preview 由 DSH 计量可见历史并决定压缩，候选会话准备成功后持久化待重放状态，在下一次真实用户请求中重放保留历史与图片，不额外发起 bootstrap 推理，不把旧工具结果提升成系统指令。收到 ACP 原生压缩通知时标记执行上下文失同步，而不是覆盖 DSH 历史；上述 A/B 计数不证明 ACP 通知或历史对账。旧 Native 会话及其私有状态在确认完整迁移前保留。
   - 传输限制：1.5.28 的隔离回环实测中，240,080 字节分为三个 ACP 文本块仍发生主模型出站截断（第三块仅剩 31,929 个填充字符，末尾标记丢失），PNG 完整转发；因此保留 150,000 字节保守传输拒绝保护，不截断 DSH 持久化历史，也不保证该保护阈值对所有版本/模型都充分。
3. **低版本回退才需 `nc`（netcat）**：AGY `>= 1.5.26` 走单通道 `dsh-tools` stdio 桥，**不再需要 `nc` 或 `--ide-mcp-port`**；仅 AGY `< 1.5.26` 或显式 `acp.mcpChannelMode: 'dual'` 时才依赖 `PATH` 中的 `nc`。
4. **不能通用兼容的插件类型（DSH alpha.3 / ACP 边界）**：
   - 直接假设底层 provider 是原生 HTTP SDK（如拦截 `fetch`、强依赖 OpenAI/Anthropic 专属 wire 字段或 vendor-specific `providerOptions` / `toolUpdate: 'addition-only'` wire 协议）的插件；
   - 依赖在 `AGY Native`（原生 AGY 工具循环）内部注入 DSH 工具/提示词的插件——`AGY Native` 保留原生工具循环，需要 DSH 工具生态请使用 DSH Native 或第三方 DSH 预设；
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
# 真实 DSH alpha.3 运行时 + 合成 ACP；直接 HTTP/Typert 不等于 DSH Go Remote 真机。
AGY2DSH_DSH_ALPHA3_DIR=/path/to/alpha3-runtime AGY_BIN=/nonexistent AGY2DSH_DISABLE_LIVE_PROBE=1 npm test
```
