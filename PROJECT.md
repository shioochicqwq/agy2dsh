# agy2dsh 工程记录

## 2026-12-12 · 从 04d193b 审查 DSH 同轮压缩与恢复

- 同轮压缩继续由当前 preset 的引擎负责。用 DSH 0.2.3-alpha.3 的 ReactLoopAgent、BasicCompactionEngine、脚本化 ACP 和本地摘要 fixture 验证一次工具调用对应一个结果，压缩后在同一轮的新 ACP 会话继续。Minimal 与上游逐行比对，仅保留已有的压缩命令替换。
- 修复实时引导重复入队、读图取消后迟发、续写取消仍占用步骤、进度文字遮住终态输出。候选失败后保存迟到的工具结果。命令是否结束与结果是否能放入交接消息分开判断。32,769 字节回归用例验证了超限时能结束失败轮次，完整输出保留在 DSH 历史中。
- 隔离 HOME，关闭在线探测及包管理器联网，指定本机 alpha.3 运行时，`AGY_BIN=/nonexistent npm test` 共 98 项，96 通过，0 失败，2 项真实 AGY 探测跳过。`generate-presets --check` 通过。使用原有生命周期测试覆盖状态保存失败、重绑中出现任务和重放派发失败后的新输入恢复。
- AGY 1.5.28 与本地模拟端点分别运行 `--tool-gate`、`--tool-handoff`、`--handoff-multi`、`--handoff-failure`、`--handoff-cancel`、`--tool-cancel`，均符合预期。候选拒绝后下一轮收到原始输出，命令只启动一次。直接取消旧会话的对照中，命令未完成，不能据此迁移在途任务。
- 范围限于上述离线场景。没有验证线上模型、任意原生工具或跨进程崩溃后的恰好一次执行。未更改生产配置、认证、授权、配额、安全控制、网络拦截、二进制或请求重写逻辑。

## 2026-12-12 · 从 6876d83 扩展官方生命周期和原生工具结果交接

- 核对 [AGY ACP](https://antigravity.google/docs/ide/extensions/acp#hooks)、[Hooks](https://antigravity.google/docs/hooks)、[SDK](https://antigravity.google/docs/sdk/lifecycle/) 和 [ACP v1](https://agentclientprotocol.com/protocol/v1/tool-calls)。空白 HOME 的 1.5.28 握手提供会话恢复与分叉，没有导入 DSH 历史的 RPC。实测官方 `PostToolUse` 的 ID 对应 ACP ID，第二次 `PreInvocation` 可终止，`Stop` 确认 `TERMINAL_CUSTOM_HOOK` 和空闲。采用默认关闭的 `acp.nativeInvocationHooks`，需显式注册三项官方命令钩子，未变更现场配置。
- 通过 DSH 当前 preset 引擎、持久化状态和多模态 replay 接续已结算批次。AGY 1.5.28 + 本地模拟模型通过 `--hook-read`、`--hook-multi`、`--hook-write`、`--hook-image`、`--hook-skip`。真实读 PNG 只上报描述，保留原会话。未声明的 `list_dir` 未纳入。原有 `--tool-handoff`、`--handoff-multi`、`--handoff-failure`、`--handoff-cancel` 通过，未扩展网络载体。
- 隔离 HOME、离线 pnpm 12.26.0、DSH 0.2.3-alpha.3，`npm test` 共 112 项，110 通过，0 失败，2 项真实环境探测跳过。`generate-presets --check` 通过。脚本化 ACP 覆盖嵌套 JSON、失败、乱序结果、归属不明、超限、取消、拒绝和缺少停止确认。真实 LocalAttachmentStore 把测试 PNG 归一化为 WebP，保留与已摘要两种场景均只回放一次。未验证线上 Cloud Code、真实账号策略或在途工具迁移。

## 2026-12-12 · 从 602c7ba 收敛新建会话目录，保留历史预设

- DSH 0.2.3-alpha.3 的注册表没有预设隐藏字段。用 Cordis `ctx.accessor` 过滤 Web `agentPresets/list` 的五个兼容 ID，默认值在读取时映射。宿主完整列表和显式 ID 解析保持可用。四个 DSH 预设沿用原生实现，AGY Native 和 AGY Optimized 沿用 `agy-native`、`agy-optimized-preview`，冻结 E2 源码保留。
- 在隔离 Web profile 上复现 E2 恢复时报 `persistence.load is not a function`。按 alpha.3 的 `open`、`read`、`sessions.prepare` 恢复事件与继承边界，使用当前预设投影路由。两个 Web 进程先后打开同一临时 profile，四个旧 `agy-dsh-*`、E2 和两个正式 AGY 测试会话均能按原 ID 恢复。原事件前缀完全一致，仅新增 `session/end-seed` 和测试改名事件。
- Web 目录六项，加入独立 Acme 预设后七项。四个原生模式都能切换到 `antigravity-acp` 且预设 ID 不变。旧默认 `agy-dsh-ptc` 隐式新建为 `ptc`。另用安装包的 `AgentPresetSeatController` 读取隔离 Web，验证中英文标签和逐项选择。原生编码工具开关关闭时隐藏 PTC 与 Minimal。统一 Chromium 链接目标缺失，未验证浏览器渲染。
- 隔离 HOME、离线 pnpm、关闭在线探测，`npm test` 共 112 项，110 通过，0 失败，两项真实 AGY 探测跳过。预设生成一致性、Web 模块语法、`git diff --check` 通过。未调用线上模型，未操作现网服务、配置、认证或安全设置。
- RCM 的桥接插件读取完整 `list()`。现场桥接白名单含四个历史 ID 和 E2，缺少 `agy-optimized-preview`。RCM 服务端还会与 `bridge.presets` 取交集，需跨仓库独立同步并保留第三方授权和历史绑定。本次只读核对，未查询现网 RPC。

## 2026-12-12 · 从 588aed0 验收官方 Sonnet 5.5 与 DSH 压缩

- 在隔离 Web profile 复用 DSH 0.2.3-alpha.3 的 `agy-native`、BasicCompactionEngine、原生 pruner 和 `/compact`，原版 AGY 1.5.28 使用公开 ACP 和 `PreInvocation`、`PostToolUse`、`Stop`。对话选 `antigravity-acp/claude-sonnet-5-5`，摘要选 `deepseek-official/deepseek-flash`。原生客户端及 provider 使用已有登录，写入限于临时层。实测窗口 1,000,000，临时压力阈值 3,000 tokens，保留尾部预算 1 token，`compactionRetries=0`。引擎仍保留完整末条消息及成对工具记录。以下 ID 为隔离会话的 checkpoint 前缀，次数按 DSH 事件计算。
- 修复前，AGY 工具结果缺 `source.kind=tool` 和与 `toolCallId` 一致的 `source.callId`，实测手动压缩在格式校验时报 `format v4 tool/result at seq 12 requires toolCallId matching its tool source`。步级失败曾被放行，轮末又启动压缩。补齐来源，区分压缩错误和主模型溢出，已结算的钩子遇摘要错误时停止并保留原错误。绑定错误经命令层时只包装一次。
- 同轮实测 `8e193eb4-f79` 覆盖 seq 7，估算 4,628 tokens。一个 turn、两步、一次摘要，第一步 `read_file` 后保留读取结果，第二步 `edit_file`，两个不同调用 ID 各结算一次。generation 1 → 2，应用的 ID 与摘要一致，最终文件逐字节为 `{"phase":"stage-one","ref":"cove-317"}` 加换行。Sonnet 回复 `DONE cove-317`，下一轮无工具回复 `RETAINED cove-317`。另一次保留预算 100 时压缩出现在轮末，未计作步级成功。
- 正常手动 `/compact` 返回 `sourceEventSeq=22`，`894be35c-869` 覆盖 5 项、约 1,863 tokens。下一次手动压缩将临时绑定目录设为只读，`7f3cd81e-19d` 已覆盖 3 项、约 1,931 tokens，保存绑定报 `EACCES`，旧 ID 和 generation 2 保留。恢复临时目录权限后重试 `/compact`，只恢复同一 checkpoint，新增摘要 0 次。下一轮 generation 3，回放标记清空，模型仍为 Sonnet，回复 `RETAINED cove-317`。
- 另一独立会话的短历史摘要约 488 tokens，超过待替换的 352，原生引擎拒绝提交，旧绑定仍能正确回答。追加历史后手动生成 `c877db31-dea`，通过绑定恢复。第 4 轮 `step/end` 后自动压缩生成 `74546b07-ca2`，覆盖 5 项、约 5,190 tokens。第 5 轮应用同一 ID，generation 2 → 3，回复 `RETAINED cove-317`。五轮合计 3 次摘要尝试、2 次提交，读写始终各一次。
- 单独将测试阈值降到 140 tokens，复测步级摘要大于原文（489 对 117）。仅 1 次读取、1 次摘要尝试、0 个新 checkpoint，turn 报错，文件保持原状。未观察到真实 429/402。状态码和摘要上下文溢出使用离线用例覆盖，未测生产默认压力水位、服务端内部重试或计费次数。未推送、部署、重启或修改现网配置。
- 含排障在内共 8 个真实测试会话、15 次用户提示，记录 9 个 DeepSeek `delivery-accepted` 事件和 6 个成功摘要。首次按相对路径提示时出现 1 次失败读取后重读，此后显式给出临时文件绝对路径。独立全量回归 `npm test` 共 115 项，113 通过、0 失败、2 项本机 AGY 探测跳过。预设生成一致性和 `git diff --check` 通过。临时验收参数已撤回，未新增验收框架。

## 2026-12-12 · 从 29635b7 审查发布兼容性

- 用户确认 RCM 实时目录已有六个正式模式。本轮保留原预设、历史恢复和实验记录，未改现网。依照安装包将 Node 声明收紧到 `^24.22.3 || >=26.13.1`，DSH 仍固定 `0.2.3-alpha.3`。新增安装指引、兼容矩阵和发布清单，区分 CLI 组合、Web 运行、AGY 握手及移动端验收。
- Linux x64（Node 24.22.3）隔离 HOME 全量 `npm test` 共 119 项，117 通过、0 失败、2 项本机 AGY 探测跳过。dj-pc Windows x64 build 26100（Node 26.13.1，npm 安装的 DSH）选跑 14 个测试文件，103 项中 100 通过、0 失败、3 跳过，包括两项本机 AGY 探测和一项 Unix stdio fixture。两端均通过临时 Web 集成测试、真实 Cordis 和第三方预设、压缩器、附件、SQLite 恢复、Pi 批量编辑及渐进披露回归。无线上推理。
- Windows 实测基线 `dsh.cmd --version` 正常但 `check` 报空，MCP 入口初始化返回 0 字节，原生盘符直接动态导入报 `ERR_UNSUPPORTED_ESM_URL_SCHEME`，工作区内文件路径无法匹配硬编码的 `/`。改用 npm 包的 Node 入口、`import.meta.main`、文件 URL 和平台分隔符，补 Windows 环境、安装路径和命名管道。修复测试中模拟 ACP 依赖本机 AGY、进程退出前清理目录导致 `EPERM` 等问题。Optimized 与旧 E2 的 Bash 工具在 Windows 明确报不可用。生成 MCP 配置时保留其他服务和字段，拒绝覆盖无效配置。
- pnpm 12.26.0 下，Linux 和 Windows 隔离 Web profile 分别完成基线包 → 候选包 → 回退 → 移除 → 重装 → 移除。检查实际包内容、provider、四个原生预设和卸载后保留的状态或受管程序。两包同为 0.2.0，尚未验证跨版本号升级。保存过插件设置的 profile 卸载后可能仍有对应 patch 行并产生告警。Linux headless 保持同一 HOME 和 store 后移除成功，组合仍有四条缺失预设告警。默认 sdk、sdk-minimal、acp 同样缺少四个 Web 预设。预设生成检查、Web 模块语法、打包预览与实包清单一致性通过，候选包 64 项。
- 空白目录实测 Linux AGY 1.5.28、两端官方受管 AGY 1.5.30 的 ACP v1 初始化和正常退出。1.5.30 真实桥接探测在两端均因 `session/new` 返回 `agy-auth-required` 未通过，未验证登录后工具刷新。未使用现有凭据。Desktop 仅静态审查和 Electron 分支单测，macOS、Android、Termux、PRoot、DSH Go Local/Remote 设备与图形客户端待验。未改认证、授权、安全配置或遥测，未部署、推送、合并或发布。

## 2026-12-13 · 从 dc3778b 补测 Windows Optimized 和正式 Desktop

- Windows 正式 Optimized 单独选择 MCP 启动模式，权限取自实际 ACP 启动策略，包括保留审批时的限制。复用 DSH 0.2.3-alpha.3 的 `LocalBashExecutor`、`subprocess` 与 `sandbox`，用绝对路径传入 Bash。其他平台、原生预设和 E2 保持原有路径。无新运行时依赖，`npm pack` 实包 65 项。
- dj-pc x64 build 26100、Node 26.13.1。未找到 MSYS2 UCRT64，路径解析仅合成测试。已装 Git for Windows 2.56.1 不在 SSH 用户 PATH，分别用测试进程的 `AGY2DSH_BASH` 和 Git `cmd` PATH 找到 Bash 5.3.15。只读调用被拒绝。`workspace-write` 经 DSH Windows ACL 启动时，两个 Bash 入口均报 `couldn't create signal pipe, Win32 error 5`，退出 `3221225794`，标记文件未生成，无权限回退。
- 仅在单独显式 `danger-full-access` 的无隔离对照中，实测生成配置启动 MCP stdio，六个工具均可用。含空格和中文的工作目录、`write` → `edit` → `cat`、`pwd -W`、中文、stderr、退出 17、超时、前台取消、后台列出/读取/取消及后续退出 0 均通过。核实三类取消后的子进程 PID 均已退出。另从实包核对错误路径、受限执行失败、同批取消及 stdio 关闭清理后台子进程。Windows 七个现有测试文件 62/62 通过，Linux 五个文件 53/53 通过，均无跳过。
- Windows 正式 Desktop 的应用签名有效，已运行于会话 1，SSH 在非交互会话 0。应用、内置 DSH 与随附 CLI 版本均为 0.2.2-rc.3，Electron 44.7.0、Node 24.21.0，不满足本包 DSH 和 Node 要求。空白测试 `DSH_HOME` 的 `dsh.cmd plugin --profile desktop list --depth 0` 返回 1，要求在 GUI 初始化并完全退出。未找到匹配安装包，未操作用户 profile、窗口和会话。安装、加载、六模式 GUI、设置页、模型目录、工具及卸载回退均未验证。未安装额外软件，未做线上模型调用、发布或部署。

## 2026-12-13 · 迁移目标到官方 DSH 0.3.0-rc.1

- 核实发布状态：npm `next` 为 `0.3.0-rc.1`（2026-12-12T11:59:11Z），`latest` 仍为 `0.2.2-rc.5`，没有 `0.3.0` 正式版；GitHub 标签 `dsh-v0.3.0-rc.1` 指向 `bb6cdc38265d7e445b9ae6e18ff025cc918a9b87`，标记为 prerelease。官方双向提交对比显示 `rc.1` 相对 `dsh-v0.2.3-alpha.3` 为 ahead 1502、behind 0，共同祖先正是 alpha.3 的 `841f76d3`，即完整历史已包含。
- Windows x64 官方安装包 `deepseek-harness-0.3.0-rc.1-win-x64.exe` 取自 stable feed，311,474,648 字节，SHA-512 与 feed 一致；Authenticode `Valid`，签名方 `Hangzhou DeepSeek Artificial Intelligence Co., Ltd.`。dj-pc 现有 Desktop 仍为 `0.2.2-rc.3`，运行在桌面会话 1；SSH 在会话 0 且 `UserInteractive=False`，无法用受支持途径初始化独立测试 profile 或确认应用内无在途任务。未运行安装器、未替换应用、未操作用户 profile 和会话，安装与 GUI 验收仍阻塞于交互桌面。
- 对照 `0.3.0-rc.1` 安装包的 `docs/upgrade-guide` 与实包接口迁移：模型目录改为 `models/catalog`；会话改经 `ctx.sessionData` 与 `ctx.sessions.prepare(data, { mode })`；Agent 改经 `ctx.agents.create/resume/createFromData`，`AgentLoop` 不再接受声明式 `agents`。`engines.dsh` 与可选 peer 同步改为 `0.3.0-rc.1`，Node 范围不变。插件入口、路由工厂、ACP agent 和浏览器设置页按新接口调整；`unmodifiedClientSupported`、权限、认证、安全控制和网络拦截未改动。
- 预设生成器改为从 `src/config.mjs` 取目标版本，并保留上游 `order`。`0.3.0-rc.1` 新增原生 `chat` 预设（order 2），本插件不接管、不复制；PTC、Minimal、Creator 顺延为 3/4/5，生成的四个编码预设与上游源文件逐字一致。历史 `agy-dsh-*` 与 E2 兼容行保留。
- Windows 复测默认权限 Git Bash：真机 Node 26.13.1、DSH `0.3.0-rc.1`，`bin\bash.exe` 与 `usr\bin\bash.exe` 两个入口在 `workspace-write` 下仍报 `couldn't create signal pipe, Win32 error 5`，退出码 `3221225794`，标记文件未生成，无 unrestricted 重试；`read-only` 在启动前拒绝。上游限制未变化，未放宽 ACL 或权限。
- 回归：Linux x64（Node 24.22.3）隔离 HOME 全量 121 项，119 通过、0 失败、2 项本机 AGY 认证探测跳过。Windows x64 build 26100 选跑 8 个测试文件共 64 项，64 通过、0 失败、0 跳过，含真实 `dsh plugin add`/`--dump-config`/临时 `dsh web` 的 Typert Remote 会话创建与恢复、六模式与历史 ID、模型目录、设置读写、卸载回滚，以及真实 Cordis 生态、第三方工具与压缩器。两端均无线上推理，未使用真实凭证。
- 仍待办：Desktop 安装与 GUI 六模式、设置页、模型目录、普通工具和卸载回退，需交互桌面；macOS、Android、Go Local/Remote 真机未验。未部署、未推送、未发布，未修改 dev-sg 生产运行时。

## 2026-12-13 · Windows Optimized 改用上游 PowerShell，不再要求 Bash

- 用户调整 Windows 目标：AGY Optimized 在 Windows 只要正常 PowerShell 可用，不再要求 MSYS2、Git Bash 或 `bash.exe` 在受限环境运行。Unix Bash、四个 DSH 原生编码预设、上游 `chat` 和冻结 E2 的条件保持不变。
- 实现：Windows 正式 Optimized 的 MCP 工具面由 `bash` 换成 `pwsh`（其余 `edit`、`write` 和三个 job 工具不变）。新增 `src/dsh-native/windows-pwsh.mjs`，只组合上游 `dsh-subprocess-local`、`dsh-sandbox-local`、Session 服务、`dsh-sandbox-policy` 和 `dsh-pwsh-sandbox`；PowerShell 解析与执行全部由上游 `dsh-pwsh-local` 负责，没有把 PowerShell 命令翻译成 Bash，也没有复制执行框架。权限、ACL、超时、输出上限和取消语义取自上游执行器；`read-only` 仍在插件层拒绝，未放宽默认权限。删除仅 Windows Bash 使用的 `windows-bash.mjs`。
- 提示词：Windows Optimized 的候选提示词把 shell 工具称为 `pwsh`，并说明使用 PowerShell 语法、原生 Windows 路径和 `$env:NAME`；Unix 仍为 Bash，E2 提示词未变。
- dj-pc 实测：该账户没有 PowerShell 7，只有 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`（5.1）。上游 `resolvePwshPath` 按设计回退到它，本轮即在该版本下验证，未安装或替换 PowerShell。默认 `workspace-write` 经 DSH Windows ACL 成功执行；含空格和中文的目录与文件可读写，中文输出正确，退出码 17 与 stderr 保留，`notifications/cancelled` 返回 `cancelled`，后台任务可列出、读取并取消。`read-only` 在启动执行器前拒绝。Windows PowerShell 5.1 读取无 BOM 的 UTF-8 文件仍需显式 `-Encoding utf8`，输出编码由上游执行器固定为 UTF-8。
- 启动与加载：从 `powershell.exe` 作为父进程运行 `dsh --version`、`dsh plugin --profile web list`，并执行真实安装测试（pack → `plugin add` → `--dump-config` → 临时 `dsh web` 会话 → 卸载）。该账户 PATH 无 pnpm，测试进程用当前已安装 Desktop 自带的 pnpm 作为只读 shim；这是 CLI 插件安装的宿主前置条件，不是本插件新增依赖。
- 回归：Linux x64 全量 121 项，119 通过、0 失败、2 项本机 AGY 认证探测跳过；Windows x64 选跑 8 个测试文件 64 项，64 通过、0 失败、0 跳过。未做线上模型调用，未使用真实凭证，未修改用户生产配置、认证、网络或配额，未部署、推送或发布。Desktop GUI 验收仍独立待办，本轮 Web 结果不代表 Desktop。

## 2026-12-13 · 让 AGY Optimized 跟随宿主 shell 选择

- 核对 `0.3.0-rc.1` 实包后确认：DSH 的 shell 选择在组合层完成（基础组合按平台启用 `dsh-bash-sandbox` 或 `dsh-pwsh-sandbox`，预设再启用对应的 `dsh-tool-bash` / `dsh-tool-pwsh`）。运行期唯一的公开探测点是 `ShellExecutor.program`（`{ dialect: 'bash' | 'pwsh', executable }`，源码注明可供 reporting consumer 读取）；不存在统一的“shell 工具选择器” API。两个工具包只导出 `name`、`inject`、`Config`、`apply`，模型描述没有导出。
- 实现：新增 `src/dsh-native/host-shell.mjs`，从宿主上下文一次读取 `ctx.shell.program`，把方言和可执行文件传给 overlay 与 MCP 进程；工具名、候选提示词、执行器和可执行文件都由该方言决定。只有没有宿主上下文时才使用平台回退，且仅此一处判断 `process.platform`。`agent-bundle`、`mcp-host`、`optimized-preview`、`acp-agent` 中各自的平台判断已删除。
- 执行：`pwsh` 仍组合上游 `dsh-pwsh-sandbox`（含 `dsh-pwsh-local`、`dsh-sandbox-policy`）并优先使用宿主可执行文件；`AGY2DSH_PWSH` 保留为显式覆盖。Unix 的 Bash 路径行为不变，只把硬编码的 `/bin/bash` 改为宿主 `program.executable`（缺省时仍为 `/bin/bash`）。冻结 E2 的模式、提示词、工具面和 “requires /bin/bash” 错误保持不变。`read-only`、沙箱、取消、后台任务语义未变。
- 未复制上游工具描述或执行框架：上游没有导出描述，完整复用需要挂载 tools、systemPrompt、shellEnv、workingDirectory、jobs、approval 等宿主服务并把会话上下文搬进 MCP worker，风险高于收益；因此保留薄描述与 `job_*` 桥接，并在文档中标注边界。
- 回归：Linux x64 全量 121 项，119 通过、0 失败、2 项本机 AGY 认证探测跳过；Windows x64 选跑 8 个测试文件 64 项，64 通过、0 失败、0 跳过，PowerShell 作为父进程。真实默认 `workspace-write` 下 `pwsh` 读写含空格与中文路径、退出码、输出、取消和后台任务均通过。未做线上调用，未使用真实凭证，未改认证、网络、配额或生产配置，未部署或发布。

## 2026-12-13 · 交付 0.2.1 rc.1 兼容包

- 应 Infra 的 dev-sg 升级阻塞，复核并交付已有适配成果，不新增功能。目标宿主为官方 DSH `0.3.0-rc.1`；`engines.dsh` 与可选 peer 均为精确 `0.3.0-rc.1`，未放宽范围，也未混装 SDK。
- 包版本提升为 `0.2.1`，用于区分现网仍接受 `0.2.3-alpha.3` 的 `0.2.0`，避免同版本不同 engines 造成安装歧义。运行时 ACP clientInfo/serverInfo 和 CLI 横幅同步更新；预设 ID、设置命名空间、状态文件布局未变。
- 使用隔离 `DSH_HOME` 与独立 pnpm store，从交付 tarball 真实安装为 `agy2dsh@0.2.1`；`--dump-config` 含 factory、provider、四个编码预设、上游 `chat`、AGY Native、Optimized 与历史兼容行；同一 profile 启动 `dsh web --no-open` 正常输出地址。宿主清单为 `0.3.0-rc.1`，profile 内无第二份 `@deepseek-ai/dsh`。
- 复用既有回归：Linux 全量 121 项，119 通过、0 失败、2 项本机 AGY 认证探测跳过；Windows 选跑 8 个文件 64 项，64 通过、0 失败、0 跳过。覆盖真实安装/卸载、组合、会话创建与恢复、压缩、权限、工具和 Windows 默认 `workspace-write` 下的 PowerShell 执行。未调用模型、未读取凭据、未部署或推送。
- 交付说明见 `docs/rc1-delivery.md`，包含适用宿主、安装/回滚步骤、配置与会话迁移边界及未验收项。Desktop GUI、登录后真实推理、macOS/Android/Go 真机仍未验收。

### 交付物校验

- 最终产物：`delivery/agy2dsh-0.2.1.tgz`，67 个文件，SHA-256 `ede93374a539f983d1a96ab5e659412bfb1740b05b508f8f0cf24087755d304b`。旁文件 `delivery/agy2dsh-0.2.1.tgz.sha256`。
- 解包后的每个打包文件与 `9750bbe` 对应文件逐一 SHA-256 相同；在独立 profile 再次安装为 0.2.1，`--dump-config` 仍含 factory、provider、`chat`、AGY Native 与 Optimized。包内 `docs/rc1-delivery.md` 记录适用宿主、安装/回滚与验证范围。

## 2026-12-14 · dj-pc Desktop 升级到 0.3.0-rc.1 并完成首轮 GUI 验收

- 使用应用内更新从 `0.2.2-rc.3` 升级到官方 `0.3.0-rc.1`；核对 ProductVersion 0.3.0.0、内置 `@deepseek-ai/dsh@0.3.0-rc.1`、Node 24.22.3、Electron 44.11.5、pnpm 11.28.5 和 Authenticode `Valid`。升级前备份 `%USERPROFILE%\.dsh` 到 `D:\dsh-backup-20261214`（不含凭据文件），profiles 与两个会话保留。
- 通过 Desktop 插件页安装 `D:\dsh\agy2dsh-0.2.1.tgz`（SHA-256 `ede93374…`）并启用；预设菜单显示 Standard、Chat、PTC、Minimal、Creator、AGY Native、AGY Optimized。用已有 DeepSeek 账号在 Standard 完成真实请求，轨迹页记录 `pwsh` 工具调用 `Get-Location` 及返回路径；`/compact` 压缩 6 条历史；终止 Host 后点官方恢复对话框“重启”，会话与压缩记录恢复。
- 完全退出后用内置 `dsh.cmd plugin --profile desktop remove agy2dsh` 卸载，profile 回到内置 bundles；再用同一 CLI 安装 `0.2.1` 并自动启用。GUI 的“卸载”按钮存在但未作为最终卸载路径。
- 未通过：Desktop 未提供 `agy2dsh/client.js`（带 rev 仍 404），插件设置页没有配置表单，而 Web 同包测试返回 200；dj-pc 没有 AGY CLI 和 `%USERPROFILE%\.gemini` 登录，AGY Native/Optimized 首个真实请求报 `Antigravity CLI (agy) not found`。包详情文案仍写 0.2.3-alpha.3，与实际 engines 不一致。
- 未执行 Desktop 回退；保留 `deepseek-harness-0.2.2-rc.3-win-x64.exe` 与数据备份。CUA 仅使用临时 DSH 专用 bounded 清单和 45 分钟 Interactive/Highest 任务，结束后已停止服务、注销任务并删除该清单；未改 SSH、ACL、认证、网络、RCM、Remote 或生产服务，未推送。

## 2026-12-14 · 更正 Desktop 设置页结论

- 继续排查客户端模块 404：`__DSH_BOOT__.entries` 含 `agy2dsh`；实际启动批次 URL 含 `agy2dsh/client.js`，请求返回 200。此前用单模块组合 `/plugins/??agy2dsh/client.js&rev=...` 得到 404 属于无效探测，不代表模块未加载。
- 插件详情页 DOM 中 `[data-plugin-config]` 存在，包含适配器回退模式、MCP 通道、Pi 批量编辑、AGY 默认身份、Standard 渐进披露、AGY 自动 checkpoint、压缩模型、打开宿主配置及宿主 AGY CLI 状态。设置页只是位于长 README 下方，需要滚动。截图 `delivery/screenshots/06-plugin-settings-page.png`。
- 因此前一轮“设置页缺失”的结论作废；Desktop 设置页通过。AGY CLI 未安装、Google 未登录仍是真实推理阻塞；包描述仍写 0.2.3-alpha.3 的文案问题仍在。

## 2026-12-14 · AGY SQLite checkpoint 在异常结束时仍可恢复

- 现象：会话 `3f8a351a`（provider `antigravity-acp`，`claude-opus-5-5` → `gemini-4-neon`）连续报 `Antigravity CLI conversation replay is 154629 bytes, above the 150000-byte limit`，手动 `/compact` 同样失败：压缩摘要请求走同一 provider，被同一道上限拦住，错误提示“先压缩”但压缩自己进不去，形成死锁。
- 根因：`planTurn` 的 `restore` 档只认 assistant 消息 `source.replayState` 里的 SQLite checkpoint，而 checkpoint 原本只在 `end_turn` 收尾时读取（`#turnEnded`）。该会话 turn 1 以限流错误结束（`turn/end` `QUOTA` 429），没有 end_turn 消息；整份会话 32 条带 `replayState` 的 assistant 消息 checkpoint 全为 `undefined`。用户随后切换模型，`parkedTurnMoves` 又作废了 live ledger，于是只剩 `fresh` 全量文本重放（220283 字节）→ 撞 150000 字节预算被拒发。
- 修复 1：新增 `#recordCheckpoint`，在 tool-call park 边界也为即将提交的 assistant 消息记录 checkpoint（受 `nativeCompacted`、`summaryOnly` 保护，同一会话同一原因只上报一次）。park 消息是失败轮里 DSH 唯一已提交的锚点，因此限流、abort、宿主丢失之后，下一轮可以 fork 该 checkpoint 只发后缀，不再整段重放。
- 修复 2：`conversation-store.mjs` 读取改为 `readStoreSnapshot`——先直连只读打开；遇到 `SQLITE_CANTOPEN` 或 `SQLITE_READONLY`（WAL 库要在不可写目录里建 `-shm`）时，把库与 `-wal`/`-shm` 复制到临时目录读快照，读完删除，绝不改动原库；fork 的源库读取走同一路径。sidecar `.checkpoints` 写不进去时抛出带完整路径的错误，而不是留到后来表现为“没有 checkpoint”。
- 可观测性：`AgyBridgeHost` 新增 `onCheckpointError`，`llm-provider.mjs` 接到 `ctx.logger.warn`；原先 `#turnEnded` 里静默吞掉异常的 `catch` 已删除，改为经该回调上报。
- 回归：`test/omp-acp-capabilities.test.mjs` 新增 2 项——park 阶段记录 checkpoint 且宿主中断后走 fork（提示词不含历史、suffix < 1000 字节、fork UUID 与源不同），以及快照回退读取与非可写 sidecar 的具名报错。临时移除 park 处的 checkpoint 记录，新测试即失败，确认不是空测试。Linux x64：除安装型 e2e `dsh-plugin-integration.test.mjs` 外 121 项，119 通过、0 失败、2 项本机 AGY 认证探测跳过；该 e2e 因本会话沙箱对 `~/.npm`、corepack 与 pnpm store 只读而无法执行，与本改动无关。
- 成本：6.1 MB 真实 AGY 库上一次 checkpoint 读取约 9.6 ms，常规小库更快；频率为每个工具调用一次。

## 2026-12-14 · 压缩撞 AGY 重放预算时自动改用回退模型

- 现象：AGY 会话的历史超过 150 KB 后，普通轮次报 `CONTEXT_WINDOW_EXCEEDED`，DSH 随即触发自动压缩，而压缩请求仍走同一条 AGY 路由，被同一个预算拒收；用户把会话模型切到 `deepseek-official/deepseek-flash` 后手动 `/compact` 依旧报同一错误（会话 `3f8a351a`，seq 253-257）。
- 原因：`@deepseek-ai/dsh-compaction-basic` 的 `conversationTarget()` 依次取“最后一条 assistant 消息的路由 → 会话请求头 → agent 选项”；切换模型只影响下一轮请求，不改变已存在的 assistant 消息。该会话最后一条 assistant 消息仍是 `antigravity-acp/claude-opus-5-5`，因此压缩始终回到 AGY，形成“要先压缩才能继续、压缩又需要越过预算”的死锁。
- 实现：AGY 适配器在一次压缩请求（`purpose === 'compaction'`）收到重放预算失败时，把同一份 `messages` 委派给回退路由重新生成摘要，并转发其流式分块；调用方仍以为摘要来自原路由，DSH 的压缩流程无需改动，Standard 预设与 AGY 预设都覆盖。
- 配置：新增成对的 `compactor.fallbackProvider` / `compactor.fallbackModel`（空 = 未设置）。两者都为空时自动使用宿主 `agentDefaultModel.currentSelection()` 的模型，即“非 AGY 模式下的默认模型”；若该默认模型本身是 `antigravity-acp` 则视为无回退，维持原有报错。
- 边界：回退路由绝不接受 `antigravity-acp`（同预算再试一次没有意义）；委派请求不带 `sessionId`，避免回退适配器继承它没有产生过的 AGY 会话状态；回退路由自身失败时只记录日志并照常抛出原始溢出错误，不掩盖真实原因；普通轮次不会被改写路由。
- 设置页：新增“压缩回退模型”选择器（首位“宿主默认模型”＝清空两个键），模型来自目录且过滤掉 `antigravity-acp` 组；`src/webui/schema.mjs` 同步暴露两个可写键，README 速查同步更新。
- 回归：`test/timeout-compaction-context.test.mjs` 新增 1 项覆盖五种情形（配置回退、自动回退、默认模型仍是 AGY、回退路由损坏、普通轮次不改路由）；`test/config-and-groups.test.mjs` 覆盖成对归一化，`test/webui-settings.test.mjs` 覆盖设置页选项过滤与提交。去掉委派分支后新测试失败，确认非空测试。Linux x64：除安装型 e2e 外 122 项，120 通过、0 失败、2 项本机 AGY 认证探测跳过。未在真实 AGY 上复验端到端压缩，未部署、未推送、未动生产配置。

## 2026-12-14 · AGY 末尾返回 HTTP 错误时将轮次标为失败

- 会话 `3f8a351a` 第 4 轮第 80 步的 AGY 生成日志报告 HTTP 404。ACP 将 `⚠ NOT_FOUND (code 404): Requested entity was not found.` 作为正文返回，桥接层提交了 `stop`，DSH 将该轮记为 `completed`。上游未指明缺失资源。
- 在 DSH 推理桥、AGY Native 和 Optimized 中识别 `end_turn` 前独占末行的 AGY HTTP 错误。保留状态码和错误详情，404 映射为 `HTTP_404`，不把告警提交为正常回答。普通警告、行内示例、后续生成成功的提示继续显示。保留原有配额处理和 DSH 重试策略。
- 用原错误复现了修复前的误判。脚本化 ACP 覆盖分块提示、普通回复和工具完成后报错，再用 SQLite 检查点恢复，验证只重放后缀。Linux x64、Node 24.22.3、DSH 0.3.0-rc.1，pnpm 12.26.0 建立锁时遇到只读目录，换用隔离 HOME 与运行目录、pnpm 11.28.5 后，完整回归 129 项，127 通过，0 失败，2 项真实 AGY 探测跳过。含临时 Web profile 安装、远程协议及卸载测试。预设一致性和差异检查通过。
- 本地候选包 `delivery/agy2dsh.tgz` 保留 0.2.1 版本，68 个条目与打包预览及工作区内容核对一致，SHA-256 `e8da3548d04afaf9b43b8b768397d489985e78d41ac85fd7690ef1991b8d93e0`。未修改现网插件或原会话，未调用线上模型。

## 2026-12-14 · 合并设置页与服务端修复，适配 DSH 0.3.0-rc.2

- 本地 `compat/agy-rc2` 的合并基线 `68a156e` 包含 `78fdbc0`（工具检查点、压缩回退、轮末 HTTP 错误）和 `6548944`（设置页重写）。解决客户端和测试冲突，摘要与回退模型共用模型目录，回退选项排除 `antigravity-acp`，回到宿主默认值会成对删除用户配置。
- `agy2dsh@0.2.2` 的 `engines.dsh` 和可选 peer 均精确锁定 `0.3.0-rc.2`。宿主状态、CLI、ACP/MCP 从同一份清单取版本。修正中英文包描述，交付包排除旧版交付记录与内部设置页任务说明，仓库保留历史。rc.1 升级指南中的电脑操作插件迁移与本包无关。对照 rc.2 实装的 AgentLoop、预设、压缩器、工具、插件设置槽位与表单接口，重新生成四个编码预设，只有来源版本注释变化，`chat` 仍由宿主管理。
- Linux x64、Node 24.22.3、pnpm 12.29.0，隔离 HOME、关闭联网探测、指定 rc.2 CLI，`node --test --test-concurrency=1 test/*.test.mjs` 共 131 项，129 通过，0 失败，2 项真实 AGY 探测跳过。包含临时 Web 安装、目录、第三方工具和预设、历史恢复、设置成对读写和卸载。Chromium 在 1280×850 与 390×844 下实测设置页，检查开关和窄屏回退菜单间距。预设生成一致性及 `git diff --check` 通过。
- 卸载后若用户层保留 `agy2dsh` 设置行，组合会提示该行找不到，原生预设已还原。未验证生产组合、真实模型、跨版本升级回退、Windows Desktop 或移动真机。未部署或推送。

## 2026-12-14 · 同一 DSH 会话内独立切换推理模型

- 在原工作分支保留 `backup/agy-before-orthogonal-78fdbc0`，快进到本机 `compat/agy-rc2` 的 `c25566b`。沿用 0.2.2 及 DSH 0.3.0-rc.2。要单独撤销本轮源码变更可对本次提交执行 `git revert`，保留 rc.2 基线。没有部署、推送、发布、重载或修改运行中服务的配置。
- 模式固定执行循环、系统提示和工具集合。DSH Native 复用上游 `ReactLoopAgent`。两个 AGY 产品预设锁定当前轮的 provider、model 和 reasoning effort。原 AGY 路由核对 ACP selector，外部路由通过独立 `--app-data-dir` 和逐进程本机回环，调用 DSH `llm.prepareCall` 和流式适配器。只接受有本轮标记及对应系统段和工具的主推理，标题等请求在本地拒绝。外部模型密钥由 DSH 持有。保留真实终止原因、用量、缓存、思考块及工具结果配对。
- 以 DSH 事件、摘要、保留消息、附件和审批为准。跨 provider、外部模型或身份切换在轮次边界内部重建 ACP 会话。已完成工具作为历史，供应商专属思考和签名限制在相符的调用链内。恢复时只有明确的会话丢失错误允许自动重建。Native 的 artifacts 从当前绑定目录读取。Preview 使用 `optimized` MCP host，限当前会话注册，沿用工具名前缀 `mcp_e2_`。冻结预设 `agy-optimized-e2` 没有参与切换。
- 实测环境为 Linux x64、Node 24.22.3、AGY 1.5.28、独立 Cordis 和临时 DSH 会话。`test/fixtures/orthogonal-live.mjs` 通过实际 agent factory、官方 DeepSeek 和 PI-AI 适配器运行。每组独立创建一个 DSH ID，组内校验相同 ID、请求头、回答来源、ACP 选项或 `llm/stream`、随机口令、文件内容及每次调用唯一的配对结果。外部模型的多步输出用量与 DSH 记录一致。没有在生产 Web 界面操作。
- A 通过。`agy-native` 的 Gemini 4 Neon 读取，DeepSeek Flash 和 Magpie GPT-6.3 Astra 各编辑一次，Gemini 再读。文件阶段依次为 0、1、2。两个外部模型均收到 Native 系统段、persona 和 15 个工具，先返回 `tool-calls`，再返回 `stop`。
- B 通过。`agy-optimized-preview` 从 Gemini 切到 Flash，收到 Preview 策略、persona 和 10 个工具。在 Flash 发出 `mcp_e2_edit` 时选择 Gemini，本轮仍由 Flash 一次性审批后编辑并处理结果，下一轮切回 Gemini。补测 `B --compact`，DeepSeek 摘要覆盖 12 条事件，Gemini 无工具读回归档码和口令。
- C 通过。Standard 的 Flash → Gemini → Flash 依次执行 `read`、`edit`、`read`。三轮均经过真实 `ReactLoopAgent` 与 DSH 工具注册表。测试进程只注册限定到单个临时文件的两个工具，Gemini 走 `antigravity-acp` 的 MCP 挂起与恢复路径。
- D 通过。Native 从 Flash low 启动，关闭并重连测试 ACP 进程后沿用原内部 ID，未调用工具即可答出文件随机值。切到 Gemini 编辑，再回 Flash 读取。`BasicCompactionEngine` 只发出一次 `purpose=compaction`，覆盖 15 条事件。确认归档码保留、原填充已移除，再无工具读回。下一轮在首个文本或思考增量取消，适配器信号中止，DSH 记录 `aborted`。未注册的测试 provider 返回 `NO_ADAPTER` 并且没有发出推理。改选 Flash high 后同一会话恢复。
- 早期 B 压缩样例中摘要只声称保存了归档码，实际省略了值。核对 DSH 保留内容和 ACP 输入后，把“摘要包含原值”和“接手模型能读回”拆成独立断言。摘要依然可能丢失细节。未调整 150,000 字节重放保护。主请求识别依赖 1.5.28 传输格式。402 和 `max-tokens` 使用真实 AGY 搭配受控适配器验证。未验证 Windows 实机、在线 AGY 计划审批、任意第三方模型和超长历史。
- `node --test --test-concurrency=1 test/*.test.mjs` 共 143 项。隔离 HOME 通过 141 项，0 失败，含 rc.2 临时 Web profile 安装、配置、远程协议和卸载。该环境跳过的两个 AGY 探测在独立登录目录补跑，2 项通过。预设生成校验、`git diff --check` 和 `npm pack --dry-run --ignore-scripts` 通过，打包预览共 69 项。已移除三个测试登录符号链接，确认原文件仍在。

## 2026-12-14 · 在独立 SQLite 副本上重建 AGY 1.5.28 的结构化历史

- 基线 `43b0cf8288947c80724fc811c3e7ad247f731b83`。沿用 agy2dsh 0.2.2 和 DSH 0.3.0-rc.2。未部署、推送或重启常驻服务。回滚可撤销本次提交并重装旧包。DSH 事件和旧 AGY 工作库保留，旧实现继续使用已有的安全重放上限。
- 共用 `src/acp/native-history.mjs`、`protobuf.mjs` 和 `conversation-store.mjs`。握手、原生 schema、工作目录、代理和空库必需匹配。早期试验中只建空表会让 DSH 桥接载入 Native 默认工具，最终改用当前 worker 无推理 `session/new` 后关闭，`VACUUM INTO` 到私有副本。事务中写入 type 14、15、132，逐字段回读验证，独立记录 `kind=imported`。已生成 checkpoint 不接受零代记录。验证过的分支只改已知 ID 字段并重算指纹。禁止把 Native 工具定义带入 Standard。
- 适配器优先使用可用的实时会话或匹配的分支。Native 和 Optimized Preview 在切换、丢失、已提交压缩及已结算的同轮续接处按 DSH 可见历史投影，模型和加载确认后才提交绑定。保留既有在途任务所有权检查、审批和旧版本文本预算。普通步骤按 UTF-8 保守限制 190,000 字节，工具正文 48,000 字节。超限明确失败，摘要可走已配置回退。没有修改 AGY 或启动额外的初始化推理。
- Linux x64、Node 24.22.3、原版 AGY 1.5.28。`test/fixtures/sqlite-live.mjs` 用本地 Gemini 回环捕获两个产品入口。B1 八条正文共 403,100 字节，首轮前取消时为 8 步、0 生成、0 执行、0 请求。重启复用同 ID。桥接首次发送、完成后分支再发送、Native 重启首次发送均逐条核对角色、完整正文、SHA-256 和首中尾标记。两条连续 124,995 字节用户正文保持独立。单条 300,000 字节请求发出前拒绝。三个工具调用含同批双调用、两轮结果、错误、两张图片和 60,023 字节助手正文。八组真实工具回环分别覆盖读、双读、写、跳过、图片、在途任务、候选失败恢复和取消。仅更新捕获与断言，没有改模型 fixture 的回答。
- 独立 Cordis 联网实测使用真实模型、临时文件、DSH 会话和限定工具。A/B/C 各插入四条共 205,073 字节的合成 DSH 历史，按全文核对工具调用前后的适配器输入或 AGY 库位置。A Native 依次 Gemini 4 Neon、DeepSeek Flash、Magpie GPT-6.3 Astra、Gemini。B Optimized Preview 依次 Gemini、Flash、Gemini，验证 `mcp_e2_edit` 及轮中选择下一模型。C Standard 使用 `ReactLoopAgent` 依次 Flash、Gemini、Flash。三组分别用 Flash 压缩 21、16、15 条事件，验证原填充移除和 Gemini 无工具读回归档码。D 另验重连、取消、无适配器、恢复。Claude Sonnet 5.5 在 C 第 2 轮返回 `QUOTA`，四段正文 SHA-256 匹配库内步骤 4–7，未验证 Claude 成功。没有对线上加密请求声称逐字抓包。联网用例完成后补充了首轮前热连接和回读保护，最终包重跑了本地回环和全量回归。
- 隔离 `node --test --test-concurrency=1 test/*.test.mjs` 全部 149 项通过，0 跳过。预设校验、差异格式检查和 npm 打包清单检查通过。71 个打包文件逐字节一致。通过 `AGY2DSH_TEST_TARBALL` 指向交付包，重打比对 SHA-256 后在临时 Web profile 安装、加载配置、启动临时 Web、验证远程协议再卸载。`delivery/sqlite/agy2dsh.tgz` 的 SHA-256 为 `e7274bbb86d2cd5a29ec02ff30e266533e68ddc12ba068fc845ffd7d94c9a9e6`。隔离登录文件和测试链接均已清理，核对原登录文件仍在。产物和脱敏证据留在仓库工作目录，未加入 Git。未验证 Windows、生产 Web 部署或其它 AGY 版本的 SQLite 格式。

## 2026-12-15 · agy2dsh 0.3.0 正式入口、运行副本与验收

- 从 `4aa0d89` 继续，保留 SQLite 投影和模型正交切换。正式新建保留 AGY Native、DSH 原生编码预设、Chat 与第三方预设。Web、Remote 和 RCM 使用同一个过滤后的列表，显式创建或选择 Preview、E2 也会被拒绝。旧默认映射只影响新建，六个历史注册及恢复路径保留。
- 正常启动自动准备 1.5.28 和工具隔离的桥接定义，按需创建临时钩子视图。Google 两端清单在验证期间由 1.5.30 变为 1.5.31。实测 Linux 安装 1.5.31 时并发准备只下载一次历史包，可离线复用、关闭接管、修复受损副本。原版未改。工作进程校验版本、SHA 和结构化载入能力。默认拦截独立副本两处自动检查点判断，关闭后改用已验证的原版。Windows 修改副本不保留有效厂商签名。与模型上下文裁剪、单步 190,000 / 工具正文 48,000 字节限制分别处理。
- 两次 `npm pack` 完全相同，72 项与源文件逐字节相同。`delivery/0.3.0/agy2dsh.tgz` 的 SHA-256 为 `8e91fe0197db9cd65976f49c4d07c8d7ff159e9e742f0a57d962b09915ba696f`。两个独立空白 HOME 下经官方 Web CLI 分别新装和从生产 0.2.2 升级，验证自动准备、新建与拒绝、七组冷恢复、第三方接入和卸载。卸载后人为添加的覆盖项会收到宿主缺少目标的提示。相关回归 117 通过，隔离时跳过的本机传输及协议检查另在已登录环境 2/2 通过。
- 最终包 Linux 原生 Hydrogen → Flash → Hydrogen、Standard Flash → Hydrogen → Flash，均由 Flash 压缩，最后 Hydrogen 无工具续接。共 5 轮 Hydrogen low 有实际 ACP 选择回执。两组均按四条导入 205,073 字节、真实读改查、核对两份 SQLite 正文哈希。没有抓取 Google TLS 正文。Windows 原生使用已有 DeepSeek Flash 完成 5 轮、同 ID 断线恢复、压缩及无工具续接。预验发现同一路由热连接漏掉追加历史，补上已完成回合指纹校验。Flash 推理会复述回执，验证改按完整双字段匹配。
- 本地模型回环压力测试使用两端真实 1.5.28。八轮高压时原版在第 4、7 轮各产生一个检查点，运行副本为零。手动压缩均一次。Linux 另验临时命令钩子、DSH 压缩及同轮续接。Windows 主机正式安装 Google 签名有效的原版，已发起官方登录，尚未验证该机 Google 推理。
- dj-pc 在 Session 1 以 Windows PowerShell 5.1 独立任务依次切换 Desktop 和 Web。Desktop 保留原 bundle，以 pnpm 离线生成 Electron 专属 profile 的依赖变更，Host 88736 → 89608，Web 尚未安装插件时首次生成匹配副本，匿名探测 401。Web 82576 → 94832，插件管理器自报 0.3.0，状态 ready，Remote 认证、SSE 2 和六项正式目录通过。两端各 72 项核验通过，10 份共享会话日志逐字节保留，原始附件数为零。已保留受限备份，独立任务退出码均为零，临时任务注册均已移除。dev-sg 另按在途会话空闲条件交接，切换结果单独记录。未推送或公开发布。

### 2026-12-15 · 0.3.0 部署交接及复核

- 版本提交 `d1a402df325339ee0da602d41ec81188e5e271b3`。Windows PowerShell 5.1.26100.3624 复验两份已部署插件，自动发现均指向原版，Google Authenticode 为 Valid，运行副本 SHA-256 均为 `5229e2ca2b1c33f57d93a329f45c6c473e6ecdb78ce8d6515f5015351f75e1f3`。补充记录 `delivery/0.3.0/windows-postcheck.json` 的 SHA-256 为 `3b70d6affe197c56e2f322ea1b7b9314adfb9e0648d48a7656ff14ea80527924`。
- dev-sg 于 02:52:31 UTC 通过一次性独立用户单元 `agy2dsh-030-devsg-20261215.service` 进入空闲等待，最长三小时。候选已完成 72 项匹配，原 Web 进程 1372625 仍运行 0.2.2。独立回执位于 `/home/dev/.cache/agy-release-work-20261215/ops/status.json`。截至 02:55 UTC，宿主仍有其他任务和本会话在途，保持 `WAITING FOR IDLE`。私有副本交换和逆序回退均已演练。脱敏归档的 48 个文件已从全新目录解压复验。严格部署检查 `node evidence/verify.mjs agy2dsh.tgz --require-deployed` 在等待状态下正确拒绝通过。最终回执及 `SHA256SUMS` 由独立进程更新。

### 2026-12-15 · dev-sg 首次回退复查和清单校验修正

- 03:01:29 UTC 首个独立单元退出 3。新旧版均触发 `changed-plugins`，原回执保留 `ROLLBACK INCOMPLETE`。原检查遇到第一项清单差异便退出，后续数据检查没有执行。复核 PID 1540260 的插件管理器自报 0.2.2，原包装载及六个安装目标已逐一匹配备份，0.3.0 已回到私有交换目录。Remote 认证、SSE 2、匿名 401、RCM 桥 12 模型、历史和邻接服务检查通过。
- 将备份重算哈希并逐份对照现态。第一次恢复核对时 176 份文件相同，4 份解压后保留整个旧前缀，新增 106 个事件。原 180 会话、103 摘要、47851 个工具结果及 128 个附件全部保留，未覆盖后续更新。证据在 `delivery/0.3.0/evidence/deploy/dev-sg-{attempt1,recovery,old-live}.json`。
- 宿主目录选择器用 `ctx.loader.create({ name })` 挂载 `@deepseek-ai/dsh-host-directory-picker-browse`，Cordis 的 `EntryTree.ensureId` 为无显式 ID 的内存条目生成随机值。旧算法把它当作持久身份参与有序摘要。以真实 245 行和已安装生成器复现单独更换 ID 即失败。第一次没有逐行快照，保留这一证据边界。重试要求后端唯一、无补丁、不可寻址且 active，校验加载来源和模块哈希，其他条目保持严格身份和状态检查。双入口 212 项 active、33 项停用，低层差异样本、两条路径各四组故障与正常用例均通过。新报告独立采集服务、插件、目录、数据和相邻服务结果。沿用 `d1a402d` 产品包，未触碰 Windows 安装或账号。

### 2026-12-15 · dev-sg 0.3.0 正式切换及最终验收

- `agy2dsh-030-devsg-retry-20261215.service` 在 03:31:54 UTC 独立启动，确认空闲后 04:15:11 开始备份，04:15:21 完成。DSH Web 主进程由 1540260 切至 1583490。04:16:02 记录 `CUTOVER OK`，单元结果 success，退出状态 0。私有 `retry/status.json` 与本次备份目录的 `result.json` 一致。插件管理器自报 0.3.0，运行副本 1.5.28 ready，压缩接管开启。Web、Remote 和 RCM 均隐藏 Preview、E2 及历史别名。Remote 认证、SSE 2、匿名 401、桥接 12 模型及历史查询通过。两套 RCM 和 Magpie 的进程、启动实例均未改变。
- 25 项检查全部通过，两轮抽样均为 245 行、212 项 active、33 项停用。目录选择器内存 ID `c4cf4c4f` → `073929bf`，另外仅 `agy2dsh`、`agy2dsh-agent-factory`、`agy2dsh-llm-provider` 三行的代码哈希和版本随交付包更新。两轮均无未预期差异，插件配置与目标外文件在切换期间保持一致。独立进程再次核对同一 PID、清单及历史，结果 `VERIFIED`。
- 第二次空闲备份和切换后均为 188 个会话、170 条摘要、73443 个工具结果、128 个附件，逐类哈希匹配。对照第一次备份的 180 份日志，174 份完全相同，6 份保留完整旧前缀并追加内容，另有 8 个新会话。首次 103 条摘要、47851 个工具结果和 128 个附件均保留。06:43 UTC 再验 PID 1583490 的 245 行清单和服务状态均与上线时一致，现有 198 个会话。原 188 份日志中 185 份相同、3 份只追加，另增 10 个会话和 30 个附件。Web 配置文件的后续写入时间为 05:49:52 UTC，06:43 复查时整文件摘要已与部署快照不同。仅凭原哈希无法确定具体改动内容或操作者。当前未发现 AGY 专项覆盖，保留后续写入，未恢复配置。
- 产品提交 `d1a402df325339ee0da602d41ec81188e5e271b3`。`delivery/0.3.0/agy2dsh.tgz` SHA-256 `8e91fe0197db9cd65976f49c4d07c8d7ff159e9e742f0a57d962b09915ba696f`。`evidence.tar.gz` SHA-256 `3a3fd2a24677f328e5eb245411b71aa8837c06558bebd3b3f4af55a12ecf6965`。归档 54 项与源证据逐项一致，原目录和全新解压目录均通过 `--require-deployed`。独立补充 `dev-sg-postcheck.json` SHA-256 `ef8475f0a77ac8de205924611740b6f58351d0f4b98c4527bba715e581b4bdf7`。Linux 真实 Hydrogen 和 Windows 真实 Flash 结果保留，未确认 Windows Google 浏览器授权。未推送、未发 PR、未发布。

### 2026-12-15 · 审计 2、3、5、6、7、9 本地修复与 Hydrogen 验收

- 基线 `7566b33`，实现与回归 `25d8226`。新增可关闭的摘要回退和逐次实际路由归属、事务化 SQLite 状态与引用回收、单条长消息多步导入、ACP 工具图片批量接收、模型目录与分项诊断。真实重开暴露 rc.2 格式 v4 要求，已补齐新写助手消息的 `source.kind`。未迁移生产库或改写历史日志。
- 37 个脚本语法及空白检查通过。隔离串行 219 通过、0 失败、1 跳过。原版 AGY 1.5.28 回环验证 Native 和 Bridge 的长消息、并行工具结果及重组哈希。已有登录的 Hydrogen low 完成 300,000 字节单条输入与关闭后重开续聊，首轮两段重组一致，两轮各一条回答、零工具、零摘要。范围、排除项、物理角色限制、回滚与命令见[审计记录](docs/audit-20261215.md)。
- 撤回第 4 项由合成标记丢失推断实际性能下降的判断，机制交由独立「AGY 逆向」研究。本轮未改检查点补丁及压缩策略。保留原有 Pi 工作区改动，未推进 8、10。未推送、发 PR、发布、替换现有安装、部署或重启服务。

### 2026-12-15 · 复核后补齐当轮工具分步与持久删除回收

- `e8c09c9` 记录修复前可复现的原版 AGY 1.5.28 行为。MCP 工具提供 83,911 字节错误正文，完整到达 DSH，模型侧只收到 49,176 字节错误字段。`a27667e` 接入逐批核对和独立续跑。无摘要器、低压力、先短后长三组原版回环均验证了 47,985 + 36,181 字节的物理分段、原文哈希、一次 MCP 执行和零摘要。局部读取和成功预览仍按上游返回保留。
- `f45fabc` 通过 rc.2 已发布 JSONL 日志的持久核对自动释放删除会话的引用。真实持久层隔离删除覆盖跨实例、分支、检查点、租约和任务保护。状态库 v2 增加来源和挂载记录，旧绑定缺少发布证据时保留。五组定向回归 83 项通过、0 失败、0 跳过。详见[补充验收](docs/audit-20261215.md#第-5-和-9-项定向复核)。
- 仅本地提交。未执行第 4 项产品改动，未动 Pi 九行注释、8、10、Experimental 或生产安装，未推送、发布、部署或重启服务。

### 2026-12-15 · 第 4 项获批后实施前缀防护与 DSH 压缩交接

- 基线 `5020c97`，代码、设置和测试 `2d5262ab703ab50e093a17206b1c491458b6b86f`。旧五对 A/B 直接驱动原版和旧禁检查点版，只有 18 字节标记和模拟 usage，没有运行插件与 DSH 压缩器。撤回从该样本推断插件长期性能下降的结论。原生钩子在序列化之前触发，看不到本次最终起点。固定版本独立副本在 `DefaultSerializer.Serialize` 内层返回后拒绝本次或继承的未授权前移。手动检查点对照可继续。
- 以当前 DSH 分支、已提交摘要与保留尾部为准，轮首计入待发输入，工具后逐批核对。危险路径在结果落盘和原请求确认停稳后，才由当前引擎压缩或完整重建，校验导入、模型、修订及绑定。AGY 摘要用独立辅助会话，按实际选区和既有开关回退。SQLite 一致读、步骤输出、图片及父子来源引用接入原状态库，未引入生产 Python 依赖。
- Linux x64、Node 24.22.3、rc.2 隔离离线 261 通过、0 失败、1 跳过。11 组完整插件回环核对 40 个主请求、7 个 AGY 摘要和 9 个辅助请求，50 份 SQLite 快照。另验图片、独立摘要、低压放行、真实输出侧车及 300,000 字节输入冷续接。真实 Hydrogen 有界执行两轮、一次读取、一次手动摘要，销毁宿主和工作进程、删除库存后冷续接命中订单、库位与余量。最终主机小改后复跑离线，未重复在线消耗。仅该样本语义命中，Windows 只做静态验证。
- 详见[工程和验收记录](docs/retention-20261215.md)。本地证据以 `delivery/retention-guard-20261215/INDEX.md` 为入口，生成物不提交。原版及旧副本哈希复核未变。关闭接管后新会话使用原版。未改 Pi 九行注释，第 8、10 项继续暂缓，Experimental 未上线，未推送、发布、安装、替换或重启生产服务。

## 2026-12-15 UTC · 0.3.1 x64 实包与 dj-pc 验收

- `d11b6f0` 单独纳入 Pi 九行注释，`c6e716c` 设候选版本。0.3.0 真实双轮样本缺少助手来源类型，旧版自身和初始候选均在 rc.2 解码时拒读。`b74fe55` 对绑定、格式与路由明确的旧记录做内存兼容并重新走宿主校验，保留磁盘原文。最终包 `delivery/0.3.1/agy2dsh.tgz`，SHA-256 `d07f0044de9d7b7d40e56145c969df230f3ec3a80ef4e01b49d644335c04f947`。
- Linux 隔离离线 265 通过、0 失败、1 跳过。实包新装、升级、重装和冷续接通过，旧绑定、摘要、附件及引用保留。两套快照可恢复，一套旧包同 ID 续写，另一套恢复到旧包缺字段的既有失败。Windows 真实守卫拒绝危险请求、重建、工具单次执行和压缩通过。dj-pc 真实 Hydrogen 两轮一次读、一次压缩，冷重挂后零工具，订单、库位、余量精确命中。
- 详见[候选验收单及回退限制](CANDIDATE-0.3.1.md)。仅本地提交，未操作正式安装或服务，未推送、发布或部署。

### 0.3.1 交付补记 · Windows 登录说明

- `3b1cc49` 补充 PowerShell 找不到 `agy` 时的官方默认路径调用。原实测包移至 `delivery/0.3.1/tested/agy2dsh.tgz`，运行记录仍归属 `d07f0044…`。同版本重打的 `delivery/0.3.1/agy2dsh.tgz` SHA-256 为 `942926e2c88d5ccf11d3b6690498691fdd9d32a4b4ce2175cf5f4631a2086049`。只读核对 83 项，仅 `docs/install.md` 内容变化，未重跑登录、安装、升级或推理。

### 2026-12-16 · 正式发布前收尾

- `0083ae8` 澄清 README、安装和设置文档中的 AGY-only 首用路径：完成 AGY 登录、安装启用插件后直接在模型选择器选 AGY，无需另配非 AGY 模型或 API Key；额外模型只用于跨提供商切换或可选的压缩回退，宿主默认模型为空或仍为 AGY 时不产生非 AGY 默认回退。同期补充官方 Desktop 从解压目录安装的说明。
- `de2a7af` 增加无凭据离线 CI 工作流 `.github/workflows/ci.yml` 和 `scripts/check-package.mjs`；在干净临时目录安装固定 DSH rc.2，执行包结构/导出/打包检查、预设检查和跳过真实 AGY/真实安装/ACP 探测的离线测试，本地等价检查 265 通过、0 失败、1 跳过。尚未推送，GitHub Actions 远端未运行。
- dj-pc 官方 Desktop `0.3.0.0`（文件版本 `0.3.0-rc.2`，内置 Node 24.22.3）使用隔离用户数据目录和 DSH_HOME、同一 LENOVO 用户，通过官方插件页安装并启用 `942926e2…` 候选。83 个文件哈希匹配，自动准备的守卫哈希 `3117a5cd…` 一致，设置页显示 AGY 登录已就绪、ACP 8 个模型、接管压缩和压缩回退默认开启；正常选择器选到 `gemini-4-hydrogen`。High 和 Low 有界真实请求均收到 AGY 上游 HTTP 429 `RESOURCE_EXHAUSTED`，已停止，无助手回复或工具调用；正常退出重开后同一会话、两轮记录和模型选择恢复。正式 Desktop 五个原进程和配置未改，临时隔离目录/任务/端口已清理。详见 `delivery/0.3.1/desktop-run/INDEX.md`。
- 最终交付 `delivery/0.3.1/agy2dsh.tgz` 源码 `de2a7af80e1e3814bdf457c26dc2580e426389e5`，SHA-256 `307d36733cedf2d6ce0136b4710b8d6ae10c9e9bc2ca3ae540a31e581f6f859c`，84 个包文件。相较 Desktop 实测包仅新增 CI 检查脚本并更新 5 个文档，运行代码、配置、入口、预设与语言资源逐字节一致；旧 `d07f0044…` 和 `942926e2…` 实测包及日志归属保留。`delivery/0.3.1/verify.mjs` 只读复核通过。未推送、发布或部署。

### 2026-12-16 UTC · Desktop 真实推理修复与复验

- `1e6e3a0` 修复官方 Desktop 暴露的四个问题：`agentPresets.select` 拒绝在 AGY Native 与 DSH 预设之间就地切换不同 Agent 循环（返回 `agent-preset/locked`，由新会话创建路径按目标预设重建）；组合包 `cordis.patch.yml` 禁用与 AGY 上游不兼容的 Web 开发上下文；AGY Native 移除官方全局 stock coding-agent persona 追加并保留自定义 persona；`normalizeAcpUsage()` 返回 DSH 扁平 `TokenUsage`，旧嵌套用量记录在 `decodeStoredLog`/`readStoredLog` 读取内存中归一化，不改写磁盘日志。`8e007e4` 更新选择时机与提示词兼容文档。
- 官方 Desktop `0.3.0.0`（文件版本 `0.3.0-rc.2`，内置 Node 24.22.3，Chrome 152）使用隔离 profile 复验。修复前发现首次请求因空白会话先按默认 Standard 创建、界面改选 AGY Native 仅重组插件而实际走 Standard 桥接；该路径携带 Web 开发上下文收到 429。修复后 AGY Native 通过新任务默认预设创建，真实 `Gemini 4 Hydrogen` Low 返回 `DESKTOP-AGY-OK`，正常退出重启后同一会话恢复并续接 `DESKTOP-AGY-2`，界面 `2 轮 2 步`、无历史 `NaN`；Standard 加 AGY 模型也返回 `DESKTOP-AGY-OK`。AGY 库确认 AGY Native 不再含 DSH persona/runtime/工具，Standard 以 Antigravity 身份替换且无 Web surface；旧嵌套 usage 会话可正常投影。
- 修复实测预检包 `delivery/0.3.1/tested-desktop-fix/agy2dsh.tgz`（`15a01a63…`，源码 `1e6e3a03…`，84 文件）在隔离链接候选目录更新后验证；最终交付 `delivery/0.3.1/agy2dsh.tgz`（`66a14741…`，源码 `8e007e46…`，281,684 字节，解包 957,738 字节，84 文件）与该实测包仅 5 个文档不同，运行代码、配置、入口、预设和脚本逐字节一致。上一版 `307d3673…` 保留在 `delivery/0.3.1/previous-307d/`。旧 `d07f0044…` Linux/Windows Web 完整运行和 `942926e2…` 修复前 Desktop 429 记录归属保留，本轮未重跑 Linux/Windows Web 全量套件。
- 本地定向 52 通过；完整离线回归 269 通过、0 失败、1 跳过；干净临时环境无凭据 CI 等价检查同样 269 通过、0 失败、1 跳过，日志在 `delivery/0.3.1/ci-local-offline.log`。GitHub Actions 远端未运行。隔离计划任务 `agy2dsh-desktop-032` 与目录已清理，正式 Desktop 五个进程 `80496, 89608, 92624, 92980, 94804` 及正式 AGY PID `93312` 未改。未推送、发布或部署。

#### Standard 提示词受控 A/B 补充

- 为核对“Standard 是否为项目已知设计、是否只有提示词头触发 429”，用与最终包相同的运行代码重建全新隔离 Desktop profile，仅切换候选 `cordis.patch.yml` 中 `harness-dev-context` 的禁用行；两次都是新建 Standard 会话、`antigravity-acp / gemini-4-hydrogen / low`、同一短提示。
- A 组启用开发上下文：DSH system message 含 `DeepSeek Harness implementation` / `DeepSeek Harness Web GUI` 两段，AGY 日志有 `session/prompt` 和 `streamGenerateContent` 但超过 100 秒无助手输出，界面停止，无助手消息（更早修复前同条件 Desktop 收到 HTTP 429）。B 组恢复组合包禁用：同一请求 6 秒完成，返回 `DESKTOP-AGY-OK`，扁平 usage `inputTokens=8824/outputTokens=39/totalTokens=8863`。证据在 `delivery/0.3.1/controlled/`。
- 历史失败与成功样本的 provider 提示词头均为 `<identity>Antigravity…</identity>`；`withAgyIdentity` 不是失败变量。项目文档本就记录 `harness-dev-context` 应在该 AGY 路由保持禁用，产品 bundle 之前漏了该禁用行，现已补上；未改包、未重打包，最终交付 SHA 仍为 `66a14741…`。隔离任务和目录再次清理，正式进程未改，未推送、发布或部署。

## 2026-12-16~17 · 0.3.2 审计加固、并发工具批处理与低风险原版优先方案

- **`eed89cb`（用量统计、上下文压缩循环、边界隔离与资源治理）**：修复 `AgyBridgeHost` 多步工具轮次误报累计 `response.usage` 的问题，改为按 SQLite 单步 `generation` 精确回读用量（不可读时回退 `usage_update.used`）；接入动态 SQLite `maxContextTokens` 检查并在主请求将 `AGY_PREFIX_TRIM` 映射为 `CONTEXT_WINDOW_EXCEEDED` 驱动 DSH 压缩恢复；在 AGY 边界无条件剥离 Web 专属 `harness-dev-context`；引入 `enhancements.useStockDshMode`（默认 `true`，仅自定义模式对 AGY 会话叠加 Pi 批量编辑与 Standard 渐进披露，严禁污染非 AGY 提供商）及 `compactor.summarizationScope`（`agy-native` / `all`）；新增自有孤儿会话定向回收（`sweepOwnedOrphanConversations`）、`acp.idleStopMs` 空闲进程回收与 `acp.maxConcurrentAuxiliary` 辅助进程并发上限。
- **`a33a923`（并发 MCP 工具批处理）**：重构 `AgyBridgeHost` 与 `reconcile.mjs`，将 AGY 单步发出的多条并发 MCP `tools/call` 聚合为单批次交付给 DSH `ReactLoopAgent` 真并行执行；支持乱序工具结果热复用、`<= 10 KiB` 内联与多模态结果单次统一 SQLite 重建（保持 `mcp_dsh-tools_` 前缀与单 `step_type=15` 配对）。
- **`5516c69`（`>10 KiB` 落盘热复用、并发稳健性与真实 DSH scope 修复）**：经 AGY `1.5.28` 实测与二进制反汇编确认 `McpToolConfig.MaxOutputBytes = 0x2800`（10240 纯文本 UTF-8 字节，按 `\n` 拼接后计数，不含 JSON-RPC 包装），将内联上限对齐至 `10 KiB`，对 `>10 KiB` 纯文本工具输出落盘至会话私有临时目录并返回 `<= 10 KiB` 头部预览与 `read`/`grep` 定位路径以保持热 ACP 会话 0 重建；新增 `#lateBatch` 延迟重建保护避免丢失并发兄弟调用；修复 `pi-edit-tool.mjs` 在真实 DSH `0.3.0-rc.2` scope 下的覆盖注册与失败告警；改进 165 秒 `holdLimitMs` 到期策略为已完成快工具先行交付（含落盘）并仅对慢工具独立 detach；补充 SQLite 重建后首轮估算用量防 0 闪烁保护。
- **`7580245`（按模型隔离上限与纯 AGY 仿 Codex 单次工具输出收缩）**：纯 AGY 压缩（无外部回退或 `fallbackEnabled: false`）移除旧 `108 KiB` 文本预拆分与 `K+1` 分片；在当前模型 `localMaxContextTokens` 内直接单次调用，真正超窗时采用仿 Codex 策略仅由大到小收缩纯文本工具输出并在单次调用内完成（严格保持工具调用/结果合法配对，仍超限时显式报错），同步加固 `createModelCatalog.localMaxFor` 逐模型隔离。
- **`10b65fc`（低风险原版优先默认化、三项防漏补齐与原生检查点审批策略）**：
  - `compactor.interceptNativeAutoCheckpoint` 默认改为 `false`（`prepareRuntime` 同步默认 `original`），默认运行未修改原版 AGY 1.5.28 保留原始哈希与 Windows 数字签名，保留 `dsh-guarded` 为可选硬阻断高级开关。
  - 补齐 `original` 模式三项防漏：新增按模型 ID 隔离的静态先验表（Gemini 4 系列 `512_000`、Claude 系列 `200_000`、其余如 `gemini-3.1-pro` `256_000`）与 `AgyStateStore` v3 `model_limits` 表持久化 SQLite 实测 `localMaxContextTokens`（启动预热、观测即覆盖并触发 `llm/models-updated`），彻底移除 `llm-provider.mjs` 跨模型回退读取 `sessionHosts`；`original` 模式下对 `resolveModel()` / `windowFor()`、`AgyBridgeHost` 发前 `localBudget` 与 `retentionPlan` 统一施加 `90%` 安全余量（`dsh-guarded` 维持 `100%`）；分离 `_hardBlocked()` 与 `_guarded()` 使 `AGY Native` 在 `original` 模式下继续走合法官方 `PreInvocation` / `PostToolUse` 钩子并传 `guardPrefix: false`。
  - 新增 `compactor.nativeCheckpointPolicy`（默认 `'ask'`，可选 `'dsh-recompact'` / `'keep-agy'`）及共享决策模块 `src/dsh-plugin/native-checkpoint-policy.mjs`：漏网触发 AGY 原生自动检查点时调用 DSH 原生 `ctx.userQuestions.ask()`（`intent: { kind: 'approval', ... }`）展示固定文案二选一（「使用 DSH 重新压缩」作废本次 AGY 会话、保留 DSH 完整历史压缩重建 SQLite；「沿用本次 AGY 检查点」继续热会话并在 DSH 侧登记 `bridgeAcceptedCheckpoint` / `acceptedNativeCheckpoint` 对齐边界，避免下一轮误判分叉），并在 headless / 定时任务 / RCM / `approval.policy === 'never'` / `subagent` 等无交互前端场景自动回退 `'dsh-recompact'`。完整接入 `src/webui/schema.mjs` 与 `src/webui/client.js`，并将包版本升至 `0.3.2` 以备 PR 与云端 CI 验收。
