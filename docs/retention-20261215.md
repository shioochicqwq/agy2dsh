# 第 4 项 · AGY 前缀裁剪防护和 DSH 压缩验收

2026-12-15，基线 `5020c97e32ca70b7f805b431d54664ba5a375d76`，实现与测试 `2d5262ab703ab50e093a17206b1c491458b6b86f`。Linux x64、Node 24.22.3、DSH 0.3.0-rc.2、AGY 1.5.28。仅在隔离环境运行，未部署。下文的原生序列化判断限于表中固定构建。

默认接管时，AGY 在发出模型请求前检查序列化结果。原生起点无授权地前移时拒绝请求。主机优先依据 DSH 有效历史选择完整重建或压缩，无法验证时明确失败。**该检查保证的范围是这条序列化路径上的前缀选择。** 工具本身只给预览、模型遗漏摘要事实、提供商接收后的处理均有各自的边界。

## 更正原 A/B 的结论

旧 `delivery/0.3.0/evidence/offline/ab.mjs` 和五对结果直接运行原版与旧禁自动检查点版。脚本未加载插件、DSH 会话和压缩引擎。每轮只有 18 字节 `FIXTURE_TURN_n_END`，压力来自模拟响应中的 usage，连摘要也固定回答 `PONG`。原版样本可见 1 到 n，旧副本从第 4 轮起只见 2 到 n。旧产物保存了计数和标记，缺少可复查的完整正文和当时的数据库。该观察不能给出完整 DSH 的长期保留率或性能排名。

独立研究 `research/agy-context-retention-mechanism-20261215/reports/AGY-context-retention-report-20261215.md` 的 §1、§1A 区分了物理步骤、已完成检查点和实际聊天起点。本轮先在原版与旧副本拦截本机回环时间戳，再选择守卫位置。观测到以下顺序。

1. 标题等辅助请求可能先发。主推理按 `PreInvocation 0 → DefaultSerializer.Serialize → 主 HTTP` 排列。
2. 工具后依次为 `PostToolUse → PreInvocation 1 → Serialize → 主 HTTP → Stop`。`PreInvocation` 有 `initialNumSteps`、`invocationNum`、`lastUserInput`、会话标识和路径，没有本次生成的最终起点。当时 `gen_metadata` 分别只有 0、1 条，到 Stop 才有 2 条。
3. 旧副本第 4 次生成，解析出的起点为 0，内层返回 `(start=1, checkpointOrdinal=-1, advanced=1)`。第 5、6 次已从 1 开始，返回 `(1,-1,0)`。第 7 次为 `(2,-1,1)`。只检查本次是否推进会漏掉继承的错误起点。手动检查点对照为 `(3,0,0)`，完整首轮为 `(0,-1,0)`。

这解释了为何单独关闭自动检查点或仅看钩子仍会静默少发历史。上面的次序和寄存器观测来自本轮诊断，旧五对 JSON 没有记录这些字段。

## 最终守卫和退出路径

[运行副本](../src/acp/compatible-runtime.mjs)保留原有两个自动检查点判断的拦截。在外层 `DefaultSerializer.Serialize` 内、内层 `serialize` 返回后检查 `ChatStartMetadata`。Linux 文件偏移 `0xaa4571b`，Windows 文件偏移 `0x1cf9f7b`。校验原字节，在同一栈帧内收紧 9 组参数复制，用 CALL 后 5 字节对齐区转到检查代码，保持原调用位置、栈槽和函数范围。已有错误走原路径。缺少元数据、本次推进，或非零起点且检查点序号为负，均返回原生预算错误。合法检查点继续走原校验。没有重置起点、伪造 usage 或给生产请求加 HTTP 代理。

| x64 构建 | 原版 SHA-256 | 接管副本 SHA-256 | 验证 |
|---|---|---|---|
| Linux | `ac7c7ffdd49aad6a38cf7c71177782c29d2e8d6d7c7508951ba8674cca3dfb16` | `692c05f6c6affff185b5f786b64a9d22111f67786a6f24523f35cd30f298c3d9` | 真实进程、回环和有界联网 |
| Windows | `6d37dca0411c925695687eadc38aa414693fa4ac6f8d91db82b768c2dd600b02` | `3117a5cd3db97815b37bdb0f3dbc011bb974a0260937385c019421955e0c208d` | 固定下载、SHA-512、原版及产物 SHA-256 和指令静态核对，未执行 |

完整下载固定值见 `BUILDS`。新目录为 `$DSH_HOME/agy2dsh/runtime/1.5.28/<平台>/dsh-guarded`。旧 `dsh` 的 Linux 哈希 `d738e6b807fc2cf7b7bfce45088b85610855dd2bc7e772f9760b3333523d1553` 和本机原版在收尾时未变。自定义路径必须指向与平台目标哈希相符的独立文件。旧路径和 pin 可一并清除，交由插件准备。构建、哈希、字节或版本不符时拒绝执行。Windows 修改副本的原始数字签名失效。

**回滚**　关闭「由 DSH 接管压缩」后新建会话，使用未修改的 `original`。该模式恢复原版的自动检查点和原生裁剪行为，不能依赖本守卫。DSH 压缩和 `/compact` 仍可用。部署前撤销本地实现可回到上述基线。不要清理仍由历史、分支、进程或在途任务引用的会话库。

## 历史、预算与提交顺序

- **有效历史**　以当前分支 `surface.nodes` 和派生消息为准。已提交摘要按 `shadowedSeqs` 覆盖原节点，保留尾部和当前未完成请求。原始事件用于追溯，编辑前、撤回、选区外和已被摘要覆盖的原文不会因原生库尚有记录而回填。重建保持工具 ID、先后、错误状态和图片归属。私有推理、签名及 `replayState` 不转成跨模型正文。
- **预算**　[轮首和工具后规划](../src/dsh-plugin/retention.mjs)读取最近一条已完成原生生成的起点、实际 usage、`estimatedTokensUsed`、`maxContextTokens`、系统及工具开销和生成上限。用当前路由的目录窗口、请求输出余量、DSH token meter 和所选引擎策略，分别核对旧会话加新增输入或结果、重新导入当前有效历史这两种成本。缺精确计量时用字节数除以 4 向上取整，未知项保持未知，不发布为 usage。首轮或模型切换可能没有完整原生数据，预测误差由最终守卫兜底。一个直接回环样本中原生开销 13,203、聊天 259、估计合计 13,462，而模拟 usage 为 300,002。二者不能互换。
- **窗口**　实测 `gemini-3.1-pro` 的提供商窗口为 1,048,576，输出上限 65,535，本地 `maxContextTokens` 为 256,000。切换到 `gemini-4-neon` 后该样本输出上限为 65,536。样本值没有变成目录策略。没有固定 150k 触发线，也不把本地 100k、256k、512k 当成模型目录上限。正文 190,000、结果 48,000 均为单步 UTF-8 字节预算，含标记。原生分步只解决单步容量。
- **范围**　先保留配置的尾部、未完成用户原文和最新整批工具。可压上轮或本轮早先完整结算的调用与结果。仅在硬上限已触及且首选尾部使选区为空时，额外计算一次保留末节点及完整工具批次的范围。仍无安全选区则失败。`auto=false` 不自动摘要。第三方引擎缺少区域 API 时，工具后不能用整段摘要吞掉当轮用户，只能完整重建或停止。
- **交接**　[Native 主机](../src/dsh-plugin/acp-agent.mjs)在官方钩子路径逐批核对调用及终态。危险请求不能 `resumeOriginal`。先落盘结果，再终止旧请求，核对 `Stop`、`fullyIdle`、`end_turn` 和所有权。未结算命令、审批、问题、后台任务或身份冲突阻止切换。必要时修复材料并重新估价，交给当前预设的引擎。摘要已提交后先 flush，使用当前有效历史建立独立 SQLite 候选，核验导入回执、模型、消息摘要、表面修订和状态库 revision 后切换。已结算调用作为历史，续接通知由宿主产生。失败时保留已提交摘要，下一次绑定优先复用。SQLite 和宿主事件日志分开持久化，靠回执和条件更新恢复，没有跨库原子提交。
- **复用**　逻辑 `digest` 与物理 `projectionDigest` 分开。热复用核对会话身份和步骤、生成、执行的边界。冷恢复还核对已落盘前缀指纹。原生会重写旧生成 blob，指纹对该表仅计索引。候选导入需要未生成、未执行的独立会话。模型或分支变化、导入和表面不符、旧起点不可信时从当前 DSH 历史重建。

## 失败、选区和回退

[ACP 接收端](../src/acp/agy-acp.mjs)同时检查精确的序列化预算警告、`step-N`、SQLite type 17 和原生错误正文。原生仍可返回 `end_turn`。确认后映射为 `AGY_PREFIX_TRIM`，证据不足为 `AGY_UNVERIFIED_SERIALIZATION`。type 15 模型引述原文仍显示。该处理仅对接管副本启用。

| 情况 | 处理 |
|---|---|
| 轮首已知会裁剪 | 拒绝旧请求。可容纳完整有效历史时重建，需要压缩时先执行允许的 DSH 压缩。缺材料、关自动且不安全或仍放不下时保留请求并明确报错 |
| 预测漏判 | 仅在明确拒绝、旧请求已结束、允许自动恢复、无输出或工具执行、无并发变更且未尝试过候选等条件下，重建一次。当前用户从导入历史中排除，仅由待发 prompt 发送。再次失败停止 |
| 工具后失败或取消 | 已知危险时禁止释放旧生成。保留已结算事件和恢复状态，无法确认停稳或候选不匹配时不绑定。取消、CAS 冲突和已开始输出的请求不自动重放 |
| 普通 Bridge 被拒绝 | 标记当前绑定需重建并作废未确认导入。下次从有效历史重建，不向摘要回退模型发送普通请求 |
| AGY 摘要输入无法完整容纳 | 仅明确的前缀拒绝或既有整段重放上限，且尚未输出、允许回退、有非 AGY 目标时委托一次。无目标、关闭回退、单步超限、取消、身份不明、额度或认证错误均不触发这条委托 |

[摘要路由](../src/dsh-plugin/compaction-route.mjs)按每次流隔离原选区和模型指令。校验分支修订及所有权，按原位置恢复宿主投影过滤的 developer 更新。AGY 使用独立辅助会话，不借用较长的主会话。孤立工具项仅在当前分支有唯一可核对的配对时，按带角色与 ID 的历史数据导入，不把选区外参数或结果补进来。不可表示的附件、无法核实的配对和缺口直接拒绝。非 AGY 正常摘要保留原路由。回退仅在收到完整成功的流后登记实际模型。Basic 从原始可写选项读取，冻结请求的第三方可用 `getCompactionFallbackRoute(finish)` 读取回执，未采纳回执的第三方无法由插件代写其私有日志。

## 原始材料与一致性

[会话库](../src/acp/conversation-store.mjs)使用只读事务查看所需行。需要文件副本时由 SQLite `VACUUM INTO` 生成一致视图，退路验证 `quick_check`，失败时停止。移除了依次复制活动 DB、WAL、SHM 的退路。并发 WAL 测试覆盖 12 轮写入和 checkpoint，读事务中的行数稳定，损坏的数据库无法以散文件拼接绕过。

[来源核验](../src/acp/native-sources.mjs)按会话、轨迹、步骤、调用及原事件关联验证。仅在有缺口或需要登记来源时扫描相关记录。type 14、15、17、23、101、132 分别按原生字段解析，区分原文、调用、错误、检查点、系统消息和结果。只认该步骤的 `brain/<nativeId>/.system_generated/steps/<step>/output.txt` 与原生 URI 的一致映射。核对真实路径、文件身份、读取前后状态、大小及哈希。临时钩子目录退出后还须有先前核验过的来源。不会打开任意输出路径、跟随链接或把当前工作区文件当成历史输出。

工具结果修复保留原事件并引用原 seq。按原生 ID、消息和调用 ID 保护分支所需的来源，父删除、末引用删除和租约分别验收。子代理只使用可验证的父子关联和公开结果，未把内部日志当作父历史。图片分别记录原生和宿主规范化后的身份。只有上游预览且能确认其来源时保留预览，无法验证必要材料时阻止不完整重建。`historyIncomplete` 只有在发生实际修复且能证明整段对应时才解除。

**已知限制**　rc.2 要求替换事件引用来源，同时禁止 `assistant/message` 携带该引用。因此遇到可验证但必须替换助手原事件的缺口，保存来源并明确失败。没有伪造角色或改写用户。子代理异常、来源失效和并发写入用合成夹具验证，未进行线上子代理调用。

## 验收证据

### 直接二进制

使用最终 Linux 副本直接重放原八轮模拟压力，只有 3 次主推理。第 4 到 8 轮各产生一次 type 17，均未发出该轮模型请求。另一次手动压缩形成 `idx=3, type=23, status=3` 的合法检查点，后续主推理可发。这里没有加载 DSH，作用是单独核验最后的拒绝位置。

### 完整插件回环

[入口](../test/fixtures/real-agy-loopback-smoke.mjs)、[历史核对](../test/fixtures/retention-loopback.mjs)和[工具核对](../test/fixtures/retention-tools.mjs)运行 rc.2、真实插件、真实 ACP 子进程和本机模拟 Gemini。用 `workers.json` 验证运行文件，按流区分主请求、摘要和辅助请求。合成主模型为 `gemini-3.1-pro`，HTTP 名为 `gemini-3.1-pro-preview`。默认压力序列为 100000、200000、300000、100000、200000、300000、100000、200000 个模拟输入 token。摘要替身返回带请求哈希的唯一标记。夹具使用 `retainTokens=1`、`headroomTokens=128`、`maxTokens=2048` 和各场景单独阈值，未更改产品默认配置。

下表统计 **AGY 主请求和 AGY 摘要请求**。总计 40 个主请求、7 个摘要请求和 9 个标题等辅助请求，保存 56 份完整合成 HTTP 正文、50 份原生 SQLite 一致快照。非 AGY 委托单列，未计入这些 HTTP 数量。

| 场景 | 主 | 摘要 | 快照 | 判定 |
|---|---:|---:|---:|---|
| `markers` | 8 | 0 | 8 | 原 18 字节标记样本。第 4、7 轮发送前完整重建，共 3 个原生 ID。每轮 1 到 n 的原文顺序和次数正确 |
| `blocked` | 3 | 0 | 4 | 关闭自动压缩。第 4 轮主机提前拒绝，零该轮 HTTP，无原生 type 17 |
| `guard` | 3 | 0 | 4 | 夹具跳过主机预测并关闭自动压缩。第 4 轮有 type 17，零该轮 HTTP，宿主明确报错 |
| `retry` | 4 | 0 | 5 | 同样跳过预测，允许恢复。一次 type 17 后重建，完整的第 4 个主请求只发一次 |
| `incoming` | 3 | 1 | 4 | 32,018、32,018、120,018 字节，模拟 usage 仅 1000、2000、3000。阈值 3.5%，第 3 轮发送前请求 4 摘要旧选区，请求 5 保留摘要、尾部和完整当前输入 |
| `agy` | 8 | 5 | 13 | 每轮 56,018 字节，阈值 4%。同一 AGY 模型独立辅助会话。逐次核对摘要来源、覆盖 seq、生成模型及摘要再压缩后的递归覆盖 |
| `tools` | 4 | 0 | 3 | 同轮短读取、83,911 字节 MCP 错误结果、再次读取。3 个调用各执行一次，原始用户仍在，长结果分步重组相符 |
| `tool-summary` | 3 | 1 | 3 | 前轮 48,018 字节，本轮工具结果 40,032 字节。估计从 30,817 增至 40,825，跨过 3.2%。旧请求确认停稳后才由同模型独立进程摘要并续接 |
| `branch` | 4 | 0 | 4 | 从父第一轮分支，排除父第二轮，编辑原输入，切换 `gemini-4-neon`，核对各次出站正文 |
| `no-fallback` | 0 | 0 | 1 | Basic 中间选区四条各 300,018 字节。独立 AGY 导入后 type 17，`AGY_PREFIX_TRIM`，零委托，零摘要，选区不变 |
| `fallback` | 0 | 0 | 1 | 同样的原生拒绝，测试适配器 `fixture/verified` 只收一次四条原文及压缩指令。提交一份摘要，provider、model、`shadowedSeqs` 符合实际，选区外两端未发 |

两组回退场景直接调用真实 `compactRegion`。合成外层 turn 用 `completed` 收尾。摘要是否成功按 `finish.json`、拒绝断言、实际委托和 `compaction/summary` 判定。该委托在本机完成，未使用真实第三方账号。第三方自选范围、同 session 同 signal 并发、冻结请求、取消、已输出、候选失败和 revision 冲突另由 [rc.2 路由回归](../test/compaction-route.test.mjs)覆盖。

附加检查包括独立非 AGY 摘要的 `--hook-read`、低压放行的 `--hook-skip`、图片和输出文件。68 字节原生 PNG 的 SHA-256 为 `431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460`，DSH 规范化为 44 字节 WebP，SHA-256 为 `e68bb6828d842a6c845223b2966aef7c28134491c003f940020e17ee8b06391d`，原事件 7，替换事件 10。原版成功预览仅有 10,238 字节。接管版从已核实的步骤输出还原 83,911 字节，首字段 47,986 字节，加续文后 SHA-256 为 `f0d18a9d59e668bb78ec8b80b107386cd1865cd219cf786476a1449bf6a73bef`，一次执行。另测 300,000 字节单输入分为 190,000 和 110,156 字节，去除标记后重组一致，冷启动续接通过。

### 实际 Gemini Hydrogen

只做一次有界在线验收。实际模型 `antigravity-acp/gemini-4-hydrogen`，推理档位 `low`，实时目录返回 8 个模型。独立 HOME、DSH_HOME、临时目录、AGY 配置与工作区，仅链接已有登录。关闭自动压缩、压缩重试与回退。限定两次 `agent.send`、一次 Basic `compactNow`、至多一次摘要适配器流，单轮 150 秒，ACP 与摘要 120 秒。没有截取线上正文或统计底层加密 HTTP 次数。使用上述最终 Linux 运行副本。此次在线运行早于最后几处主机预算、来源引用和修订校验调整，调整后重跑本机验收，未重复消耗在线额度。

- **机械证据**　第一轮发随机订单，唯一一次 `read_file` 读到 6,112 字节合成库存，调用和回执配对。手动压缩一次，覆盖原用户及调用结果共 3 个节点，压缩后 2 个可见节点，导入 2 步。持久化后销毁 Cordis 和 ACP，删除库存文件，重新挂载 JSONL 和 SQLite。摘要身份、有效历史摘要值、绑定与导入回执一致。第二轮复用该导入，工具零次，累计仍为一次调用、一次结果、一次摘要。
- **语义证据**　首轮按要求给出 `READY`。订单和库位均未出现在保留尾部。摘要包含订单、库位、需求量和库存量，冷启动回答逐字符合订单、库位和剩余库存。这个样本验证了一次事实保留与计算，不能推出摘要在任意输入下语义无损。

### 回归、产物与复现

隔离离线回归报告 **261 通过、0 失败、1 跳过**。跳过不同真实发行版下载与修复用例。真实本地探测、安装卸载用例按下列过滤条件排除，未计入这个数字。未做 Windows 执行、生产服务或其他模型矩阵验收。Python 仅供离线测试端点使用。

本地证据在仓库下 `delivery/retention-guard-20261215/`，以 `INDEX.md` 和 `acceptance/sha256.json` 为准。最终 11 组共 209 个文件，不含清单本身。原始 HTTP 仅限合成回环，无真实账户请求正文。产物和二进制均未纳入 Git。可用本地 `check.mjs` 只读复核归档。以下命令从本工作区仓库根目录运行。

```bash
export AGY2DSH_DSH_DIR="${DSH_INSTALL_DIR}/../../.."
"$DSH_NODE_EXECUTABLE" delivery/retention-guard-20261215/check.mjs
(
  set -e
  work=$(mktemp -d /home/dev/.agy2dsh-retention-XXXXXXXX)
  export HOME="$work" DSH_HOME="$work/dsh" TMPDIR="$work"
  export AGY_BIN=/nonexistent AGY2DSH_DISABLE_LIVE_PROBE=1
  "$DSH_NODE_EXECUTABLE" --test --test-concurrency=1 --test-reporter=spec \
    --test-skip-pattern='real local AGY|real DSH 0.3.0-rc.2 install|real local agy ACP protocol probe' test/*.test.mjs
)
```

离线回环需要已核对哈希的原版 Linux AGY 1.5.28。每个保留场景打印独立临时证据目录。串行执行以控制副本占用。

```bash
(
  set -e
  umask 077
  export TMPDIR=/tmp AGY2DSH_DSH_DIR="${DSH_INSTALL_DIR}/../../.."
  smoke() { "$DSH_NODE_EXECUTABLE" test/fixtures/real-agy-loopback-smoke.mjs /home/dev/.local/bin/agy "$@"; }
  for name in markers blocked guard retry agy incoming tools tool-summary branch no-fallback fallback; do
    smoke "--retention=$name"
  done
  smoke --hook-image
  smoke --hook-read
  smoke --hook-skip
  smoke --guarded-sidecar --native-size=mcp --low-pressure
  AGY2DSH_DISABLE_LIVE_PROBE=1 "$DSH_NODE_EXECUTABLE" test/fixtures/hydrogen-projection.mjs --loopback
)
```

以下是[联网夹具](../test/fixtures/hydrogen-projection.mjs)的单独命令，会使用已有登录和在线额度。核验现有结果无需重跑。

```bash
umask 077
AGY2DSH_DSH_DIR="${DSH_INSTALL_DIR}/../../.." "$DSH_NODE_EXECUTABLE" test/fixtures/hydrogen-projection.mjs --live-compaction
```
