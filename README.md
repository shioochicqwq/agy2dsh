# agy2dsh

**agy2dsh** 将官方 `agy acp` 接入 DeepSeek Harness (DSH) 的 `LlmAdapter` 和 Agent 体系。目标是 DSH `0.3.0-rc.2` 的 **Web profile**，包括保留四个原生编码预设的派生 profile。

[安装、升级与卸载](docs/install.md) · [平台和版本兼容矩阵](docs/compatibility.md) · [发布清单](docs/release-checklist.md)

- **版本要求**　`agy2dsh@0.2.2` 仅支持 **`@deepseek-ai/dsh@0.3.0-rc.2`**。升级和回退都需要将插件与宿主配对。
- **运行条件**：Node `^24.22.3 || >=26.13.1`，需 `node:sqlite`、子进程、stdio 和本机回环。无额外 npm 运行时依赖。CLI 插件安装需要 pnpm，推理需要 AGY。卸载保留会话和受管二进制。
- **验证范围**　rc.2 的离线回归针对 Linux x64。此前 Windows x64 的 [PowerShell 工具](docs/install.md#windows-上的-agy-optimized)、Desktop 和 AGY 1.5.30 初始化记录对应旧版本。rc.2 的真实 AGY 推理、Windows、macOS、Android 和 DSH Go 真机仍待验。
- **shell 跟随宿主**：AGY Optimized 读取 DSH 公开的 `ctx.shell.program` 决定工具名、提示词和执行器；Windows 上暴露 `pwsh` 并复用上游 PowerShell 执行器，Unix 仍是 Bash，冻结 E2 工具面不变。
- **两条执行路径，共用 DSH 会话和前端**：DSH Native 保留原生 ReactLoopAgent、工具注册和执行；经 Antigravity 推理时，由 AgyBridgeHost 用 ACP 和原生 MCP 的挂起点交换工具调用与结果，不是直连模型 API。AGY Native 和 AGY Optimized 仍由 AGY 执行循环；DSH 承担正式模式的宿主管理。
- **不实现新远程协议**：上游 DSH Go Remote 与手机 PRoot Local 是独立链路。见 [Remote 验收及限制](docs/research/dsh-go-remote.md) 和 [Local 预检及限制](docs/research/dsh-go-local.md)。

## 正式模式与实验对照

| 模式 | ID | 循环、提示词与工具 | 宿主压缩与权限 |
|---|---|---|---|
| AGY Native | `agy-native` | AGY 原生循环、提示词和工具；DSH 展示本会话 Markdown artifacts | DSH CompactionEngine；原生 ACP 授权请求映射到 DSH，原生工具还受 AGY/宿主进程约束 |
| DSH Native | `standard`、`ptc`、`minimal`、`cordis` | DSH ReactLoopAgent、生成式上游预设、Provider Identity；AGY ACP 仅作推理桥 | 各预设作用域内的 DSH 引擎、工具权限与审批 |
| AGY Optimized | `agy-optimized-preview` | AGY 循环加候选提示词和工具；不宣称优于原版 | 同 AGY Native |
| 实验对照 | `agy-optimized-e2` 等 | 不作为正式产品模式；E2 实验源码冻结 | 不以产品策略改写对照条件 |

**新建会话。** 正式目录提供 Standard、PTC、Minimal、Creator（`cordis`）、AGY Native 和 AGY Optimized。前四项沿用 DSH 本地化和模型默认值，在模型选择器中选 `antigravity-acp` 即可接入 AGY。Web 开启“编码工具”时可选六项，关闭时 DSH 会隐藏 PTC 和 Minimal。另有上游原生 `chat`，第三方预设照常追加。DSH 设置页按上游规则把四个原生预设归为内置，两个 AGY 预设归为自定义。

**历史兼容。** `0.3.0-rc.2` 的预设声明仍没有 `hidden` 或别名字段。[插件入口](src/index.mjs)继续用 Cordis `ctx.accessor` 在 `agentPresets/list` 返回前排除 `agy-dsh-standard`、`agy-dsh-ptc`、`agy-dsh-minimal`、`agy-dsh-cordis` 和 `agy-optimized-e2`。若旧默认值指向这些 ID，仅在读取默认值时映射到对应原生模式或 `agy-optimized-preview`，不写回配置。完整注册表、显式 ID 解析和挂载仍可用，按原会话的预设投影恢复。旧会话可回显原始 ID。显式指定兼容 ID 的客户端仍可调用它们，目录过滤不承担访问控制。

**RCM 目录。** 独立的 `rcm-dev-agent-bridge` 读取宿主 `agentPresets.list()` 全表并与 `config.presets` 取交集，RCM 服务端再按自己的 `bridge.presets` 过滤。同步正式新建目录需在 RCM 侧单独核对两处配置，保留获准的第三方项和已有会话绑定。此 bundle 不会修改这些配置。

**第三方插件。** Cordis 不合并嵌套插件列表，`profile`、`DSH_HOME` 和 `--patch` 仍可整体替换 canonical 配置。同作用域已有同名 `edit` 时，在设置选择 **第三方 edit**，重载配置后由该插件独立注册；也可选 Pi 或 DSH 原生。三种模式均保留 stock `apply_patch`，Minimal 与独立第三方预设不变。`0.3.0-rc.2` 的公开工具接口仍不提供注册来源。插件记录固定上游组件注册的实际定义；Standard 默认延迟其中的次要工具，自定义同名工具不继承该默认。显式 `deferLoading` 优先，`acp.standardAutoDefer: false` 可关闭默认。不会自动接管同名第三方 edit。恢复 stock edit 可用 `node scripts/generate-presets.mjs <dsh-web-app-package-dir> --stock-edit-overlay` 生成覆盖。

**模型身份。** DSH 经 `antigravity-acp` 调用任何模型（包括 Gemini、Claude）时，把完全匹配的上游默认 persona 替换为用户指定的 AGY 1.5.26 generic identity。Creator 的角色附加说明仍保留。不重写未知 persona、不重复注入，不动其他 Provider；没有默认 persona 的辅助调用保持原样，AGY Native 保留原生身份；可在统一插件配置的 `prompt.identity.enabled` 显式关闭。DSH 模式不注入 AGY artifact 指令，也不再给用户消息套一层 `<USER_REQUEST>`。本插件不做限流或配额绕过。

### 在同一会话切换模型

预设决定执行循环、提示词和工具。模型选择器决定下一轮的 provider、model 和 reasoning effort。正在执行的轮次会用原选择完成已发出的工具和后续推理。切换前请确认新提供商有权接收保留的历史、工具结果、附件、当前系统提示词和工具定义。

| 预设 | 选 `antigravity-acp` | 选其他已注册的 DSH provider |
|---|---|---|
| Standard、PTC、Minimal、Creator | `ReactLoopAgent` 通过 AGY 适配器推理 | `ReactLoopAgent` 调用该 provider 的 DSH 适配器 |
| `agy-native` | 原生 AGY 进程和登录 | 原生 AGY 循环生成请求，DSH 适配器负责推理 |
| `agy-optimized-preview` | Preview 提示词、原生读取和会话级 MCP 工具，按设置应用 AGY 身份 | 同一 Preview 策略和工具，使用 Preview 默认开场及用户 persona |

两个 AGY 预设通过 ACP 的 `systemPrompt.append` 携带 DSH 作用域内的 persona 前后缀。Preview 的 MCP 服务只注册在当前会话，工具名可能带 AGY 分配的后缀。历史 `agy-optimized-e2` 只支持原 AGY provider。

对于外部模型，插件在 Gemini 数据目录下的 `agy2dsh/dsh-provider` 保存独立的 AGY 工作进程数据。内置的本机回环接口只接受持有当前进程随机标识的请求。它按轮次标记、系统段和工具声明识别主推理，使用 `ctx.llm.prepareCall` 解析并调用所选适配器。无需填写 `nativeStepEndpoint` 或给 AGY 提供外部模型密钥。AGY 的标题、子代理及其他未识别请求在本地拒绝。DSH 压缩继续走摘要模型。该传输实测使用 AGY 1.5.28 的 Gemini SSE 格式，协议变化、模型能力不符或上游拒绝会使该轮出错。

切换 provider、外部模型或身份时，DSH 会话 ID 保持不变。插件在内部创建新的 ACP 会话，从 DSH 当前保留的历史重建上下文，包括已提交的摘要、工具调用、结果和图片。旧推理块和供应商私有状态不会作为用户文本交给新模型。已完成工具只作为历史出现。后台工作尚未结束时先用原模型完成收尾，Preview 的后台作业需收取最终 `job_output`。外部模型推理失败会报告原错误，下一轮可以重新选择模型。摘要遗漏的信息无法从摘要恢复。

### AGY 1.5.28 的结构化历史

AGY Native、Optimized Preview 和 DSH Native 的 `antigravity-acp` 适配器在需要重建时共享 [SQLite 投影](./src/acp/native-history.mjs)。AGY 通过 ACP v1 握手声明 `loadSession`，版本和空库结构必须匹配。插件请求当前 worker 创建空会话并关闭，在私有副本的事务中写入历史。代理定义、工具范围和工作目录来自本次启动。插件按字段绑定新的会话 ID 和轨迹 ID，保留正文中的原路径、示例和工具参数。活动会话库只读。不会用占位问题初始化模型。

每条用户或助手消息保留独立步骤。并行工具调用和对应结果保留 ID、名称、参数、错误状态和图片。原生 ACP 分次上报的同批调用会合并回一条模型步骤。会话中间的 system 和 developer 更新带来源标签。已卸载的图片保留 DSH 的省略标记。附件无法解析、调用未配对、无法表示的内容或单步过大时会明确报错。导入后只发送本轮输入。工具结果触发的恢复会附一条继续当前任务的提示。

导入时核对 SQLite 回读、两份正文、工具和图片，保存 `kind=imported` 的独立校验记录。首次推理前 `gen_metadata` 和 `executor_metadata` 都为空。重启验证历史摘要值、路由绑定、工作目录、表结构和库指纹。记录失效时从 DSH 重建。开始生成后沿用已有的已完成 checkpoint 条件。压缩提交后切换失败可沿用已保存的 DSH 摘要恢复，原有会话保留。AGY 内部格式不属于稳定 ACP 接口，遇到不同的 1.5.28 表结构会停止导入。其它版本继续使用有预算保护的文本路径。

维护者可在隔离测试目录运行 `test/fixtures/orthogonal-live.mjs A` 及 B、C、D。用 rc.2 的 Node 启动，传入 `DSH_INSTALL_DIR`、`DSH_PROFILE_DIR`、`AGY_BIN` 和已登录的独立 `AGY_TEST_GEMINI_DIR`。测试使用已有的 DeepSeek Flash 配置，A 还需要配置好的本地 Magpie GPT 路由。它会发出计费请求并在临时工作区读写测试文件。普通回归不运行此入口。

**AGY Native artifacts。** 只读取当前 ACP 会话 UUID 目录下 `userFacing: true` 的 `.md` + `.md.metadata.json`。轮次内检查变化，把有界 Markdown 快照送进 DSH 原生附件与交付卡，不上传其他会话文件、直接发布可变原始路径或改写 AGY 文件。计划评审复用 DSH 的 `plan-review`；仅在当前会话收到可辨认的原生 `exit_plan_mode` 权限请求时，把明确批准翻译成 AGY 的一次性选项。缺少 UI、计划变更或请求无法关联时不批准。纯预览不是批准，HTML、自定义评论线协议和原生 ACP 模式切换均不模拟。真实版本是否发出匹配的评审请求仍需计划实测，初始化握手不能证明这一点。

---

## 官方 WebUI 设置

在 DSH Web 的已安装插件列表打开 **Antigravity 适配器**。页面显示宿主 CLI 安装状态、可用版本、本机 Google 登录状态和预计 MCP 通道；压缩模型沿用 DSH 模型目录。Pi / 原生 / 第三方 edit 选择需重载配置，独立第三方预设仍各自管理。管理安装、更新和交互登录默认关闭，需宿主明确授予动作和浏览器 Origin；没有交互式宿主终端时只能在宿主终端发起官方登录。详情见[宿主管理与安全边界](docs/host-actions.md)。

**压缩回退模型。** 当 `antigravity-acp` 的摘要请求超过 AGY 重放预算时，适配器会把同一份待摘要历史交给回退模型。设置中可选择非 AGY 模型，保存时一起写入 `compactor.fallbackProvider` 和 `compactor.fallbackModel`。选“宿主默认模型”会清除两项，使用宿主默认路由。若默认路由也是 AGY 或不可用，则保留超限错误。该行为不更改会话主模型。使用前请确认回退提供商可以处理这些历史数据。

## AGY 二进制管理、原生 Google 登录与会话一致性

### 1. AGY 二进制检测与受管安装（不擅自覆盖全局环境）
解析优先级（[src/acp/agy-binary.mjs](./src/acp/agy-binary.mjs)）：
1. 显式配置 `acp.executable` 或环境变量 `AGY_BIN` / `PI_AGY_PATH`
2. 宿主机已安装的 `agy`（`PATH`、`~/.local/bin/agy`，Windows 查 `agy.exe` 并检查 `%LOCALAPPDATA%\agy\bin\agy.exe`）
3. 插件隔离受管目录 `$DSH_HOME/agy2dsh/bin/<version>/agy`（仅在用户执行 `agy2dsh install-agy` 或显式设置 `acp.autoInstall: true` 且本机未安装 `agy` 时，从 Google 官方 manifest 拉取并强制校验 `https://storage.googleapis.com` 域名与 **SHA-512** 完整性）。

```bash
# 检查宿主版本、AGY 路径、登录状态及可选的 nc 和 bwrap
node bin/agy2dsh.mjs check

# 可选：若本机未安装 agy，按官方 manifest + SHA-512 安装到隔离受管目录
node bin/agy2dsh.mjs install-agy
```

### 2. Google 原生登录与凭证生命周期（绝不复制明文凭证）
登录由 AGY 官方终端处理。`check` 和 `auth status` 会在宿主本地读取并解析原生凭据文件，检查令牌是否存在及过期时间，不输出令牌。命令行结果可能包含邮箱和本机路径，请勿直接贴进公开日志。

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
  - 在工具调用挂起时和 `end_turn` 时通过 Node 24 内置 `node:sqlite` 只读读取 AGY 会话高水位标记与 `v2:` 前缀指纹，写入 DSH 持久 `AssistantMessage.source.replayState`。AGY 在轮末返回独占末行的 HTTP 错误时，轮次标记为失败，已提交的工具检查点可用于后续恢复。
  - 正常续写/工具返回/模型或 Thinking Level 切换走实时 `resume`（保留 prompt cache）；
  - DSH 分支、回溯、编辑或进程重启后，匹配最近一致的 `replayState` checkpoint，通过 `VACUUM INTO` 复制并截断出新 UUID 分支。无法验证分支、代理不符或尾部还有多条历史时，1.5.28 从当前 DSH 消息重建。
  - DSH 压缩（内置或第三方 `CompactionEngine`）改写表面历史后，自动感知前缀变化并开启干净新原生会话承接摘要；
  - 165 秒 MCP hold-limit 防护避免长耗时 DSH 工具（如人工审批或长命令）撞上 AGY 180 秒 MCP 超时；超过 8 KiB 的工具文本或多模态图像工具结果自动拆分为 ACP `<tool_result>` prompt 块传输；
  - 正常 `session/prompt` 轮次默认不设固定总时限或 30 分钟空闲超时（`acp.turnTimeoutMs: 0`，支持显式配置正毫秒值作为上限），避免长时间命令/静默推理/人工审批等待被误杀；普通 RPC（`initialize`/`session/new`/`session/load`/`session/set_config_option`/`session/close`）、165s MCP hold-limit、10s `session/cancel` 与 4s `shutdown` 仍保留有限超时，子进程退出/EOF 立即报错并可恢复；
  - 模型容量（`context.contextWindow`）直接跟随 AGY `usage_update.size` 实时观测（如 Gemini `1,048,576`、Claude `1,000,000`），避免硬编码覆盖或重复计入 `cachedReadTokens`，并保留压缩后真实 `0` 占用；
  - 辅助调用（压缩摘要、会话标题等 `options.purpose` 请求）在一次性隔离 ACP 会话中运行，绝不污染主会话。

---

## 第三方 DSH 插件生态使用方式

第三方插件开发者**不需要知道 `agy2dsh` 的存在**，只需遵循标准 DSH `0.3.0-rc.2` 插件规范发布：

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
- **压缩**：DSH Native 保留各自作用域的 `ctx.compaction`。AGY Native 和 Optimized 使用当前预设生效的 `CompactionEngine` 服务；第三方引擎可按 DSH 原生预设合成机制替换 `compaction-basic` 行，不需要 agy2dsh 专用适配器。默认包装器在作用域已有压缩服务时不再挂载 Basic。压缩后以 DSH 可见历史与附件引用重建 ACP 会话，主模型选择不由摘要模型替换。`AGY_CLI_AUTO_COMPACT_OVERRIDE=100%` 只是阈值提示，不能作为关闭开关。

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

- **DSH Native（包括 Standard）**：由 `0.3.0-rc.2` 的 `BasicCompactionEngine` 监听 `agent/pre-step`，在 DSH 已提交工具结果、准备下一步时压缩。[同轮回归](test/dsh-ecosystem-compat.test.mjs)用真实 DSH 引擎和 token meter、隔离的摘要 fixture 路由及 ACP/MCP 测试 worker，验证主 ACP prompt 仍停在工具挂起点时只调用一次摘要；主桥接根据改写后的 DSH 历史旋转 ACP 会话，保留工具结果并继续**同一个 DSH turn**。它没有改写 AGY 的 HTTP 请求，也不证明同 profile 的第二个 AGY 进程能绕开 presence lock。
- **AGY Native / Optimized（默认关闭）**：宿主管理员可设置 `acp.nativeStepEndpoint: http://127.0.0.1:<port>`，并为 `acp.geminiDir` 指定独立的绝对路径，预先在该 profile 的 `antigravity-cli/settings.json` 选定 `modelProvider: "gemini"`。端点须是宿主明确提供的、无需客户端凭据的 Gemini 兼容本地网关；不是任意 URL、OAuth 或云端 Google API。插件只向专用 worker 传入自建回环地址和固定非密钥占位符，relay 不转发占位符，不读取真实凭据。为 preset 配置现有、独立的非 AGY 摘要 provider/model；未配置时不启动轮内压缩。关闭或移除 `nativeStepEndpoint` 并重载即可恢复原路径。冻结 E2 不读取该设置。

**交接顺序：**[`openStepLoopback`](src/acp/step-loopback.mjs) 比对生成请求末尾 `functionResponse` 的 `run_command` ID 与当前 ACP prompt 已登记的 `toolCallId`；标题、目录、计量和其它不匹配请求不触发压缩。不按请求次数触发、不改写 `contents`。匹配后由目前 preset 的 `compactIfNeeded('pressure')` 决定是否压缩；未达到阈值时原样释放。达到阈值时，旧会话继续持有原生工具；新的 ACP 会话使用压缩后历史和待完成任务 ID 先做一次确认，旧请求始终不转发。等所有已登记命令从旧 ACP 会话获得带 `exit_code` 的真实终态，检查后台状态，再取消并关闭旧 prompt，向新会话交付明确标注的结果并完成同一个 DSH turn。状态消息属于历史/上下文，不会伪造跨会话 `functionResponse`，也不重新提交命令。候选 prompt 使用受支持的 ACP 输入携带一次性标记，以便共享 worker 的 relay 只放行该候选请求；标记不是授权凭据。

**实测范围（全部为本地 fixture，没有调用线上模型）：**Linux x86-64 原版 AGY 1.5.28 + [现有 Gemini fixture](test/fixtures/real-agy-loopback-smoke.mjs)：
- `--tool-gate`：本地端点收到携带原生工具结果的后续生成后暂不响应；只获一次批准的后台命令在等待期间写入 marker，ACP turn 尚未结束；释放后同一 turn 正常结束，仅一次工具调用。证明等待 HTTP 响应不阻塞该后台任务。
- `--tool-handoff` / `--handoff-multi`：用产品配置启动，不注入测试屏障。fixture 必须先收到新会话对待完成任务的生成请求，才允许旧命令完成；随后验证新会话拿到 stdout、退出码和原调用 ID，旧推理没转发；每条命令只执行一次，Basic 只生成一次摘要，继续同一个 DSH turn，下一轮保持新 ACP 绑定。`--handoff-multi` 同批测试两个真实 `run_command`。
- `--handoff-cancel` / `--handoff-failure`：验证用户主动取消，以及本地模型端点拒绝候选确认。后者让原命令继续排空，不关闭仍运行的旧任务，不发布候选绑定，也不错误宣布成功。
- `--tool-cancel`：在命令已启动后调用 `session/cancel`，命令在 8 秒观察窗内没有写出 marker，ACP 只得到中断结果。该实测失败说明「取消旧 prompt 但让原生任务继续」不受支持，因此交接必须等真实终态，不能提前迁移。

fixture 已收到这些 HTTP 请求，和 relay 测试验证的「未发往上游」是两个不同断言。上述结果只覆盖本机原版 AGY + fixture；没有对线上模型、真实用户 profile 或生产 worker 做验收。

**限制**　当前受验证的重叠范围是会发布真实终态 `rawOutput.output` / `exit_code` 的原生 `run_command`。预先发现其它工具类型或无法配对的 wire ID 时保留原 prompt。任务在途的等待确认仍走原有受限文本路径，不能导入虚构的已完成结果。提交前可恢复原请求，提交后的失败保留 checkpoint 并报告错误。相同 ACP worker 的重叠场景未在其它 AGY 版本、Cloud Code 或线上模型验证。产品只写独立副本，保留 AGY 的进程锁。

### 官方 `agy acp` 命令钩子与已结算工具的同轮续接

[Google ACP 文档](https://antigravity.google/docs/ide/extensions/acp#hooks)明确覆盖自定义 `agy acp` 客户端。[命令钩子](https://antigravity.google/docs/hooks)提供 `PostToolUse`、`PreInvocation` 和 `Stop`。AGY 1.5.28 在空白 HOME 的 `initialize` 返回 ACP v1、`loadSession`、`resume`、`fork`、`close` 和图片输入能力。握手没有公布生成前暂停、替换模型历史、导入 DSH checkpoint 或恢复在途工具的 RPC。`session/resume` 和 `session/load` 恢复原生会话，`session/fork` 继承原历史。[Python SDK 生命周期](https://antigravity.google/docs/sdk/lifecycle/)由 `LocalAgentConfig` 注册，未发现将 SDK 钩子挂入现有 CLI 会话的公开接口。

**Cloud Code 的支持范围**限于官方 CLI 的客户端生命周期。AGY Native / Optimized 可选择 `acp.nativeInvocationHooks: true`，默认关闭，与 `nativeStepEndpoint` 互斥，无需修改模型端点。宿主还需在 AGY 支持的 `hooks.json` 中注册以下整组命令，将示例路径换为可信的 Node 和插件绝对路径。插件不会安装钩子或写入 AGY 配置。每个 worker 使用独立的本机端点接收会话、调用标识和生命周期信号。Unix 使用临时套接字，Windows 使用命名管道。下例为 Unix 路径，Windows 未验证 AGY 端的命令钩子配置。[命令入口](bin/agy-invocation-hook.mjs)不记录或转发工具参数、输出、提示词及 transcript。未设置该 worker 的环境变量时命令返回 `{}`。

```json
{
  "agy2dsh": {
    "PostToolUse": [{"matcher":"*","hooks":[{"command":"/path/to/node /path/to/agy2dsh/bin/agy-invocation-hook.mjs","timeout":120}]}],
    "PreInvocation": [{"command":"/path/to/node /path/to/agy2dsh/bin/agy-invocation-hook.mjs","timeout":120}],
    "Stop": [{"command":"/path/to/node /path/to/agy2dsh/bin/agy-invocation-hook.mjs","timeout":120}]
  }
}
```

1. 每轮只尝试第一批工具后的生成边界（`invocationNum` 从 0 到 1，最多 32 个调用）。按 [ACP v1 工具更新](https://agentclientprotocol.com/protocol/v1/tool-calls)核对当前会话、唯一 `toolCallId`、原始名称、`completed` 或 `failed`、DSH 同一步的调用与结果，以及 `PostToolUse` 对应的 ID 和名称。拒绝、取消、待审批、追问、后台任务、孤立更新、冲突 ID、未知工具和不支持的结果块都不触发交接。`run_command` 另需原有终态回执，异步启动回执不能证明命令完成。
2. 先验证结果可回放，再调用当前 preset 的 `compactIfNeeded('pressure')`。需要独立的非 AGY 摘要模型和 DSH 持久化服务。未触发压缩或裁剪时直接放行。提交后将历史说明和缺失的结果写入 DSH，`PreInvocation` 返回 `terminationBehavior: terminate`，同时要求 `Stop` 报告 `TERMINAL_CUSTOM_HOOK`、`fullyIdle: true` 且原 prompt 返回 `end_turn`。
3. 已结算工具在 1.5.28 使用结构化历史和 `session/load`。保留的结果由 AGY 生成历史 `functionResponse`，压缩移除的当轮结果在交接说明中补齐一次。旧调用不再派发。钩子等待上限 90 秒。提交后未获确认或候选失败时结束本轮，下一条输入沿用 DSH 恢复逻辑。不要与强制续写的 Stop 钩子混用。

| 验证条件 | 已验证的结果 |
|---|---|
| Linux、原版 AGY 1.5.28、历史基线 DSH alpha.3、[本地模型 fixture](test/fixtures/real-agy-loopback-smoke.mjs) | `--hook-read`、`--hook-multi` 分别验证单次和双次 `read_file` 文本。`--hook-write` 验证 `write_file` 文件落盘和对象输出 `{}`。三者均在同轮续接，下一轮沿用新绑定。 |
| 同一 fixture 的回退场景 | `--hook-skip` 验证低压力放行。`--hook-image` 验证此版本读 PNG 时仅给 ACP 文本 `Showing binary file of type image/png`，保留原会话，不根据输出路径另读文件。 |
| [离线 ACP 事件](test/acp-and-permissions.test.mjs) | `edit_file`、`search_web` 的失败状态与嵌套 JSON，`read_file` 文本及显式图片块。图片须可由 DSH 附件服务保存和读回，且 ACP 声明图片输入。只发送附件库存储的版本。 |

音频、资源链接、终端引用、任意 MCP 工具及未结算任务不交接。未验证线上 Cloud Code、账号策略、其它 CLI 版本和进程崩溃后的恰好一次执行。

### 工具渐进披露与回退策略（AGY 1.5.26 原生单通道 + 1.5.25 回退）
- **默认模式（`acp.progressiveDisclosure: 'native'`, `acp.mcpChannelMode: 'auto'`）**：
  - **DSH 决定急切/延迟，AGY 执行原生渐进披露，DSH 执行工具并保留宿主权限**：
    - Standard 默认延迟可确认来自上游注册的次要工具；其余未声明的工具仍保持急切。所有预设都保留自己的显式披露策略。AGY Native 和冻结 E2 不借用这条 DSH ToolRegistry 路径。
    - **AGY `>= 1.5.26`（`unified` 单通道，自动启用）**：利用 AGY 1.5.26 原生变更（client-configured ACP `mcpServers` 默认延迟加载，支持逐工具 `_meta["antigravity/alwaysLoad"]: true` 显式急切声明），将急切与延迟工具合并到**单个** ACP `session/new` / `session/load` stdio `mcpServers` 桥（`dsh-tools` + 纯 Node [src/acp/mcp-stdio-relay.mjs](./src/acp/mcp-stdio-relay.mjs)），**彻底移除 `--ide-mcp-port` 与 `nc`（netcat）依赖**。急切工具在 `tools/list` 携带 `_meta["antigravity/alwaysLoad"]: true` 直接声明为 `mcp_dsh-tools_<name>`；延迟工具省略该标记，由 AGY 延迟注册并通过 `read_resource`（`mcp-schema://dsh-tools/<tool>.json`）+ `call_mcp_tool` 按需调用；单次 `notifications/tools/list_changed` 即可在同一 PID 上原子刷新急切与延迟工具。
    - **AGY `< 1.5.26` 或版本无法识别（`dual` 双通道自动回退，或显式设 `acp.mcpChannelMode: 'dual'`）**：保留 1.5.25 实测双通道（`--ide-mcp-port` `ide-tools` 承载急切工具 + ACP stdio `dsh-deferred` 承载延迟工具）。
    - **`excludeDefaultComponents: true` 边界（1.5.26 实测确认）**：`agy2dsh-bridge` 保持 `tools: []` + `excludeDefaultComponents: true`（避免注入 AGY 自身身份、规则、本地工具或 `<artifacts>` 样板）。实测确认 AGY 1.5.26 在此配置下仍省略默认 `<mcp_servers>` 提示词段但原生保留 `call_mcp_tool`/`list_resources`/`read_resource`，因此**仅当存在延迟工具时**向 `_meta.antigravity.systemPrompt.append` 尾部追加紧凑 `<mcp_servers>` 索引段；无延迟工具的会话零额外提示词开销。
- **明确回退路径**：
  - 如需切回旧版 DSH `discover_tools` 路径，可显式配置 `acp.progressiveDisclosure: 'fallback'`，并在 Standard 的 profile 插件列表显式加 `agy2dsh/progressive-tools`、`mode: fallback`。没有 `discover_tools` 时保持工具可用，不静默隐藏。
  - 在默认 `native` 模式下，若 `notifications/tools/list_changed` 热刷新超时或上游 transport 不支持，则自动回退到进程重启 + `session/load` / checkpoint 恢复，不破坏会话可用性。

---

## 权限与客户端

三组模式的实际调用链、原生预设与实验边界见 [第二轮核心审计](docs/research/native-host-services-audit.md)。

- DSH Native 工具仍在 DSH ToolRegistry、权限和审批链内运行。
- AGY Native 与 Optimized 通过 DSH 判断可映射的 ACP 权限请求。**只有实际发来的请求能被映射**，不等于对所有原生工具的操作系统级隔离；没有可验证的安全选项时不静默同意。
- DSH WebUI、[DSH Go Remote](docs/research/dsh-go-remote.md) 和 [Android PRoot Local](docs/research/dsh-go-local.md) 有不同能力和验收标准。官方 Remote 的图片附件链路不能证明 Markdown artifact 展示。

### 卸载与回退

以下命令只移除该 profile 的包。会话、受管 AGY、生成的代理定义和 MCP 配置仍保留，详见[回退与清理步骤](docs/install.md)。

```bash
dsh plugin --profile web remove agy2dsh
```

---

## 已知限制与不适用边界（诚实标注）

1. **版本锁定**　`engines.dsh` 和可选 peer 都精确匹配 `0.3.0-rc.2`。更换宿主版本前须重新比对生成器和测试。
2. **原版 AGY 内部压缩不能保证关闭**。已知 ACP 接口没有可验证的禁用开关。收到原生压缩通知时标记上下文失同步，保留 DSH 历史。模型上下文窗口、AGY 自身裁剪和 DSH 摘要策略仍然生效。
   - 原版 1.5.28 实测，240,080 字节拆成三个文本块放在同一 prompt 仍会丢尾。旧文本路径保留 150,000 字节总保护。SQLite 路径按步骤检查 UTF-8 字节数，普通步骤上限 190,000，工具正文上限 48,000。单步超限不拆散调用或截短内容。摘要请求超限时可用已配置的回退模型。两个入口均通过 403,100 字节的八条合成历史出站校验。这只是特定版本和样本的结果，不能据此推断模型总容量。
3. **双通道依赖**：自动模式识别到 AGY `>= 1.5.26` 时走单通道。低版本、版本无法识别或显式 `dual` 时，急切工具通道要求 `PATH` 中有 `nc`。
4. **不能通用兼容的插件类型（DSH `0.3.0-rc.2` / ACP 边界）**：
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

本插件应装在带上游四个编码预设的 DSH 0.3.0-rc.2 profile，且位于 Web bundle 后。生成器以已安装的 `@deepseek-ai/dsh-web-app` 为源，保留上游 `order`（`chat` 占第 2 位）、`!!js`、分组、提示词与平台开关。四项均替换压缩命令，除 Minimal 外还替换文件工具注册行。升级宿主时先审阅生成差异，再打包。

```sh
node scripts/generate-presets.mjs /path/to/node_modules/@deepseek-ai/dsh-web-app
node scripts/generate-presets.mjs /path/to/node_modules/@deepseek-ai/dsh-web-app --check
# 在空白 HOME 下运行，指定含 node_modules 的 DSH 安装目录。集成测试会短暂启动回环 Web 进程。
AGY2DSH_DSH_DIR=/path/to/0.3.0-rc.2/app AGY_BIN=/nonexistent AGY2DSH_DISABLE_LIVE_PROBE=1 node --test --test-concurrency=1 test/*.test.mjs
```
