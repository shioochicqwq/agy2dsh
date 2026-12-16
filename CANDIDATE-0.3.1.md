# agy2dsh 0.3.1 x64 候选验收单

仅供本地验收，未发布或部署。固定宿主 DSH `0.3.0-rc.2`、原生 AGY `1.5.28`。此单补充[包内发布清单](docs/release-checklist.md)，独立存放以避免把包的散列写回包内。日期按验收机 UTC 记录。

| 项目 | 核验结果 |
|---|---|
| 最终交付 | `de2a7af80e1e3814bdf457c26dc2580e426389e5`，`delivery/0.3.1/agy2dsh.tgz`，279,636 字节，解包 950,546 字节，84 个包文件 |
| 交付 SHA-256 | `307d36733cedf2d6ce0136b4710b8d6ae10c9e9bc2ca3ae540a31e581f6f859c` |
| 完整运行实测构建 | `b74fe55f929a7ff1c873d44e5c02242d366c4506`，`delivery/0.3.1/tested/agy2dsh.tgz`，277,020 字节，解包 942,869 字节，83 个文件 |
| 完整运行实测 SHA-256 | `d07f0044de9d7b7d40e56145c969df230f3ec3a80ef4e01b49d644335c04f947` |
| Desktop 实测构建 | `3b1cc49f70bae0254e1b1f52f589409ca6a9d303`，`delivery/0.3.1/tested-desktop/agy2dsh.tgz`，277,156 字节，解包 943,172 字节，83 个文件 |
| Desktop 实测 SHA-256 | `942926e2c88d5ccf11d3b6690498691fdd9d32a4b4ce2175cf5f4631a2086049` |
| 升级起点 | `delivery/0.3.0/agy2dsh.tgz`，`8e91fe0197db9cd65976f49c4d07c8d7ff159e9e742f0a57d962b09915ba696f` |
| 构建提交 | `d11b6f0` 纳入 Pi 九行来源注释，`c6e716c` 更新版本和包说明，`b74fe55` 修复旧 Native 来源兼容；`3b1cc49` 补 Windows 登录说明，`0083ae8` 澄清 AGY-only 首用并补官方 Desktop 安装说明，`de2a7af` 增加无凭据 CI 和包检查脚本。宿主依赖仍固定 rc.2。 |
| 实包检查 | npm 11.17.0。最终交付包与原完整实测包相比，运行代码、配置、入口、预设和语言资源全部相同；最终包仅新增 `scripts/check-package.mjs` 并更新 README、安装、设置、兼容性及发布清单文档。Desktop 实测包与完整实测包仅 `docs/install.md` 不同。含入口、预设、许可、自动准备、守卫、临时钩子、来源引用和迁移；无测试夹具、Python、AGY 二进制、登录资料、会话或验收数据。 |
| 回归 | 预设生成检查和 `git diff --check` 通过。原隔离离线 265 通过、0 失败、1 跳过；本地无凭据 CI 等价检查再次得到 265 通过、0 失败、1 跳过。实际 Web 安装测试和官方 Desktop 实包首用单列。 |

三个包均为 0.3.1。最终交付包相较 Desktop 实测包，83 个同名文件路径和权限一致，其中 5 个文档文件变化，其余 78 个逐字节一致，另有 1 个 CI 检查脚本新增；相对原完整实测包，还包含 Windows 登录与 AGY-only 文档更新。下述 Linux/Windows Web 完整安装、升级、离线回归和 Hydrogen 记录归属 `tested/` 的 `d07f0044…` 包；官方 Desktop 实机记录归属 `tested-desktop/` 的 `942926e2…` 包。文档和 CI 重打包只做只读包比对，没有把旧运行日志冒称新 SHA 执行过。

## 可复核的执行环境

| 平台 | 原件 SHA-256 | 默认 `dsh-guarded` SHA-256 |
|---|---|---|
| Linux x64，glibc 2.41，Node 24.22.3，pnpm 12.29.0 | `ac7c7ffdd49aad6a38cf7c71177782c29d2e8d6d7c7508951ba8674cca3dfb16` | `692c05f6c6affff185b5f786b64a9d22111f67786a6f24523f35cd30f298c3d9` |
| dj-pc，Windows AMD64 10.0.26100，Node 26.13.1，pnpm 11.28.5 | `6d37dca0411c925695687eadc38aa414693fa4ac6f8d91db82b768c2dd600b02` | `3117a5cd3db97815b37bdb0f3dbc011bb974a0260937385c019421955e0c208d` |

两边使用现有 rc.2 和隔离 Web profile。默认路径相对测试 `DSH_HOME` 为 `agy2dsh/runtime/1.5.28/{linux_amd64,windows_amd64}/dsh-guarded/agy[.exe]`。旧正式 `dsh` 副本仍分别为 `d738e6b807fc2cf7b7bfce45088b85610855dd2bc7e772f9760b3333523d1553` 和 `5229e2ca2b1c33f57d93a329f45c6c473e6ecdb78ce8d6515f5015351f75e1f3`。Windows 原件签名有效，副本 `HashMismatch`，WinVerifyTrust 缓存模式无在线吊销检查。执行通过限这台机器的应用控制策略。

## 安装与恢复

- [x] Linux 空白 profile 和同 profile 先装 0.3.0 再加最终包，两条路径都验证自动准备、冷重启实际文件散列和各 7 个会话的事件、投影及续写。升级路径在重开前移除再装。卸载恢复宿主预设，遗留设置行会报 `entry "agy2dsh" not found`，配置展开不再引用插件。未自动删用户设置。
- [x] 另用两套 `dsh plugin --profile web add` 实装目录，在相同会话状态上切换独立 rc.2 进程。原生 AGY 请求送本机模拟端点。旧包生成摘要、绑定和附件，68 字节 PNG 经 AttachmentStore 变为 44 字节 WebP。新版重开两次，同原生 ID 续写，revision 1→4→7。每次一个主请求，零重复摘要，图片和摘要一致，原文在历史中可查且未重新发出。旧日志前 2,537 字节不变。另复验首次发现缺陷的 2,401 字节样本。
- [x] 真实旧绑定 JSON v1→SQLite v2 保留旧文件、两个历史 ID 和字段，未推定资源所有权。重复导入受阻，旧修订拒写。构造的中间 SQLite v1→v2 保留 revision。另验残缺 JSON、未知 schema、故障注入下只读快照及未提交 WAL 隔离。7 次新版进程视图与套接字随正常退出回收。
- [x] 另构造尚未消费导入的旧会话。首次续接安全重建，代次 2→3，沿用摘要和图片、只发一次主请求。再开复用新 ID。两组停机快照分别 86 和 73 个文件，各 3 库，恢复前后摘要相同。对照组旧版恢复原 ID 后实际续写成功。
- [x] Windows 通过同一桌面用户安装。SSH 未提供 pnpm，隔离目录临时接入 Desktop 自带 pnpm，无全局 PATH 改动。空 PATH 下可从 LocalAppData 发现原版。实包启用后隔离 Web 两次启动验证生成与复用，文件修改时间未变。未操作正式 Desktop 或正式 Web。

### 旧版固有限制与回退

真实 0.3.0 双轮样本的第 6、16 号 `assistant/message` 缺少 `source.kind`。在原版重开和初始候选中，rc.2 在启动 ACP 前就拒读。最终包的[兼容层](src/dsh-plugin/legacy-native-source.mjs)仅在命中该错误、有 Native 绑定、v4 AGY Native 日志及请求头与消息路由一致时，给已识别的旧助手消息补内存 `kind=model`，保留原修订并由宿主完整复验。原磁盘事件保持原样。此实现依赖固定 rc.2 的 JSONL 解码接口，换宿主须重新验证。不覆盖无绑定、归属未知、损毁或其他格式错误。

回退前先停写，单独保存新版状态，恢复旧包和升级前同一时点的会话日志、绑定、附件及依赖的原生库。仅把插件降级或拿旧 JSON 覆盖 SQLite 都无法保留新写入。**旧版对缺字段的普通样本依旧报错**，零 ACP、零出站。恢复旧快照只能恢复到升级前能力。需要继续该类会话时保留对应状态并使用修复版。未对任一正式库执行回退。

## Windows 最终守卫和真实 Hydrogen

| 隔离实包场景 | 结果 |
|---|---|
| 正常标记 | 8 轮均覆盖从首轮到当前轮的完整标记。压力由回环用量模拟。 |
| 跳过主机预测、禁用自动恢复 | 第 4 轮原生 type 17，`AGY_PREFIX_TRIM`，该轮零出站。 |
| 跳过预测、允许重建 | 同样捕获 type 17，改用新原生 ID，恢复后第 4 轮唯一主请求含全部四轮。 |
| 工具中途压缩 | 3 主、1 独立摘要，工具及对应 MCP 各执行一次。停止且 fullyIdle 后摘要，保留本轮完整用户输入，未将本轮工具塞进旧摘要。 |
| 执行证据 | 5 个实际 ACP 子进程均核对守卫路径和散列，4 组私有视图及命名管道退出后回收，基础钩子文件前后均不存在。核验 23 份合成 HTTP 正文、25 份 SQLite 快照，含 5 份空种子库。 |

真实登录验证只使用 dj-pc 当前账号，由 AGY 自己访问本机授权。独立临时目录、会话和库存，未归档登录内容、请求正文或模型原文。实时目录 8 个模型，命中 `gemini-4-hydrogen`，low。共 2 次逻辑发送、1 次手动 Basic 压缩，禁用自动压缩和摘要回退。未测量提供商内部重试。

- **机械验证通过。** 第一轮读取 6,112 字节合成库存一次，调用与结果配对。压缩覆盖 3 节点、保留 2 个可见节点，导入 2 步。销毁 Cordis 和 ACP，删除库存文件后，在同一 Node 进程重挂全新服务图。摘要哈希、有效历史、原生绑定和导入均通过校验。复用同一导入，第二轮零工具。临时目录回收。
- **该样本语义命中。** 首轮判定正确，摘要含订单、库位、需求与库存，尾部不含订单和库位。无答案提示的后续提问精确命中订单号、库位和扣减余量。单次样本不能外推长期表现。

## 官方 Desktop 0.3.0-rc.2 隔离安装首用

| 项目 | 实际结果 |
|---|---|
| 应用与内置宿主 | `D:\dsh\DSH\DeepSeek Harness.exe`，文件版本 `0.3.0-rc.2`，产品版本 `0.3.0.0`，内置 Node `24.22.3`，Chrome/Electron 调试版本 `Chrome/152.0.7977.169` |
| 隔离方式 | 同一登录用户 `LENOVO`、交互会话 1，独立 `--user-data-dir`、`DSH_HOME` 和隔离用户目录；未配置非 AGY 提供商或 API Key，仅以文件符号链接复用本机 AGY 登录缓存 |
| 安装与启用 | 通过官方 Desktop 插件页「添加插件 → 安装第三方插件」安装解压目录，再点击「立即启用」；83 个候选文件逐一哈希匹配，profile 以 `link:` 引用该目录。官方欢迎页选择「稍后配置」跳过登录/API Key 设置 |
| 自动准备与设置 | 自动准备的 `dsh-guarded/agy.exe` 哈希为 `3117a5cd3db97815b37bdb0f3dbc011bb974a0260937385c019421955e0c208d`；设置页显示 AGY 登录「已登录（本机缓存）」、ACP 已列出 8 个模型、「由 DSH 接管压缩」默认开启、「启用压缩回退」默认开启、压缩模型「继承」、回退模型「宿主默认模型」，未配置非 AGY 模型 |
| 正常选择器 | 选择 **AGY Native**，在正常模型选择器选择 **Gemini 4 Hydrogen**；会话请求头记录 `antigravity-acp / gemini-4-hydrogen` |
| 真实请求结果 | **未取得首次成功回复**：High 与 Low 两次有界请求均收到 AGY 上游 `429 RESOURCE_EXHAUSTED`（HTTP 429，配额耗尽）；无助手消息、无工具调用，已在有限尝试后停止，未更换模型、账号或放宽限制 |
| 正常退出与恢复 | 正常关闭隔离 Desktop 后重新启动，同一会话标题、两轮历史、两步状态及 `Gemini 4 Hydrogen / Low` 选择均恢复；重开后未再次发送请求 |
| 正式环境影响 | 正式 Desktop 的五个原进程和正式 profile 未改变；隔离任务、目录与调试端口已清理 |

这组使用[官方 Desktop 证据索引](delivery/0.3.1/desktop-run/INDEX.md)中的机器记录、设置面板、会话摘要和 429 证据。**剩余项**：账号配额恢复后，在官方 Desktop 的恢复会话或新会话再发一条简短 Hydrogen 消息，取得一次成功回复并确认正常退出重开即可；本轮没有发现需要修改插件代码或宿主兼容性的 Desktop 缺陷。

## 最小无凭据 CI

- 新增 [.github/workflows/ci.yml](.github/workflows/ci.yml)：`ubuntu-latest`、Node `24.22.3`，在干净临时目录用 npm 安装固定 `@deepseek-ai/dsh@0.3.0-rc.2`（`--ignore-scripts`，独立 npm cache/config），运行 [scripts/check-package.mjs](scripts/check-package.mjs)、[预设生成检查](scripts/generate-presets.mjs)和离线测试。测试显式跳过真实 AGY、真实 DSH 安装和 ACP 探测，不读取账号、API Key、真实模型或开发机绝对路径。
- 本地在干净临时目录按同一命令执行：包结构与导出入口检查通过（84 个包文件），预设检查通过，离线测试 **265 通过、0 失败、1 跳过**；结果保存在[本地等价日志](delivery/0.3.1/ci-local-offline.log)。工作流 YAML 语法也已解析检查。
- **尚未推送，GitHub Actions 远端没有运行记录**；本轮不能称为 GitHub CI 已绿，远端首次运行等待后续明确推送授权。

## 证据和剩余范围

从仓库根执行 `"$DSH_NODE_EXECUTABLE" delivery/0.3.1/verify.mjs`，离线逐文件比对最终交付包、原完整实测包、Desktop 实测包、对应源码提交和本地证据；再核对无凭据 CI 本地等价日志、Desktop 设置/会话/429 记录。复核入口 `delivery/0.3.1/INDEX.md`。首包、预检记录不计入最终实包结论。生成物不入 Git。

未执行正式部署、推送、GitHub Actions 远端运行、在线升级、Windows 全量旧库迁移、强杀恢复、其他架构和全客户端界面矩阵。未新增人工 AGY 副本、常驻网关、生产 Python、全局钩子或用户 MCP 配置。第 8、10 项继续暂缓，Experimental 未启用。Pi 仅保留上游问题注释。
