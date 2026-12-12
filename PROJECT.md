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
