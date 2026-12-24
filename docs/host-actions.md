# 插件设置与宿主操作

在 DSH `0.3.0-rc.2`/`0.3.0-rc.3`/`0.3.0-rc.4`/`0.3.0-rc.5`/`0.4.0-alpha.1`（预览）的 **插件 → 已安装 → AGY2DSH** 打开设置。完成 AGY 登录并[安装插件](install.md)后即可使用。只使用 AGY 时，在模型选择器选择 **Antigravity (ACP)** 下的模型即可，不需要额外配置非 AGY 模型或 API Key；插件会自行注册提供商、发现模型并按官方路径解析 `agy`。以下设置均为可选项，修改后点击「保存」。只读部署无法在此修改。

`agy2dsh` 是纯 Provider 插件，不内置预设，也不替换 DSH 内置或第三方 Agent Loop、编辑工具与压缩器。历史配置中遗留的预设/编辑后端/压缩作用域键会被安全忽略。详见[架构定位与职责边界](architecture-scope.md)。

## 模型提供商

| 设置 | 默认行为 | 何时调整 |
|---|---|---|
| MCP 通道（`acp.mcpChannelMode`） | `auto`。支持原生工具懒加载的 AGY（`>= 1.5.26`）自动使用统一单通道 `dsh-tools`（支持 `_meta["antigravity/alwaysLoad"]` 与热更新），更旧版本回退双通道。改动在新的 ACP 进程生效 | 仅排障或兼容旧版 AGY 时强制指定 `unified` 或 `dual` |
| Antigravity 默认身份（`prompt.identity.enabled`） | 开启。出站经 `antigravity-acp` 推理时，将精确匹配的 DSH 默认身份替换为 Antigravity 身份，并自动过滤不兼容的 Web 开发上下文（`harness-dev-context`）；保留 Creator 附加说明、自定义身份及其他提供商的提示词 | 希望保留原始 DSH 默认身份文本时关闭 |

## 压缩器协同

`agy2dsh` 默认**绝不抢占**内置压缩器或第三方压缩器的模型选择。当压缩器产出任意新的 `messages` 历史后，`AgyBridgeHost` 会自动通过 SQLite `VACUUM INTO` 独立快照副本重建并无缝续跑。以下选项仅用于当压缩请求经由 `antigravity-acp` 发出或原版 AGY 触发自动检查点时的保护行为：

| 设置 | 默认行为 | 何时调整 |
|---|---|---|
| 启用压缩回退（`compactor.fallbackEnabled`） | 开启。当压缩器使用 `antigravity-acp` 模型且整段待摘要历史超出 AGY 重放上限、尚未产出内容时，允许尝试一次非 AGY 摘要回退 | 关闭后绝不发送回退请求，保留此前选择的回退模型；纯 AGY 压缩在超出当前模型本地窗口时会先按由大到小策略收缩超长纯文本工具输出并重试一次 |
| 压缩回退模型（`compactor.fallbackProvider` / `fallbackModel`） | 「宿主默认模型」。仅在宿主默认模型为非 AGY 模型时生效；宿主默认模型为空或仍为 AGY 时不发生跨提供商回退 | 需要指定特定非 AGY 模型承接超窗摘要回退时显式选择 |
| AGY 原生检查点触发策略（`compactor.nativeCheckpointPolicy`） | **「弹窗询问（`ask`）」**。若 AGY 原生自动检查点意外漏网触发，调用 DSH 原生 `ctx.userQuestions.ask` 审批弹窗提供固定二选一：「使用 DSH 重新压缩」（作废 AGY 会话、保留 DSH 完整原始历史并由 DSH 压缩后重建 SQLite）或「沿用本次 AGY 检查点」（继续热会话并在 DSH 侧登记已确认边界） | 无人值守或希望固定策略时，改为「使用 DSH 重新压缩（`dsh-recompact`）」或「沿用本次 AGY 检查点（`keep-agy`）」。在 `ask` 下遇到 headless、定时任务、Remote Coding MCP、`approval.policy === 'never'` 或子代理等无交互场景时，自动回退 `dsh-recompact` |

回退只影响本次超窗摘要，不改变会话主模型；普通推理、登录失败或配额错误不会触发回退。

## 失败后继续

- **单步过长**：兼容的 SQLite 导入会自动拆分正文，合并校验后只发起一次生成。遇到 `AGY_STEP_TOO_LARGE` 时，可查看出错角色、字节数、上限和原因，检查当前官方 `agy` 是否支持 SQLite 导入，或缩小不可拆的工具参数和并行调用批次。该错误不会触发摘要回退。
- **前文无法完整发送**：`AGY_PREFIX_TRIM` 表示预算检查或原生回执确认了危险，`AGY_UNVERIFIED_SERIALIZATION` 表示无法核实原生失败。保留请求，压缩旧历史或缩小输入后再试。
- **摘要失败**：查看错误中的模型、状态和原因。宿主默认模型为空或仍为 AGY 时没有可用的默认回退。修复模型可用性或选用可处理该历史的模型后再试。

## 导入原生 AGY 会话

插件设置页提供「导入原生 AGY 会话」区块，用于将本机原版 Antigravity CLI 产生的历史会话安全导入到 DSH：

- **只读扫描**：点击「扫描会话」仅以只读模式（含 WAL 快照回退）枚举 `~/.gemini/<appDataDir>/conversations/*.db` 中合法 UUID 命名的普通文件，提取标题/首句预览、脱敏工作目录标签、步数、最近活跃时间及最近一次生成的 Token 用量与上下文上限，按最近活跃时间倒序展示。损坏库、0 步空会话、schema 不兼容库、符号链接、插件内部代理会话（如 `agy2dsh-bridge`）及已由 `AgyStateStore` 追踪的副本会自动跳过。
- **纯只读与纯 Provider 投影**：点击「导入」严格只读打开原 AGY `.db`（极端 WAL 锁冲突时仅通过临时只读快照并在 `finally` 立即删除），**绝不修改原库，也不创建或保留 `VACUUM INTO` 持久副本**；直接将前端可见对话、检查点摘要与原生工具调用/结果摘要投影为 DSH format v4 事件流写入新建的 DSH 会话数据库，并自动匹配原工作区路径（模型设为 `antigravity-acp`，运行在用户当前默认 DSH 预设与 Agent Loop 上）。
- **去重与生命周期**：源 UUID 登记在 `AgyStateStore` 的 `imported_sources` 表中并标记为「已导入」，防止重复导入。删除导入出的 DSH 会话后释放源 UUID 标记，原 AGY 库保持完整。

## 宿主 CLI 与管理权限

「宿主 CLI」区域显示只读诊断：当前官方 `agy` 版本与来源、SQLite 兼容自检状态、Google 登录缓存状态、ACP 模型探测来源、上下文窗口实测/估计统计、上次 AGY 模型调用结果与预计 MCP 通道。本机 `agy` 升级到新版本时，首次启动会自动以空 seed 会话执行 SQLite 契约自检并立即清理，通过后记录已验证版本，不匹配则明确报错并提示同步插件。

插件在 DSH 已认证浏览器连接上挂载 `POST /api/agy2dsh.host-actions`，强制校验 `X-Agy2dsh-Action: 1`、`Content-Type: application/json`、`Sec-Fetch-Site !== 'cross-site'`、512 字节请求体上限与严格字段白名单，不暴露凭据或宿主机绝对路径：

- 常规动作：`status`、`list-native-sessions`、`import-native-session`（只读部署拒绝导入并返回 `403 read-only-deployment`）。
- 显式授权的本机 CLI 动作（`version`、`install`、`update`、`login`、`quota`）默认全部关闭，仅当宿主管理员显式配置 `AGY2DSH_WEB_ACTION_ORIGIN`（精确浏览器 Origin，仅限 HTTPS 或回环 HTTP）与 `AGY2DSH_WEB_ACTIONS` 白名单时才会开放。

在现有 `AGY2DSH_WEB_ACTIONS` 中加入 `quota`（保留原有白名单值；如果只启用查询则设为 `AGY2DSH_WEB_ACTIONS=quota`），将 `AGY2DSH_WEB_ACTION_ORIGIN` 设为 DSH Web 的准确 Origin，再打开「宿主 CLI → 查询额度」。启用后，已认证的 Web 用户可看到宿主 AGY 登录账号的聚合额度；无需配置 API Key，也不绕过 DSH 权限。

查询使用 AGY 1.5.22+ 的[官方 `agy usage --json`](https://antigravity.google/docs/cli/commands/usage/)，按需刷新，不运行模型、不创建对话或轮询。页面只展示 AGY 返回的额度组、剩余比例/数量和重置时间；未返回数值时显示未知，不从请求失败推测额度。直接使用 Gemini API Key 的账号不适用官方订阅额度查询。

## 进程权限与沙箱（宿主配置）

`permission` 属于宿主级引导配置（通过 `cordis.patch.yml` 配置，不开放浏览器表单修改）：

- `permission.defaultPreset`：`workspace-write`（默认）/`read-only` / `danger-full-access`，映射至官方 `--sandbox` 或 `--dangerously-skip-permissions`。
- `permission.sandbox.enabled`（Linux）：开启后对非 `danger-full-access` 模式启用 `bubblewrap`（`bwrap`）进程级文件系统隔离；`read-only` 缺少可用 `bwrap` 时拒绝启动。Android/Termux 默认没有 `bwrap`，`read-only` 预设不可用。
- `acp.nativeInvocationHooks`：可选开启基于隔离 `--gemini-dir` 临时视图的 `PreInvocation` / `PostToolUse` / `Stop` 步级钩子，不改写宿主 `~/.gemini/config/hooks.json`。
