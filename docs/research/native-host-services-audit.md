# AGY 与 DSH 的会话、工具和压缩

本文先说明 `agy2dsh 0.3.2` 面向 DSH `0.3.0-rc.2` 的实现，再列出不同版本的实测记录。日常使用见[安装说明](../install.md)和[设置与恢复](../host-actions.md)。

## 预设和模型各决定什么

| 新建入口 | 执行循环与提示词 | 工具和压缩 |
|---|---|---|
| AGY Native | [AgyAcpAgent](../../src/dsh-plugin/acp-agent.mjs) 启动原生 `agy acp`，不覆盖 `--agent`。按 ACP 能力追加 DSH 作用域的角色前后缀 | AGY 执行原生工具。DSH 保存会话事件、处理 ACP 授权请求，使用当前预设的压缩器 |
| DSH 原生 Standard、PTC、Minimal、Creator | [路由工厂](../../src/dsh-plugin/agent-factory.mjs) 委托给上游 `ReactLoopAgent`，保留各自的提示词与工作方式 | 使用 DSH 工具注册表、权限、审批、附件服务和预设压缩器 |
| 第三方接入 | 第三方预设仍走 DSH 循环。选择 `antigravity-acp` 时使用同一推理适配器 | 工具从当前作用域解析。已有 `CompactionEngine` 时沿用该服务 |

**新建与恢复分开处理。** [目录和默认值](../../src/index.mjs)通过 Cordis 过滤 `agentPresets.list()`，Web、Mobile Remote 和直接读取目录的桥接方获得同一份过滤结果。第三方条目按宿主策略保留。`agy-optimized-preview` 和 `agy-optimized-e2` 只兼容旧会话。宿主拦截显式新建、空白会话复用和从其他预设切入，旧默认值读成 `agy-native`。旧 `agy-dsh-*` 默认值映射到对应原生 ID。恢复时按原会话保存的预设加载，保留原绑定和事件。Preview 沿用旧提示词与会话级 MCP 工具，E2 维持冻结的 AGY 路径。

**同一 DSH 会话切换模型。** AGY Native 在轮次开始时确定提供商、模型和推理强度。选择 AGY 时核对 ACP 返回的模型选项。选择外部模型时，[本机回环](../../src/acp/dsh-generation.mjs)只接受当前进程、当前轮次且系统段和工具匹配的主请求，经 `ctx.llm.prepareCall` 调用 DSH 适配器。外部密钥留在 DSH。标题、子代理等未匹配请求在本地拒绝。跨提供商、外部模型或角色变化时，下一轮依据 DSH 保留的历史建立新 ACP 绑定。待审批、待回答或未结束的后台任务会阻止切换。

## 运行副本和数据归属

[运行环境准备](../../src/acp/compatible-runtime.mjs)锁定 Google `1.5.28-5974023193100288` 的 Linux x64（glibc）与 Windows x64 构建。宿主加载时异步准备，AGY Native 和 DSH 推理桥在启动进程前校验，主请求与辅助摘要均使用兼容版本。有效缓存可复用。新建副本优先用本机字节匹配的原版，已安装版本不匹配时下载固定历史包。下载包校验 SHA-512，原件和结果分别校验 SHA-256，并检查版本与可执行性。仅查询 CLI 元数据或查看组合不会触发这项准备。

| 默认位置 | 用途 |
|---|---|
| `$DSH_HOME/agy2dsh/runtime/1.5.28/<平台>/` | `original`（默认低风险原版）保留完整原哈希与 Windows 原始签名；`dsh-guarded`（可选硬阻断开关）关闭自动检查点与静默前缀裁剪，修改后的 Windows 副本原签名失效，系统安装不变 |
| `$DSH_HOME/agy2dsh/sessions.sqlite`（兼容迁移旧 `sessions.json`） | 按 DSH 会话记录 ACP 绑定、代次、导入校验记录、已确认原生检查点边界与压缩应用进度，并在 `model_limits` 表中按模型 ID 持久化实测 `localMaxContextTokens` |
| AGY 数据根目录下的 `antigravity-cli/` 与 `agy2dsh/dsh-provider/` | 前者沿用 AGY 登录与原生会话，后者隔离 AGY Native 使用外部 DSH 模型时的工作数据。SQLite 副本使用独立 UUID |
| `config/agents/agy2dsh-bridge.md` | DSH 推理桥维护自己的代理定义，禁用 AGY 默认工具和组件。工具通过当前 ACP 会话的 MCP 通道提供 |
| `agy2dsh/workers/acp-*` | 按需建立的临时钩子视图。引用现有登录和会话目录，合并已有钩子，仅在视图中生成 `config/hooks.json`。进程关闭时清理视图，不改写全局钩子配置 |

### SQLite 多步历史

[DSH 推理桥](../../src/acp/agy-bridge-host.mjs)优先续用匹配的实时会话，在工具挂起和轮末记录检查点。宿主中断、分支或回溯时，可在核对 DSH 消息摘要、数据库高水位和指纹后从检查点分叉。前缀不再匹配、后缀需要多步恢复或压缩改变历史时，按 DSH 当前可见内容重建。AGY Native 同样在切换、会话丢失和压缩后使用这条重建路径。

1. [导入器](../../src/acp/native-history.mjs)核对 ACP v1、AGY 1.5.28 和 `loadSession`。当前进程创建并关闭一个空会话，为本次工作目录、代理与工具提供正确模板。早期试验只建空表曾让 Standard 误载 AGY 原生工具。使用当前进程的模板可保留正确的工具范围，无需用占位问题触发推理。
2. [存储层](../../src/acp/conversation-store.mjs)只读打开源库，经 `VACUUM INTO` 得到独立副本。事务中写入用户、助手和工具结果步骤（类型 14、15、132），只重绑已知 ID 字段。系统和开发者更新带来源标签。并行调用按批次保留名称、参数、调用 ID、结果及失败状态。提供商私有推理块和签名不跨路由转成正文。
3. 导入时回读两份正文、工具和图片，执行完整性检查。`kind=imported` 只用于尚无生成和执行记录的历史。重新加载前检查消息摘要、绑定、工作目录、表结构和指纹。记录过期则从 DSH 重建，结构不兼容则停止导入。`session/load` 与模型确认后才使用新绑定。

| 检查 | 边界 |
|---|---|
| 普通步骤 | UTF-8 最多 190,000 字节。助手步骤还计入调用 ID、名称及 JSON 参数。系统和开发者更新计入标签 |
| 工具结果正文 | 每条最多 48,000 字节。未配对、重复或尚未结束的调用不能导入。超限时在发送前报错 |
| 图片 | 支持可读的 PNG、JPEG、WebP、GIF 用户图片和工具结果图片。已卸载的附件沿用省略标记，应保留却无法解析的附件会报错。工具错误结果要求纯文本 |
| 文本重放 | 旧路径保留 150,000 字节总上限。结构化多步历史按步骤核对，仍受模型窗口和 AGY 内部裁剪限制 |

## 压缩、同轮续接和恢复

默认采用**低风险原版优先**（`compactor.interceptNativeAutoCheckpoint: false`），运行未修改的 AGY 1.5.28：通过按模型 ID 隔离的先验默认表（Gemini 4 系列 `512k`、Claude 系列 `200k`、其余 `256k`）与 `stateStore` 持久化实测 `localMaxContextTokens`、原版模式 `90%` 安全余量（headroom）以及合法官方 `PreInvocation` / `PostToolUse` 钩子，使 DSH 主动压缩抢先于 AGY 原生自动检查点触发。若原版模式下仍漏网触发 AGY 原生自动检查点，由 [native-checkpoint-policy.mjs](../../src/dsh-plugin/native-checkpoint-policy.mjs) 按 `compactor.nativeCheckpointPolicy` 决策：默认 `'ask'` 通过 DSH 原生 `ctx.userQuestions.ask()`（`intent: { kind: 'approval', ... }`）弹出固定文案二选一（「使用 DSH 重新压缩」作废 AGY 会话并基于 DSH 完整历史重建 SQLite；「沿用本次 AGY 检查点」继续热会话并在 DSH 侧登记已确认边界以免下一轮误判分叉），无交互前端或 `approval.policy === 'never'` / `subagent` 自动回退 `'dsh-recompact'`。开启可选硬阻断开关（`compactor.interceptNativeAutoCheckpoint: true`）后，新会话改用 `dsh-guarded` 副本禁用自动检查点并释放全量 `100%` 本地预算。**自动检查点、DSH 压缩摘要与 SQLite 恢复检查点是三件事。**

- **DSH 循环**　预设的引擎在 `agent/pre-step` 检查压力。工具已由 DSH 结算时，即使原 MCP 调用仍挂起，也能以压缩后的历史继续当前 DSH 轮次。辅助摘要、标题等请求使用独立的临时会话。
- **AGY Native**　[预设作用域](../../src/dsh-plugin/compaction.mjs)已有压缩器时直接使用，否则挂载上游 `BasicCompactionEngine`。在轮次边界检查压力，手动 `/compact` 在空闲时执行。AGY 推理使用独立非 AGY 摘要路由、启用自动压缩且具备持久化能力时，才按需建立[临时钩子视图](../../src/acp/invocation-hooks.mjs)。仅有回退模型不满足此条件。
- **原生工具完成后**　每轮只尝试首批工具后的 `PreInvocation`，最多 32 个调用。将 `PostToolUse` 与 ACP 终态、DSH 调用及结果逐一核对。支持的原生结果包括 `read_file`、`write_file`、`edit_file`、`search_web`。`run_command` 另需退出码和不超过 32,768 字节的终态输出。只有图片描述、拒绝、取消、待审批、结果不明或后台任务未结束时保留原流程。
- **同轮续接**　只通过 Unix 套接字或 Windows 命名管道传递生命周期与关联信息，参数和结果仍由 ACP 传递。未触发裁剪或摘要则放行。提交后先保存接续说明，要求 `Stop` 确认 `TERMINAL_CUSTOM_HOOK`、`fullyIdle` 且原请求返回 `end_turn`。新会话加载保留历史，对已被裁剪的本批结果补充一次，不重新派发旧调用。钩子等待上限为 90 秒。
- **失败恢复**　[压缩命令](../../src/dsh-plugin/compact-command.mjs)优先恢复尚未应用的检查点。新绑定未能提交时保留旧绑定和已提交的 DSH 摘要。缺少停止确认或摘要失败时报告错误，避免将失败当作正常完成。仅 AGY 摘要请求命中重放预算时，[适配器](../../src/dsh-plugin/llm-provider.mjs)才把原摘要输入交给指定或宿主默认的非 AGY 模型，不带原会话 ID，也不切换主模型。细节见[设置与恢复](../host-actions.md)。

## 工具、权限与交付物

DSH 推理桥默认依据当前预设的实际工具定义生成 `dsh-tools` 单通道，并将并发 MCP 工具调用聚合为单批交付给 DSH 真并行执行。`_meta["antigravity/alwaysLoad"]` 声明立即加载的工具，有延迟项时才补充索引。`notifications/tools/list_changed` 可在原进程刷新列表，新声明从下一个 ACP prompt 生效；无法热刷新时重启进程并恢复。经 AGY 1.5.28 实测与反汇编确认，`McpToolConfig.MaxOutputBytes = 0x2800`（10240 纯文本 UTF-8 字节，按 `\n` 拼接所有文本块后计数，不含 JSON-RPC 包装）：`<= 10 KiB` 的纯文本结果直接经热 MCP 回执内联返回；`> 10 KiB` 的纯文本结果落盘至会话私有临时目录并返回 `<= 10 KiB` 头部预览与 `read`/`grep` 定位路径，保持热 ACP 会话 0 重建；多模态图片结果统一走 SQLite 历史重建，不向 `<USER_REQUEST>` 注入图片工具块。MCP 挂起保护为 165 秒，到期时对已完成的快工具先行交付并仅将未完成慢工具标记为 detached。普通推理默认不设固定轮次超时，控制 RPC 仍有期限。

[Standard 来源识别](../../src/dsh-native/standard-tool-origins.mjs)核对固定版本的上游注册回调与实际定义。只有确认来源的次要内置工具默认延迟，显式 `deferLoading` 优先。第三方同名定义不继承默认策略，同作用域重复注册仍由 Cordis 拒绝。切换文件编辑后端只影响 Standard、PTC、Creator 及其旧别名。用户层整体替换嵌套插件列表时沿用 Cordis 优先级。

AGY Native 在下一轮读取 DSH 的沙箱和审批策略。只将当前请求的 `allowed-once` 映射为一次性允许。拒绝、取消、无审批服务或迟到答复均不授予权限。主机要求保留询问时，不使用会跳过询问的全权限启动方式。原生工具由 AGY 与宿主进程约束，`read-only` 缺少已启用的 Linux bubblewrap 时拒绝启动。

只收集当前绑定目录内 `userFacing: true` 的 Markdown 快照，经 DSH 附件和交付卡展示。正文最多 256 KiB，元数据最多 16 KiB。计划评审要求当前会话的 `exit_plan_mode` 授权请求与具体计划匹配。预览、计划变更或撤回都不构成批准。实际计划请求和特定客户端的呈现须分别验证。

## 研究历史与实测证据

以下保留实验条件和观测结果。维护者的本地证据独立留档，不随 npm 包发布。各项结果只覆盖所列版本、平台和请求路径。

### 2026-12-15 · 自动检查点离线对照

`~/.cache/agy-product-check-20261215/verification.md` 记录 Linux x64、AGY 1.5.28、本地模拟用量和 SSE 响应。八轮主回复均完成。原版在第 4、7 轮各出现一次自动检查点，产品副本为 0 次。单独的手动 `/compact` 对照两边各 1 次。原版未设阈值、设 `250000` 和设 `100%` 都出现 2 次，低压力对照为 0 次。阈值提示本身不能证明自动检查点已关闭。

**同一实验里，副本从第 4 轮起缺少首轮用户标记。** 这组计数不能证明每次请求都保留全部上下文。该记录中的 Windows x64 部分核对了原件摘要、签名链与副本摘要，没有执行 Windows 程序。此项实验未使用在线模型。

### 2026-12-14 · 0.2.2 结构化历史

`delivery/sqlite/evidence/README.md` 对应提交 `4aa0d89d532470e313630657989ca82ce2757d0d` 的 0.2.2 交付包，环境为 Linux x64、Node 24.22.3、DSH rc.2、原版 AGY 1.5.28。

| 实验 | 核对结果 |
|---|---|
| 本地 Gemini 回环 | 8 条共 403,100 字节的历史。导入后中断时 0 请求、0 生成、0 执行，重启后复用原 ID。核对分支、双调用、两轮结果、错误、两张图片及相邻长消息。单步 300,000 字节在发出前被拒绝 |
| 独立联网验收 | AGY Native、当时的 Preview 和 Standard 各插入 4 条共 205,073 字节的合成历史。使用 Hydrogen low 和 DeepSeek Flash 切换读改查。Flash 各生成一次摘要，分别覆盖 16、16、15 条事件。压缩后 Hydrogen 无工具读回归档码和原标记 |
| 更早的独立样本 | Neon、Flash、GPT 的模型切换及重连、取消、无适配器、失败后恢复另有记录。Claude 样本核对到 SQLite 正文，随后遇到配额拒绝。最终 Hydrogen 用例未请求 Claude |

联网样本核对 ACP 选择器、DSH 路由、工具配对、文件结果和 SQLite 正文哈希，未捕获 Google TLS 明文。一次早期摘要遗漏归档码，因此后续将「摘要保留原值」与「接手模型能读回」分别核对。

### 更早的协议与工具实验

- AGY 1.5.25 曾用双通道，1.5.26 验证了逐工具立即加载标记和单通道。旧文本路径曾把 240,080 字节分成三个块放入同一 prompt，仍出现丢尾。旧版的通道依赖和文本总预算不作为 1.5.28 结构化多步导入的安装要求。
- [官方 ACP](https://antigravity.google/docs/ide/extensions/acp#hooks)、[命令钩子](https://antigravity.google/docs/hooks)与 [ACP 工具更新](https://agentclientprotocol.com/protocol/v1/tool-calls)提供生命周期和调用关联。1.5.28 握手提供加载、恢复、分叉、关闭，未公布直接导入 DSH 历史的 RPC。SQLite 布局属于该构建内部实现。
- DSH alpha.3 与原版 1.5.28 的本地回环中，`--hook-read`、`--hook-multi`、`--hook-write` 验证已结算工具同轮续接，`--hook-skip` 验证低压力放行，`--hook-image` 仅收到 PNG 描述时保持原会话。独立受控的 `run_command` 实验覆盖等待、双命令、候选失败和取消。直接取消旧请求的对照中，命令未完成，因此不能据此支持在途任务迁移。
- 2026-12-12 的 DSH `0.2.3-alpha.3` 隔离会话使用 Sonnet 5.5 与 DeepSeek Flash，在临时低阈值下验证同轮读取、一次摘要、编辑和下一轮读回。另一次摘要已提交但保存绑定时报 `EACCES`，恢复目录权限并重试 `/compact` 时沿用同一检查点，未重复生成摘要。该次 Sonnet 成功与 12 月 14 日独立样本的配额拒绝属于不同请求。
- 旧 Preview 的 Windows PowerShell、Desktop GUI 及设置页更正见[历史兼容记录](../compatibility.md#windows-desktop)。
