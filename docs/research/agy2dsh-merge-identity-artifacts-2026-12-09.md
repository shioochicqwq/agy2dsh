# agy2dsh × DSH 0.2.3-alpha.3 × AGY 1.5.26 — 只读研究报告

> 目的：为"四模式合并回原生 id / AGY identity 统一 / artifacts 保真桥接 / 提示词过短修正"提供可决策的事实与设计。
> 状态：**未改任何代码、配置、profile；未重启服务；未发起任何 AGY 模型调用；未跑 benchmark。**
> 本文件是供私有产品仓库使用的**脱敏研究交接副本**；原始报告保留在私有运维位置。
> 已移除主机路径、workspace/会话 ID、私有 repo 标识与账号名；源码引用/行号、技术证据与未验证点保留。
> 本研究未改动产品代码。
> 采集时间 2026-12-09 05:2x–06:0x UTC。

---

## 0. 结论摘要（先看这里）

1. **"四模式最薄补丁"在 loader 语义下不存在"只追加一行"的写法。** patch 的 `insert` 只能插入 `group: true` 行；preset 行的 `config` 是**整表替换**（无深合并）；内层 `config.plugins` 的 row id 不进索引，无法按内层 id 定位。因此要合并回 `standard/ptc/minimal/cordis`，**必须整表重述**，但可以重述在**上游行 id 上**（`preset-standard` 等），从而拿回内置模式本地化、保留 canonical session preset id、并让用户层 patch 天然胜出。
2. **同 `config.id` 重复声明不是 last-wins，而是 `Duplicate agent preset` 抛错**；所以"再声明一次 `standard`"不能覆盖上游，只能**覆盖同一行 id `preset-standard`**。
3. **agy2dsh 现有四份列表不是"上游 + 新增"，而是真子集 + 新增**：`standard` 缺 `planning`(plan-mode)/`delegation`(subagent,workflow)/`skill-filesystem`/`tool-plugin-manager`/`tool-plugin-market`；`ptc` 还缺 `tool-schedule`/`command-goal`/`tool-goal`/`tool-skill`；`cordis` 缺 `planning`/`delegation`/`skill-filesystem`/`tool-skill`/`tool-schedule`/`command-goal`/`tool-goal`；**只有 `minimal` 是纯超集**（但它把上游 595 字符的 persistent-shell 描述删成了默认 67 字符）。`tool-skill` 在三个模式里存在却没有 `skill-filesystem` provider → **skill 目录是空的**（真实缺陷）。
4. **`- id: fs-observation-policy / disabled: true` 是冗余行**：`dsh-base/cordis.patch.yml:302-304` 上游默认就是 `disabled: true`。"去观察税"不需要任何 preset 改动。
5. **旧 `agy-dsh-*` 会话会硬失败**：session 只存 preset id，resume 时 `agent-preset/not-found` 抛错，无别名/迁移机制。且现场 profile 的 `rcm-dev-agent-bridge.config.presets` 白名单显式列了这 4 个 id（`~/.dsh/profiles/web/cordis.patch.yml:93-103`）——删 id 必须同步处理。
6. **提示词确实过短，且已被量化**：上游 `standard` 常驻 ≈16,294 字符（≈4,074 tok），`agy-dsh-standard` ≈7,137（−56%），Pareto ≈2,536（−84%，其中自写 guidelines 仅 337 字符），冻结 E2 ≈2,228（−86%）。**AGY Native 实测单轮输入 15,203 tok**。短的原因不是"精简"，而是**能力整块消失**（plan mode 5,545、delegation 4,090、skills、AGENTS.md 注入、time-context、observation 都在减法里被一起删掉）。
7. **用户提供的身份原文与 AGY 1.5.26 二进制一致，但只是其中一个分支。** 1.5.26 的 identity 是 Go 模板：`{{if .ExperimentEnabled "generic-system-prompt"}}…assistant…{{else}}…coding assistant… working on Advanced Agentic Coding{{end}}`，任务框句与 `<USER_REQUEST>` 句也各有 generic / 默认两支。**"You are working with a USER to solve their task." 属于 generic 分支**；默认分支是 "pair programming with a USER to solve their coding task…"。
8. **`<USER_REQUEST>` 由 AGY 自己包，DSH 绝不能重复包。** 本机真实 transcript 里 `<USER_REQUEST>`/`<ADDITIONAL_METADATA>` 各命中 1 次（AGY 生成），agy2dsh 侧除压缩器的解析正则外无任何包装代码。
9. **artifacts 不是目录，是文件**：`brain/<conversation-id>/<name>.md` + `<name>.md.metadata.json`（键 `summary/updatedAt/requestFeedback/userFacing`）。全库 318 个会话里只有 1 个 artifact（`implementation_plan.md`，1407 B）。**没有 `artifacts/` 目录、没有 `*.html`、没有清单文件**；索引只有 `conversation_summaries.db`。
10. **计划审批今天完全没有通路**（不是"伪造"，是"没接"）：无 `session/set_mode`、无 mode 类 `set_config_option`、无 `sessionUpdate: plan` 处理、artifact 从不读取。而 **DSH 0.2.3-alpha.3 自带真实可复用的计划评审 UI**：`ctx.userQuestions.ask({intent:{kind:'plan-review', approve}, detail: <plan markdown>})` + `dsh-client-ui-user-questions` 渲染 Approve / Keep planning + 自由文本。AGY 侧同名工具 `exit_plan_mode` 存在（二进制 7 次），映射是"忠实"而非"伪造"。
11. **oh-my-pi 的 `agent.md` 里没有 Antigravity identity/artifacts 原文**（175 B 纯 frontmatter），所以"照抄 OMP 的 AGY 提示词"这条路不存在；原文只能从 AGY 二进制取证（本报告已取证）。且上游已宣布 **retiring Antigravity 集成**，只能当冻结快照读。
12. **热加载边界**：HMR 只监视 profile patch / `$DSH_HOME` patch / overlay / manifest，**不监视 `node_modules` 里 bundle 自己的 `cordis.patch.yml`** → 改 agy2dsh 的 preset 必须重启 `dsh web`（本报告未重启）。

---

## 1. 事实基线

| 项 | 事实 | 证据 |
|---|---|---|
| 本 workspace | `私有 Pareto 快照` 检出，branch `task/<workspace>/agy2dsh-product`，tip `d3029e8`，remote `<private-pareto-repo>`（**私有**，匿名 404） | `git rev-parse HEAD`；`git ls-remote` |
| 真实产品 | `<agy2dsh-product-checkout>`，HEAD `07200d1`，工作区干净 | `git status --porcelain` 空 |
| 现场 profile | `~/.dsh/profiles/web`，bundles = `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、`agy2dsh`；agy2dsh 来自 `file:<DSH_HOME>/agy2dsh-0.2.0.tgz`，解包内容与仓库 HEAD **一致**（仅少 `.gitignore` 与 `test/`） | `package.json:4-15`；`diff -rq` |
| DSH | `0.2.3-alpha.3`，安装根 `$DSH_INSTALL_ROOT/node_modules/@deepseek-ai` | `$DSH_INSTALL_DIR/package.json` |
| Cordis | `4.2.0-alpha.3` | `@deepseek-ai/cordis/package.json` |
| AGY | `1.5.26`，`agy (on PATH)`，320,197,608 B（Go） | `agy --version` |
| AGY 数据 | `~/.gemini/antigravity-cli/`：`brain/`(318 conv) `conversations/`(318 db) `conversation_summaries.db` `builtin/` `mcp/` | 结构枚举 |
| 冻结 E2 归档 | `<frozen-E2-archive>/agy-e2e3-1525/` | `NOTICE:55-57` |
| Pareto 私有分支 | `<private-pareto-branch>/checkout` = `acf2edb`（pi-edit-port），本 workspace **不含**它 | `git ls-remote origin` |

> 环境注意：本会话 `/tmp` 是**每次 bash 调用重建的 tmpfs**，跨调用文件不保留（已实测）。所以所有中间产物只在消息/本文件里。

---

## 2. Q1 — 四模式合并回 `standard/ptc/minimal/cordis` 的最薄补丁

### 2.1 loader 的真实语义（已证实）

| # | 结论 | 证据 |
|---|---|---|
| 1 | `insert` 带 `id` 时目标必须存在且 `group: true`，否则**只 warn 并跳过**，不报错 | `dsh-app-boot/lib/index.js:7207-7208`：`warn("patch insert: entry %C not found", id)` / `warn("patch insert: entry %C is not a group", id)` |
| 2 | 非 insert patch 逐 key 赋值，**`config` 整体替换**，无深合并 | `dsh-app-boot/lib/index.js:7227-7228`：`for (const [key, value] of Object.entries(overrides)) { target[key] = value; overridden.set(key, index); }` |
| 3 | 只有 `group: true` 的 `config` 被递归为子行；`config.plugins` 内层行**不进 entries 索引** → 无法按内层 id 定位 | `dsh-app-boot/lib/index.js:7189` |
| 4 | preset 行是 `EntryGroup`，其 `config` 跳过 interpolate；把整个 `plugins` 写成 `!!js` 不会被求值 → schema 校验失败（**但逐行的 `disabled: !!js …` 是上游自己也这么写的，安全**） | `cordis-plugin-loader/lib/index.js:1027`；`dsh-agent-preset/lib/index.js:12`；对照 `dsh-web-app/presets/standard.patch.yml:22-26` |
| 5 | 同 `config.id` 重复注册在 `definitions.set` **之前**抛错；先注册者留存 → 不是 last-wins | `dsh-agent-preset-registry/lib/index.js:494`：`throw new Error(\`Duplicate agent preset: ${definition.id}\`)` |
| 6 | 层序 bundle → profile patch → `$DSH_HOME/cordis.patch.yml` → `--patch` overlay，**后层覆盖前层** | `dsh-app-boot/lib/index.js:9723-9726` |
| 7 | `name` 只做断言不重命名 | `dsh-app-boot/lib/index.js:7223`：`warn("patch: name mismatch for %C …")` |
| 8 | 官方口径同"整表替换" | `dsh-agent-preset-registry/README.md:99`：`A user override replaces the complete child list and does not automatically merge future changes to the builtin list.` |

**推论**：想让会话跑在 `standard` 上且带上 agy 的少数几处改动，唯一做法是**覆盖同名的上游行**（`- id: preset-standard` + 完整 `config.plugins`）。这仍是"整表重述"，但换来三件事：内置模式身份、canonical session id、用户/第三方层天然优先。

### 2.2 推荐形态（最薄）

```yaml
# agy2dsh/cordis.patch.yml（设计示意，未实施）
- id: preset-standard            # 覆盖上游行，而不是新增 preset-agy-dsh-standard
  name: '@deepseek-ai/dsh-agent-preset'   # 断言，不重命名
  config:
    id: standard                 # 必须与上游一致，否则 Duplicate/找不到会话
    order: 1
    # 不写 name / description：写了两者前端就当"自定义模式"，丢掉内置本地化
    plugins: [ …上游 standard.patch.yml 的 20 行逐字… ,
      # 仅此三处 delta：
      { id: tool-fs, config: { edit: false, applyPatch: false } },
      { id: pi-edit, name: 'agy2dsh/pi-edit', config: { maxBatchSize: 32 } },
      { id: progressive-tools, name: 'agy2dsh/progressive-tools', config: { mode: native } } ]
```

要点：
- **`name`/`description` 不写**。前端判定内置模式的条件是 `preset.name === void 0 && BUILT_IN_PRESET_KEYS[id] !== void 0`（`dsh-client-ui-agent-preset/lib/client.js:268`）；写了就变成自定义模式，丢中文名与引导页。现在 4 个 `agy-dsh-*` 全部写了 → 全都不是内置模式。
- `prompt-compat` 行可**整行删除**：它的 `apply()` 除了一行 debug 不注册任何 section（`src/dsh-native/prompt-compat.mjs:72-82`），`includeHarnessIdentity: false` 是 bundle 级配置，与它无关。
- `fs-observation-policy` 行可**整行删除**（上游已默认 disabled）。
- `minimal`：上游 11 行之外的唯一 delta 是"不需要任何 delta"；但要**把 595 字符的 `persistent-bash`/`persistent-pwsh` description 原样补回**（当前 agy 版丢了，见 2.3）。

### 2.3 逐模式 roster diff（程序比对，已证实）

| mode | MISSING（agy 缺） | ADDED | CHANGED |
|---|---|---|---|
| `standard` | `skill-filesystem`、`planning`(+`plan-mode`)、`delegation`(+`tool-subagent-control`/`tool-subagent`/`tool-subagent-fork`/`workflow-ptc`/`tool-workflow`)、`tool-plugin-manager`、`tool-plugin-market` | `prompt-compat`、`pi-edit`、`progressive-tools` | `tool-fs`: `edit:false, applyPatch:false` |
| `ptc` | 上列全部 + `tool-schedule`、`command-goal`、`tool-goal`、`tool-skill` | `prompt-compat`、`pi-edit` | `tool-fs` 同上；上游 `workflow-ptc`/`tool-workflow` 本就 `disabled: true` |
| `minimal` | 无 | `prompt-compat` | **roster 不变**，但 `persistent-shell` 子行丢 `description`（595 → 默认 67） |
| `cordis` | `tool-schedule`、`command-goal`、`tool-goal`、`planning`、`delegation`、`skill-filesystem`、`tool-skill` | `prompt-compat`、`pi-edit` | `tool-fs` 同上；`tool-plugin-market` 的 `disabled` 由 `true` 变 `!!js "!ctx.get('profileContext')"` |

两处"thin"硬证据：
1. 三个模式挂了 `tool-skill` 却删掉 `skill-filesystem`——后者是唯一的 `ctx.skills` provider（`dsh-skill-filesystem/lib/index.js:44-47`），**skill 工具在会话里是空目录**。
2. `agy-dsh-minimal` 的常驻 shell 描述被删成默认 67 字符（−528 字符），而它是 minimal 唯一的大工具描述。

### 2.4 不能无条件覆盖 / 不能用名字黑名单

- **不能**新增一个 `config.id: standard` 的第二个 preset（Duplicate 抛错）。
- **不能**在 bundle 层"强行"覆盖用户配置：层序固定 bundle→profile→home→overlay，profile 层永远在我们之后 → 用户写 `- id: preset-standard` 就赢我们。
- **不要**在代码里用 `presetId === 'agy-dsh-standard'` 这类字面量做分支（现状见 `src/dsh-plugin/llm-provider.mjs:316-318`）。合并后该字面量会永久失效。应改为按 `harness-groups.mjs` 的**描述符**判断：`resolveModeForPreset(presetId)?.optimizations.progressiveToolDisclosure === true`；未注册的 id（第三方预设）→ `undefined` → 不套用任何 agy 特化。这既是"无名字黑名单"，也让第三方预设默认零干扰。
- 第三方插件优先级：工具注册是**作用域最近者胜**（`dsh-tools/README.md:64,71`）；同一作用域同名 = `INVALID_TOOL_COMPOSITION` 硬失败（`:71`）；更近的同名定义会**遮蔽**远端定义的 `guidance`（`:64`）。所以"预设里挂 tool-fs 的 `edit`"必然遮蔽 bundle 级任何同名 `edit`——**全局挂 pi-edit 无法赢过 preset 内的 tool-fs**，这是必须重述 preset 的根本原因。
- 压缩/披露：`compaction` 是 `cordis:group` + `isolate: { compaction: true, toolResultPruner: true }`，第三方 `CompactionEngine` 只要在此 isolate 域内注册即接管；agy2dsh 不应硬编码 basic compactor（现状 OK）。

### 2.5 生命周期 / 热加载 / 旧 ID 兼容

| 问题 | 事实 | 证据 |
|---|---|---|
| preset 插件何时挂载 | 随 Agent 创建按 preset 的 plugin 列表组装 scope；session 记录 preset id | `dsh-api-session-controller/lib/index.js:296-310,465-468` |
| 改 profile patch 是否免重启 | 只有 profile patch / `$DSH_HOME` patch / overlay / manifest 被 HMR 监视；**bundle 自己的 `cordis.patch.yml` 不被监视** | `dsh-hmr/lib/index.js:851-854` |
| 旧 `agy-dsh-*` 会话 resume | 定义不存在 → `RemoteError("agent-preset/not-found")` 硬失败，无别名/迁移 | `dsh-api-session-controller/lib/index.js:303`；`dsh-agent-preset-registry/lib/index.js:620-624` |
| 现场白名单 | profile patch 显式列了 `agy-dsh-*` 四个 id | `~/.dsh/profiles/web/cordis.patch.yml:93-103` |

**旧 ID 处理的三个选项**（都需要用户决策）：

- **A（推荐，兼容期）**：保留 `agy-dsh-standard/ptc/minimal/cordis` 四个 legacy preset 行（同 config.plugins，`order` 排后），只把"活跃入口"切到 canonical id。代价：模型/预设选择器多 4 项，需在 name 里标"旧版兼容"。收益：老会话可续、白名单不失效。
- **B（干净但破坏）**：删除 legacy 行，同步改 profile 白名单，接受旧会话不可 resume（会明确报 `agent-preset/not-found`，不是静默错乱）。
- **C（不碰 preset）**：不合并，仅修 2.3 里的缺陷（补回 plan/delegation/skills、修 minimal 描述）。零迁移风险，但放弃"回到原生模式"的目标。

### 2.6 Cordis 4 相关细节（patch 层）

- **`ctx.get(name, strict=true)`**：从 service store 读，不产生 inject 依赖；`strict` 为 true 时只返回 fiber 已 active 的实现；未提供时返回 `undefined`（`@deepseek-ai/cordis/lib/index.js:1187-1199`）。agy2dsh 已在用（`ctx.get('profileContext')`、`ctx.get('approval')`、`ctx.get('userQuestions')`、`ctx.get('tools')`、`ctx.get('agentPresets')`）——这是 alpha.3 上"可选服务"的正确写法，不要退回 `ctx.xxx` 直取。
- **`!!js` 的求值位置**：行元数据（`disabled`/`inject`）里的 `!!js` 由 loader 在 mount 决策时按 Loader context 求值；`config` 内部（含 preset 行）不被求值 —— 但 preset 子行的 `disabled: !!js` 由 `dsh-agent-preset` 自己按子行处理，上游四份 preset 全都这么写，**重述时逐字照抄即可**。
- **`isolate`** 控制 service 实例隔离，`作用域` 控制可见性；两者别混用（`references/composition-reference.md:10-18`）。

---

## 3. Q2 — 提示词逐段对比（字数 / token 估算）

### 3.1 口径

- 计 `chars` = JS 字符串 `.length`（全 ASCII/BMP，等于字符数），取源码字面量/实模块，不手抄。
- `est_tokens = ceil(chars/4)`（英文专用近似；**本机未用 tokenizer 校核**，唯一实测点是 AGY Native 的 15,203）。
- **不计入**：JSON Schema 结构本身与参数描述（单独列）、运行期动态文本（time-context、skill catalog 注入消息、runtime context）、`AGENTS.md` 注入、typert 生成的 plugin-manager 工具面、section 间 `\n\n`。

### 3.2 关键段（上游 alpha.3，逐字）

| kind | 文本（截断） | 来源 | chars |
|---|---|---|---|
| identity | `You are an AI agent powered by DeepSeek Harness.` | `dsh-system-prompt/lib/index.js:455-459`（order −1000，`includeHarnessIdentity` 默认 true） | 48 |
| persona standard/ptc | `You are a coding agent powered by the {{model}} model.` | `presets/standard.patch.yml:14` | 54 |
| persona cordis | 同上 + `You help the user customize DeepSeek Harness itself.` | `presets/cordis.patch.yml:15-17` | 107 |
| persona minimal | `You are a helpful software engineer assistant.`（`complete: true`） | `presets/minimal.patch.yml:14-16` | 46 |
| plan mode section | `You are in plan mode. Stay in plan mode until …` | `presets/standard.patch.yml:57-68`（四份预设同文） | **2,357** |
| `exit_plan_mode` 描述 | 常量 | `dsh-plan-mode/lib/index.js:281` | **3,188** |
| bash 描述 + guidance | `Execute a bash command …` / `Check the [exit code: N] marker …` | `dsh-tool-bash/lib/index.js:264,404` | 812 + 92 |
| read 描述 + guidance | `Read a UTF-8 text file …` / `Use the read tool — not shell commands …` | `dsh-tool-fs/lib/index.js:271,268` | 56 + 160 |
| edit 描述 + guidance | `Edit an existing UTF-8 text file …` | `dsh-tool-fs/lib/index.js:1476,1473` | 59 + 83 |
| apply_patch 描述 + guidance | `Create, update, delete, or move …` | `dsh-tool-fs/lib/index.js:1400,1398` | 155 + 443 |
| subagent / fork / workflow | `Delegate a self-contained task …` / … / `Run a JavaScript workflow …` | `dsh-tool-subagent/lib/index.js:296,292`；`dsh-tool-workflow/lib/index.js:141` | 294 / 395 / 1,705 |
| harness-dev-context | `HARNESS_SOURCE_PROMPT` + `WEB_SURFACE_PROMPT`（**默认挂载**，现场 profile 已 disabled） | `dsh-harness-dev-context/lib/index.js:113,126`；`dsh-web-app/cordis.patch.yml:227` | 325 + 1,004 |

agy2dsh 侧：identity **−48**（置 false）；4 个 persona 与上游同字面量；`<mcp_servers>` 索引 465 骨架 + ≈25/工具（`src/acp/agy-bridge-host.mjs:241-257`，**不在** `progressive-tools.mjs`）；pi-edit 描述 **326** + 参数 JSON 861（`src/dsh-native/pi-edit-tool.mjs:245,326`）。

Pareto 侧：identity 48（未关）、persona 54、自写 guidelines **337**（`src/pareto-prompt.mjs:13-19`，`import()` 实测）、`edit` 描述 74（`src/batch-edit-tool.mjs:215-217`）、其余沿用上游字面量。

冻结 E2 侧：prompt body **798**（`src/e2/frozen-e2.mjs:32-45`），全文含 frontmatter 1,065；MCP 工具面 ≈1,430；`read_file` 描述在 AGY 二进制内（不可静态数）。

### 3.3 总量

| preset | identity | persona | mode section | Σ tool desc+guid | 其它 | 合计 chars | est tok | Δ vs 上游 |
|---|---|---|---|---|---|---|---|---|
| upstream `standard` | 48 | 54 | 2,357+3,188 | 10,647 | — | **16,294** | 4,074 | — |
| `agy-dsh-standard` | 0 | 54 | 0 | 6,160 | MCP 465–977 | **7,137** | 1,785 | **−9,157（−56%）** |
| upstream `ptc` | 48 | 54 | 2,357+3,188 | 8,660 | SDK DYN | **14,307**（下限） | 3,577 | — |
| `agy-dsh-ptc` | 0 | 54 | 0 | 4,807 | SDK DYN | **4,807** | 1,202 | **−9,500（−66%）** |
| upstream `minimal` | 48 | 46 | 0 | 174+595 | — | **863** | 216 | — |
| `agy-dsh-minimal` | 0 | 46 | 0 | 174+67 | — | **287** | 72 | **−576（−67%）** |
| upstream `cordis` | 48 | 107 | 2,357+3,188 | 15,563 | pm DYN | **16,066**（下限） | 4,017 | — |
| `agy-dsh-cordis` | 0 | 107 | 0 | 4,861 | pm DYN | **4,861** | 1,216 | **−11,205（−70%）** |
| Pareto | 48 | 54 | 0 | 2,496 | guard 0 | **2,536** | 634 | −84% vs std |
| Frozen E2 | 0 | 0 | 0 | 798 + 1,430 | `read_file` DYN | **2,228**（下限） | 557 | −86% vs std |
| **AGY Native（参考真值）** | 132（二进制） | — | — | — | — | — | **15,203（实测输入）** | `agy-e2e3-1525/REPORT.md:35` |

### 3.4 Pareto 采纳/未采纳（逐项）

| Pareto 内容 | agy2dsh 是否采纳 | 证据 |
|---|---|---|
| Pi `edits[]` 匹配内核 + 原子写 | **采纳**（`src/dsh-native/pi-edit-tool.mjs` ← `batch-edit-tool.mjs`） | `NOTICE:40-44` |
| `src/utils.mjs` | **采纳** | 同上 |
| 短 `edit` 描述（74 字符） | **未采纳**（agy 用 Pi 规范 326 字符 + 861 参数 JSON） | 对比 `batch-edit-tool.mjs:215` vs `pi-edit-tool.mjs:245` |
| `pareto-prompt.mjs` 的 `## Guidelines`（337 字符） | **未采纳**（agy2dsh 不注册任何 section：`grep systemPrompt.section src/` 零命中） | — |
| `pareto-guard.mjs` 熔断/防早停 | **未采纳**（无 hardStop/circuit） | — |
| 4 工具极致面 | **未采纳**（agy 保留完整 roster） | `cordis.patch.yml:85-164` |

### 3.5 为什么 Pareto / E2 过短（能力缺口清单）

相对上游 `standard`，Pareto 常驻仅有 15.6%，缺的是**整块能力而非常驻措辞**：

1. plan mode 全套（section 2,357 + `exit_plan_mode` 3,188 = **5,545**）；
2. delegation（subagent/fork/workflow/subagent-control = **4,090**）；
3. skills 发现（连 `tool-skill` 都不挂）；
4. `AGENTS.md`/仓库约定注入（`agent-instructions` 未挂）；
5. time-context（时间/时区）；
6. observation policy（未挂）；
7. web/cordis/document/present/todo/goal/schedule/ask-user 共 12 类工具；
8. 分散在各工具 guidance 里的验收细节（`[exit code: N]`、apply_patch hunk 契约、"先读后改"）。

冻结 E2 更极端：**只有 798 字符**的 4 条 guidelines + 1430 工具面，且自述 `Experimental · Frozen Placeholder`。注意冻结一致性瑕疵：`frozen-e2.mjs:33` 的标题多出 ` (Experimental · Frozen Placeholder)`，与归档原件 `run-trial.mjs:147` 不一致——"逐字冻结"只对归档原件成立。

⚠️ **"短 = 更好"在本仓库没有任何量化证据**：`eval/LIVE-PROMPTS.md` 只有 3 道题面，无结果；README 的收益表是设计主张。因此新路线必须先立"可测"的判据，再谈精简。

### 3.6 新优化路线（设计，不实现）

原则：**不是"删字"，而是"按能力分层，给每层设预算 + 验收"**。

| 层 | 内容 | 目标（chars） | 依据 |
|---|---|---|---|
| L0 identity | AGY identity（一支，见 §4.2） | ≈250–330 | 用户指定原文 |
| L1 policy（常驻） | 工具使用与验收的**跨工具**规则：先读后改、批量 edits、一次验证、确定性错误不复重试、`[exit code]` 必须查 | 600–900 | Pareto 337 太薄（缺验收/退出码/补丁契约） |
| L2 capability blocks（按需挂载） | plan mode、delegation、skills、web、jobs…各自的 section 与工具描述 | 由预设决定 | 上游已模块化，别在 preset 里手删 |
| L3 per-tool guidance | 保留上游工具自带 guidance（**不要**为了省字删它，删了就是 2.3 的 bug 类） | 0 增量 | `dsh-tool-*` 已随工具生死 |
| L4 dynamic | AGENTS.md、time-context、skill catalog、runtime context | 预算上限 + 截断策略 | 上游 `maxBytes: 65536` |

配套（都不实现，仅登记）：
- **预算守卫测试**：对每个 preset 计算常驻 chars，超过阈值即 fail（可复用 §3.2 的计数脚本，纯静态、不烧模型）。
- **能力覆盖断言**：preset 挂了 `tool-skill` 必须挂 `skill-filesystem`；挂了 `planning` 必须有 `exit_plan_mode` 可达；这类"provider 缺失"检查能防住 2.3 的两个真实缺陷。
- **A/B 只在有配额时跑**：当前配额耗尽，路线里明确"不做真实模型 benchmark"。

---

## 4. Q3 — AGY Native 保真桥接 + DSH Native 注入点

### 4.1 artifacts 真实形态（已证实）

- **不是目录，是文件**：`brain/<conversation-id>/<name>.md` + `<name>.md.metadata.json`。
- metadata 顶层键仅 4 个：`summary`(str) / `updatedAt`(str) / `requestFeedback`(bool) / `userFacing`(bool)（全库唯一实例 245 B）。
- 全库 318 会话：`artifacts/` 目录 **0**、`*.html` **0**、名字含 `artifact` 的文件 **0**；唯一 artifact = `implementation_plan.md`（1,407 B）。
- 每会话固定子目录：`scratch/`、`.user_uploaded/`，部分有 `.system_generated/{logs,steps,messages,tasks,subagents}`。
- 索引只有 `conversation_summaries.db`（单表 21 列，**无 artifact 列**）；会话真身 `conversations/<uuid>.db`（7 表）。
- 二进制里的授权语义（逐字）：*"Your active artifact directory for this side question is %s … the parent conversation's artifact directory (%s) and any other conversation's brain/<other_id> directory are read-only reference only — never write to or overwrite files in them, and write any artifacts or scratch files only under %s"* → **artifact 目录 = `brain/<conversation-id>/`**，与实测落点一致。
- 计划/审批语义（逐字，`</PLAN>` 块）：*"Create an implementation plan artifact … Set request_feedback = true and user_facing = true in the ArtifactMetadata. The user will automatically see any new and modified plans you create, so DO NOT re-summarize the plan. Only after the user explicitly approves the plan should you proceed to execution."* + `# Planning Mode Artifacts` / `Path: <Artifact Directory>/<plan_name>.md` / `walkthrough.md`。
- TUI/proto 侧符号：`ArtifactReviewMode`、`ArtifactApprovalStatus`、`ArtifactMetadata.request_feedback/user_facing/user_facing_explanation/plan_name`、`agentexecutor.haveArtifactComments`、`artifact_view`、`ApproveAll`。

**结论**：AGY Native 的"实时 artifact 展示"= 监视 `brain/<cid>/` 根目录下的 `*.md` + 同名 `.metadata.json`；**不要去等 ACP 里的 artifact 事件**（不存在）。

### 4.2 AGY identity 原文（二进制取证，1.5.26）

三段模板（Go template，逐字）：

```
# (1) 身份句
{{if .ExperimentEnabled "generic-system-prompt"}}You are Antigravity, a powerful agentic AI assistant
designed by the Google Deepmind team.{{else}}You are Antigravity, a powerful agentic AI coding assistant
designed by the Google Deepmind team working on Advanced Agentic Coding.{{end}}

# (2) 任务框句
{{if .ExperimentEnabled "generic-system-prompt"}}You are {{if .IsAutonomous}}working for{{else}}working with{{end}}
a USER to solve their task.{{else}}You are {{if .IsAutonomous}}working for{{else}}pair programming with{{end}}
a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an
existing codebase, or simply answering a question.{{end}}

# (3) 请求包装句
The USER will send you requests, which you must always prioritize addressing.
User requests are enclosed within <USER_REQUEST> tags.
```

另有第三支（fork/subagent 语境）：`You are Antigravity Agent, a powerful agentic AI coding assistant designed by the Google engineering team.`

以及 IDE 变体（带元数据）：`… Along with each USER request, we will attach additional metadata about their current state, such as what files they have open and where their cursor is.`

**对用户所给原文的校验结论**：
- 用户原文 = `(1) generic 分支` + `(2) generic 分支` + `(3)`，**逐字成立**（`User requests are enclosed within <USER_REQUEST> tags.` 与 `You are working with a USER to solve their task.` 均在二进制中找到）。
- 但它是**分支之一**：CLI 默认分支是 "coding assistant … working on Advanced Agentic Coding" + "pair programming with a USER to solve their coding task…"。
- 所以 pin 的时候必须**显式选支并记录来源版本**（`agy 1.5.26`），否则升级即静默漂移。建议配置：`prompt.identity.variant: 'generic' | 'coding' | 'pinned'`，默认 `pinned`（= 用户给的原文），并在测试里锁字符串。

### 4.3 `<USER_REQUEST>` 包装：真实 wire 一致（已证实）

- AGY 自己包：真实 transcript（`brain/<cid>/.system_generated/logs/transcript.jsonl` 等）里 `<USER_REQUEST>` 计数 1、`<ADDITIONAL_METADATA>` 计数 1 —— **由 AGY 生成**。
- agy2dsh 侧**不包**：`grep USER_REQUEST src/` 只有 `src/acp/agy-compactor.mjs:157` 的**解析**正则（从 transcript 里剥壳做摘要）。
- 结论：**DSH 必须继续发送裸用户文本**。任何"再套一层 `<USER_REQUEST>`"都会造成双重包装，并被 `agy-compactor` 的贪婪/非贪婪匹配和模型理解同时污染。这条要写成回归测试（对 `splitSystemAndConversation` 输出断言不含 `<USER_REQUEST>`）。

### 4.4 ACP 事件现状与缺口

DSH→AGY：`initialize`、`session/new`、`session/load`、`session/resume`、`session/fork`、`session/close`、`session/set_config_option`（仅 `model` / `thought_level`）、`session/prompt`、`session/cancel`、`auth/logout`。
AGY→DSH：`session/update{agent_message_chunk, agent_thought_chunk, tool_call, tool_call_update, usage_update, current_mode_update}`、`session/request_permission`、`elicitation/create`；**`available_commands_update` 收到但代码未处理**；**`sessionUpdate: plan` 代码里完全不存在**。
未发送：`session/set_mode`（→ AGY 侧 `plan` 模式无入口）、mode 类 `set_config_option`。

### 4.5 计划审批 / 用户评论：真实 vs 伪造

| 能力 | 今天 | 证据 |
|---|---|---|
| 工具权限审批 | **真实**：`ctx.approval.request()`；无服务时 fail-closed 拒绝 | `src/dsh-plugin/acp-agent.mjs:934-953` |
| 用户提问/评论 | **真实**：`elicitation/create` → `ctx.userQuestions.ask()`；无服务时 `cancel` | `acp-agent.mjs:990-1007` |
| 计划审批 | **空白**：无 plan 事件、无 mode 开关、artifact 从不读 | 4.4 |
| DSH-Native 桥的审批 | `permissionPreset: 'danger-full-access'` + `onRequest: () => cancelled`（**永不回复**，兜底，不是伪造批准） | `agy-bridge-host.mjs:529,536`；`agy-acp.mjs:135-137` |

**设计（不实现）**：`exit_plan_mode` / `requestFeedback=true` 的 artifact → `ctx.userQuestions.ask({ questions: […], detail: <plan markdown>, intent: { kind: 'plan-review', approve: '<选项名>', callId } })`；用户真实决议回填为 tool result 或下一轮 `session/prompt`。**无 `userQuestions` 时必须 fail-closed**（与 `dsh-plan-mode` 同语义），绝不自动批准。

### 4.6 AGY Native 保真最小桥接（5 个组件，UI 全复用）

| # | 组件 | 复用/新增 | 关键点 |
|---|---|---|---|
| 1 | **会话 artifact 目录授权** | 新增（参数） | `agy acp --add-dir <brain>/<cid>`；**只授权本会话目录**；父会话/他会话目录只读 |
| 2 | **artifact 实时感知** | **唯一必须新写的胶水** | `fs.watch(brain/<cid>)` + 去抖 + 读 `<name>.md`/`.metadata.json`（`requestFeedback`/`userFacing`）；DSH 没有"任意目录变更"服务，`dsh-workspace-changes` 只管 git 工作树 |
| 3 | **artifact 呈现** | 复用 | `ctx.attachments` + `present`/交付卡/文件引用；`dsh-client-ui-deliverables` 的 changed-files 卡与 review tab 直接用；**不新写 UI** |
| 4 | **计划审批** | 复用 + 薄接线 | `userQuestions` 的 `plan-review` intent（Approve / Keep planning + 自由文本）→ 真实用户输入回给 AGY |
| 5 | **不伪造** | 铁律 | 无 UI 通道 → fail-closed；绝不"代为批准"、绝不重写 `requestFeedback`、绝不把计划摘要当审批结果 |

不可回避的缺口（诚实标注）：HTML/交互式 artifact 预览无现成渲染位（`dsh-client-ui-sidebar-documentpreview` / `open-in-app` 能否渲染任意本地 html **未验证**）；纯 markdown artifact 无缺口。

### 4.7 DSH Native 的 identity 注入点 + artifacts 排除

**真实注入点（分层）**：

1. `harness:identity`（order −1000，"You are an AI agent powered by DeepSeek Harness."）——`includeHarnessIdentity: false` 关闭；agy2dsh 已做（`cordis.patch.yml:17-19`）。
2. `deployment:persona-prefix`（order 0）——由 `dsh-persona` 行或 `system-prompt.config.personaPrefix` 提供；**preset 作用域最近者胜，同域后注册者胜**（`dsh-system-prompt/README.md` + `SECTION_ORDERS`）。四份上游预设各自挂 `persona` → 部署级替换无效。
3. `_meta.antigravity.systemPrompt.append`——AGY 的 append 槽，agy2dsh 在这里送**整个** DSH system（`agy-bridge-host.mjs:328-330`；`splitSystemAndConversation` 把 `options.system` 与前导 system 消息合并，`reconcile.mjs:52-68`）。

**关键矛盾**：preset 与模型路线是**正交**的——用户在 `standard` 预设下也可能选 DeepSeek 模型。所以把 AGY identity 写进 preset 的 persona 会让 DeepSeek 也自称 Antigravity。**唯一 route-aware 的位置是 LlmAdapter**（它拿到 `provider`、`model`、`sessionId` 与合并后的 system 文本）。

**推荐做法（provider 层，带显式优先级）**：

```
if (provider !== 'antigravity-acp') return prompt            # 只管 AGY 路线
if (!policy.enabled) return prompt                           # 用户显式关闭
if (hasAgyIdentity(prompt)) return prompt                    # 幂等：已有 <identity> 就绝不再包
if (matchesKnownDshDefaultPersona(prompt))                   # 只对"已知 DSH 默认句"精确替换
    return replaceExactPersona(prompt, pinnedAgyIdentity)
return policy.appendOnUnknownPersona ? append(prompt) : prompt   # 默认尊重第三方 persona
```

- `matchesKnownDshDefaultPersona` 用**精确字符串集合**（4 个上游 persona 字面量 + 已关闭 opener 后的形态），**不是名字黑名单**，也不看 preset id。
- 第三方/用户自定义 persona：默认**原样保留**；只有显式配置 `appendOnUnknownPersona: true` 才追加（并置于段落前，便于模型识别）。
- **DSH 模式不展示 AGY artifacts**：不需要"删除"动作——`excludeDefaultComponents: true` 已使 AGY 不注入自己的 identity/规则/`<artifacts>` 样板（`agy-bridge-host.mjs:63-73`，README 称 1.5.26 实测）。要求只有一条：**新增的 identity 注入不得把 artifacts 指令一起带进来**（identity 只取 §4.2 的 (1)(2)(3) 三句，不取 `</PLAN>` 块、不取 artifact 目录指引、不取 `request_feedback` 说明）。建议加一条防御性 `stripAgyArtifactInstructions()`（精确匹配已知段落）作为 guard，默认只在检测到时告警/剥离，可关。

**AGY Native 相反**：不传 `--agent`、不加 `excludeDefaultComponents` → 原版 identity 与 artifacts 指令**完整保留**；只补展示（§4.6）。

### 4.8 旧 `agy-remote`（本地参考实现）

- 可复用：`lib/artifact-utils.js`（MIME/Range/ETag/`Content-Disposition`/2 GiB 上限）、`lib/answer-bridge.js`（问答回填思路）、`lib/agy-protocol-adapter.js`（与 `.mjs` 同源的第二次验证）。
- 不可复用：自建 HTTPS+SSE 协议与移动端 UI（正是要避免的重写 UI）。
- 它也**没有** artifact 发现逻辑（`grep -i artifact lib/agy-harness.js` 零命中；`brain` 只在压缩器/适配器里读 `.system_generated/{logs,tasks}`）。
- 会话库 `旧 remote 适配器私有会话库` 顶层 `{version, sessions[6]}`；单条 22 字段。服务 unit `旧 remote 适配器的 user unit`（`NoNewPrivileges=yes`、`PrivateTmp=yes`）。**是否 active 未验证**（user bus 不可达）。

---

## 5. Q4 — 历史参考项目（已核实 vs 未证实）

| 项目 | 真实来源 | 许可 | 与本任务关系 | 可复用 | 置信度 |
|---|---|---|---|---|---|
| **oh-my-pi (OMP)** | `can1357/oh-my-pi` @ `0ccf0de6d7a5766a464e1987cb825b541eb26795`（目录 12 文件） | MIT | agy2dsh ACP 桥的全部上游 | `host.ts`（165 s hold-limit / 取消排空 / 迟到结果下一轮）、`reconcile.ts`（150 KB 重放上限 + 4 个 prompt 模板）、`conversation-store.ts`（UUID/digest 校验 + `VACUUM INTO`）、`agent.md`（无工具 + `excludeDefaultComponents`） | **已证实** |
| **Pi** | `earendil-works/pi` @ `41ceb4da…`（agy2dsh vendored）；实验另 pin `582e60be…` | MIT | edit 匹配内核 | `packages/coding-agent/src/core/tools/edit-diff.ts`（matching + 行尾拼接）；TUI 渲染层**不抄** | **已证实** |
| **pi-antigravity-thin-client** | `patlux/…` @ `5b5df028…`（`src/stream/event-mapper.ts`） | MIT | 429/503 告警行剥离 | `QuotaSoftErrorFilter`（跨 chunk 行首状态机、``` 围栏不剥）；**它不是 sessionUpdate 分派器**；11 种 sessionUpdate 在 `src/acp/protocol.ts:353-410` | **已证实** |
| **私有 Pareto 快照** | 私有 repo；分支 `task/ws_8fc…/pi-edit-port@acf2edb` | MIT | `edits[]` 移植源 | `batch-edit-tool.mjs`、`utils.mjs` | 私有，**不可当公开来源引用** |
| **私有 dsh-mobile-remote 快照 / dsh-mobile-remote** | 本地 `bb90e4d5cf39`，无公开地址 | AGPL-3.0 | `agy-acp/agy-sandbox/agy-protocol-adapter/agy-compactor` | — | 公开来源**未证实** |
| **openai/codex** | `ae5fc44…` | Apache-2.0 | E4 臂 `exec_command`/`write_stdin` | `codex-rs/core/src/unified_exec/*` | 已证实（本地 pin） |
| **Happy Agent** | `slopus/happy-agent` @ `8d78c58…`，README 明确 harness `antigravity` via ACP | MIT | 项目**存在且接 AGY**；"本工作引用过它"**未证实** | — | 存在性已证实 / 引用关系未证实 |
| **dsh-llm-antigravity** | 同名多库（`zhangzhangco` / `zsp1987` / `nachaloseo-blip` / `lgd970/…-acp-wsl`） | MIT | 概念同类；本工作引用哪一个**未证实** | — | 未证实具体对象 |

**两条重要负面情报**：
1. **OMP 已宣布 retiring Antigravity 集成**（维护者 2026-11-27 在 #19221/#19661/#20191 同一句回复："We're retiring the Antigravity integrations rather than fixing them further…"）。→ 只能当**冻结快照**读，不要跟 main 追（main 已多出 `acp.ts`）。
2. **OMP 的 `agent.md` 没有 identity/artifacts 原文**（175 B 纯 frontmatter）→ "复刻 AGY 原生提示词"必须从 AGY 二进制取证（本报告已做），不能在 OMP 里找。

---

## 6. 文件级设计（仅设计，未实施）

### 6.1 合并四模式

| 文件 | 动作 | 要点 |
|---|---|---|
| `agy2dsh/cordis.patch.yml` | 改 | 删 `preset-agy-dsh-*` 四行与冗余 `fs-observation-policy`；新增 `- id: preset-{standard,ptc,minimal,cordis}` 覆盖行（`config` 整表 = 上游 + 逐模式 delta），**不写 name/description**；保留/删除 legacy 行按 §2.5 选项 |
| `agy2dsh/test/preset-parity.test.mjs` | 新增 | 解析宿主 `dsh-web-app/presets/*.patch.yml` 与本 bundle patch：①上游每个 row id 必须存在；②除白名单 delta 外 config 深相等；③上游新增 row → fail（升级守卫）；④`tool-skill` ⟹ `skill-filesystem` |
| `agy2dsh/src/harness-groups.mjs` | 改 | 增加 canonical↔upstream id 映射与 `canonical: true`；`parsePresetId` 接受 `standard` 等但不把它们当"agy 托管"；legacy 描述符按 §2.5 决策 |
| `agy2dsh/src/dsh-plugin/llm-provider.mjs` | 改 | `presetId !== 'agy-dsh-standard'` → 描述符驱动（`optimizations.progressiveToolDisclosure`） |
| `agy2dsh/src/dsh-plugin/agent-factory.mjs` | 改（小） | 路由继续用 `group`；未注册/第三方 id 必须落到原生 factory（保留现状语义） |

### 6.2 identity / artifacts

| 文件 | 动作 | 要点 |
|---|---|---|
| `agy2dsh/src/dsh-native/agy-identity.mjs` | 新增 | pinned identity 常量（generic/coding 两支 + 来源 `agy 1.5.26`）、`withAgyIdentity()`（纯函数，带 4 条优先级）、`hasAgyIdentity()`、`stripAgyArtifactInstructions()` |
| `agy2dsh/src/dsh-plugin/llm-provider.mjs` | 改 | 在 `splitSystemAndConversation` 之后、`systemMeta()` 之前调用；只对 `provider === 'antigravity-acp'` |
| `agy2dsh/src/acp/artifact-watch.mjs` | 新增 | `fs.watch(brain/<cid>)` + 去抖 + 解析 `.metadata.json`；只读，不写 AGY 目录 |
| `agy2dsh/src/dsh-plugin/artifact-present.mjs` | 新增 | artifact → `present`/交付卡/文件引用（复用 DSH 服务，不新写 UI） |
| `agy2dsh/src/acp/plan-bridge.mjs` | 新增 | `exit_plan_mode` / `requestFeedback` → `userQuestions(plan-review)`；无通道 fail-closed |
| `agy2dsh/src/acp/agy-acp.mjs` / `agy-bridge-host.mjs` | 改 | `--add-dir brain/<cid>`；不要把 artifact 目录指引重复写进 system（AGY 自己会填） |

---

## 7. 兼容 / 验收矩阵

### 7.1 已证实 vs 提议

| # | 结论 | 状态 | 证据/备注 |
|---|---|---|---|
| 1 | patch 无法按内层 plugin id 合并，`config` 整表替换 | **已证实** | `dsh-app-boot/lib/index.js:7189,7227` |
| 2 | 同 `config.id` 重复 = 抛错，非 last-wins | **已证实** | `dsh-agent-preset-registry/lib/index.js:494` |
| 3 | 层序 bundle→profile→home→overlay，用户层胜 | **已证实** | `dsh-app-boot/lib/index.js:9723-9726` |
| 4 | 不写 `name` 才被 UI 认作内置模式 | **已证实** | `dsh-client-ui-agent-preset/lib/client.js:268` |
| 5 | agy 四份 roster 是"真子集+新增"；minimal 纯超集但丢 595 字符描述 | **已证实** | 程序比对 §2.3 |
| 6 | 旧 id 会话 resume 硬失败、无别名 | **已证实** | `dsh-api-session-controller/lib/index.js:303` |
| 7 | HMR 不监视 bundle 自身 patch → 必须重启 | **已证实** | `dsh-hmr/lib/index.js:851-854` |
| 8 | `fs-observation-policy` 上游默认 disabled（本行冗余） | **已证实** | `dsh-base/cordis.patch.yml:302-304` |
| 9 | 提示词总量/占比（16,294 / 7,137 / 2,536 / 2,228） | **已证实（静态计数）** | §3.3；token 为 `chars/4` 近似 |
| 10 | AGY identity 三支模板逐字 | **已证实** | 二进制 `strings`/`grep -a` |
| 11 | `<USER_REQUEST>` 由 AGY 包，DSH 不包 | **已证实**（transcript 计数 + 代码） | §4.3 |
| 12 | artifact = `brain/<cid>/<name>.md` + `.metadata.json` | **已证实**（318 会话枚举） | §4.1 |
| 13 | 计划审批今天无通路（非伪造） | **已证实** | §4.4/4.5 |
| 14 | DSH 自带 `plan-review` intent + 真实 UI 可复用 | **已证实** | `dsh-user-questions/lib/types/types.d.ts:19-29`；`dsh-plan-mode/README.md:61` |
| 15 | "合并回上游 id + 漂移守卫测试"可行 | **提议** | 依赖 §2.2 的整表重述 |
| 16 | provider 层 identity 注入 + 4 条优先级 | **提议** | 需实现并对 `systemPromptUpdate:'in-history'` 做差分回归 |
| 17 | `fs.watch(brain/<cid>)` → `present`/交付卡 | **提议** | 胶水必须新写；呈现路径需验证 `present` 的非模型触发方式 |
| 18 | `exit_plan_mode` → `userQuestions(plan-review)` | **提议** | AGY 侧 `exit_plan_mode` 在 ACP 里是否以 `tool_call` 出现**未验证** |
| 19 | 新的提示词分层预算（L0–L4） | **提议** | 阈值需在实现后由静态守卫校准 |

### 7.2 兼容矩阵

| 场景 | 合并后行为（设计） | 风险 |
|---|---|---|
| 既有 `agy-dsh-*` 会话 | 选项 A 可续；选项 B 报 `agent-preset/not-found` | **高**（用户数据可达性） |
| 现场 `rcm-dev-agent-bridge` 白名单 | 选项 A 不动；选项 B 必须同步改 `cordis.patch.yml:93-103` | 中 |
| 第三方预设 + AGY 模型 | 零改动：不套 progressive disclosure，不改 persona（默认 `respect`） | 低 |
| 第三方预设 + DeepSeek 模型 | 不受影响（identity 注入按 provider 短路） | 低 |
| 用户自定义 persona | 胜出（同域后注册 + 层序），或按 `appendOnUnknownPersona` 追加 | 低 |
| 上游 DSH 升级 | 漂移守卫测试失败 → 强制人工对齐（而不是静默丢功能） | 中（预期） |
| AGY 升级（identity 漂移） | pinned 字符串不变；测试锁定 "pinned = 1.5.26 取值" | 中（需定期复核） |
| `harness-dev-context` 默认挂载 | 现场已 disabled；合并后维持 | 低（429 相关，见 README:146） |

### 7.3 验收清单（分级，不需要真实模型）

1. **静态**：preset parity 测试、roster provider 断言、identity 字符串锁定、`<USER_REQUEST>` 不重复包装断言、常驻 chars 预算。
2. **协议**：`agy acp` 起进程只做 `initialize`/`session/new`（**不** `session/prompt`）→ 断言 `availableModes` 是否含 `plan`、`available_commands` 形态、`session/load` 的 artifact 目录参数。这一步不烧配额，但**本轮未做**。
3. **UI**：artifact 变化 → 交付卡出现；`exit_plan_mode` → 计划评审卡；拒绝路径 → 无自动批准。
4. **真机/远程**：`dsh-Go` / `ds-harness-remote` 选择器能看到 canonical 预设；旧会话按选项 A/B 表现。
5. **不做**：真实 AGY 模型调用、长 benchmark、安装。

---

## 8. 未验证 / 风险

**未验证（不要当事实用）**
1. AGY 1.5.26 ACP `initialize` 是否把 `plan` 放进 `availableModes` / mode 配置项（需一次真实握手，未做）。
2. AGY 是否发 `sessionUpdate: 'plan'`（二进制有片段，代码零处理）。
3. `exit_plan_mode` 在 ACP 里是否以 `tool_call` 出现（bridge agent `tools: []` 时可能被抑制）。
4. `requestFeedback=true` 的 artifact 在 CLI 侧是否真的弹审批/评论（TUI 串存在，触发条件未实测）。
5. `excludeDefaultComponents: true` 到底抑制了哪些组件（只有产品自述，无运行时抓取样本）。
6. `present` 能否由插件（非模型）触发以呈现 artifact；`open-in-app` / documentpreview 能否渲染任意本地 html。
7. `旧 remote 适配器` 当前是否 active（user bus 不可达）。
8. token 数是 `chars/4` 近似，未用 tokenizer 校核。
9. 上游 `dsh-llm-antigravity` 具体指哪一个 owner；Happy Agent 与本工作的引用关系。

**风险**
- **R1 会话可达性**：删 `agy-dsh-*` 会让旧会话不可 resume（硬失败）。→ 建议选项 A。
- **R2 静默丢功能**：整表重述天生会漂移；没有守卫测试就会再次出现 §2.3 那类"缺 plan/delegation/skills"。→ 漂移守卫是**必需项**而不是加分项。
- **R3 identity 双包**：provider 层注入若不做幂等与"已知默认句"精确匹配，会在第三方 persona 上造成"自称 Antigravity"的污染，或与用户给的 `<identity>` 重复。
- **R4 上游/配额**：Neon/AGY 配额已耗尽，本轮任何"效果更好"的判断都**没有实机证据**，只能靠静态覆盖度论证。

---

## 9. 本轮明确没做的事

未修改任何代码/配置/profile；未重启 `dsh web` 或任何服务；未执行 `dsh plugin` 变更；未发起 AGY/Neon 模型调用；未跑 benchmark；未写入 `~/.gemini`；未打印任何 token/密钥、未打印用户 transcript 正文或个人路径内容（AGY 数据只做结构与计数）。
