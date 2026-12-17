# agy2dsh 设置页前端重写 · 信息速查

本文件是给执行"重写插件设置页前端"的会话读的最小资料集。读完本文 + §1 列出的四个文件即可动手，无需读其它文档。

## 0. 目标与硬约束

- 目标：重写 DSH 插件 `agy2dsh` 的**插件设置页**（插件详情页里的配置表单）。
- 仓库：`/home/dev/rcm-workspaces/ws_cecee720e67547ed591b2129/checkout`，分支 `task/ws_cecee720e67547ed591b2129/dot-agy2dsh-work`，基线 HEAD `889cb21`。**不要推送**。
- 硬约束：设置页是浏览器直接加载的裸 JS 模块，**没有构建步骤、没有 JSX、不打包 React/CSS**。必须保持 `window.__ModuleLoader__.load({id:'agy2dsh',factory(require){...}})` 形状，React 只能 `require('react')`，UI 组件只能从 `@deepseek-ai/dsh-client-ui-primitives/client` 取。
- 模块是浏览器端代码：**不能 import node 内置模块、不能读写文件**；一切宿主读写走已有的 form / remote / HTTP 接口（见 §3）。

## 1. 只读这几个文件

| 文件 | 读什么 |
|---|---|
| `src/webui/client.js`（91 行，全文） | 现状实现；第 5 行 `ns`/`slot`，第 67 行 `SettingsForm`，第 88 行 `face`，第 89 行注册 |
| `src/webui/schema.mjs` | **可编辑配置键白名单与默认值**（表单只能动这些 key） |
| `src/webui/host-actions.mjs` 前 60 行 | 宿主动作 HTTP 契约（install/update/login），不要在浏览器里重写逻辑 |
| `test/webui-settings.test.mjs`、`test/webui-host-actions.test.mjs` | **行为契约**：改写前端必须同步改这两个测试，否则测试语义失效 |

参考（按需查，不要通读）：`/home/dev/.local/lib/dsh-runtimes/0.3.0-rc.1/app/node_modules/@deepseek-ai/dsh-client-ui-primitives/README.md` 第 77–78 行（`SettingsForm` / `SettingsFormModel` 职责），以及同目录 `dsh-client-ui-plugin-manager/`。ABI 有疑问时加载 `dsh-doc` skill，不要猜。

**不需要读**：`docs/` 其它文件、`PROJECT.md`、`README.md`、`delivery/`、`src/acp/*`、`src/dsh-native/*`。

## 2. 模块形状（不可变部分）

```js
window.__ModuleLoader__.load({id:'agy2dsh',factory(require){
  const R=require('react'), h=R.createElement
  const {SettingsForm,Switch,Button,Menu}=require('@deepseek-ai/dsh-client-ui-primitives/client')
  // ...
  return {inject:['slots','locale','configForms','remote','remote.models','remote.settings'],
    apply(ctx){ /* ctx.effect(...) 注册，返回 dispose */ }}
}})
```

`package.json` 的 `dsh.client` 决定可用服务与 external：

```json
"client": {"platform":"web",
  "inject":["@deepseek-ai/dsh-client-locale","@deepseek-ai/dsh-client-ui-settings",
            "@deepseek-ai/dsh-client-ui-plugin-manager","@deepseek-ai/dsh-api-remotes",
            "@deepseek-ai/dsh-client-ui-primitives"],
  "external":["react","@deepseek-ai/dsh-client-ui-primitives/client"]}
```

## 3. 页面挂载与数据接口（现状契约）

- 槽位名固定 `plugins.bundle.config`，`key:'agy2dsh'`，`locale:'settings.agy2dsh'`。
- **只在被服务时注册**：

  ```js
  ctx.effect(()=>ctx.configForms.whileServed(['agy2dsh'],()=>ctx.slots.inject(slot,()=>
    ctx.slots.register({name:slot,key:'agy2dsh',locale:ns,inject:()=>face},Page))),'agy2dsh settings')
  ```

- `face`（`inject()` 的返回值，作为 props 传给 `Page`）：
  - `form = ctx.configForms.get('agy2dsh')` — `form.getSnapshot()` 返回 `{status:'ready', value, base, writable, revision}`；`form.subscribe(fn)`；`form.mutate(ops, revision)` 返回 boolean（`false` 表示被并发改过）。
  - `query()` — `ctx.remote.models.catalog()`，返回 `{ok, value:{groups:[{id,name,models:[{id,name}]}]}}`。
  - `watch(fn)` — 返回 disposer 数组；监听 `llm/adapters-updated`、`llm/models-updated`、`connection/reset`。
  - `openDocument()` — `ctx.remote.settings.openSettingsDocument()`，返回 `{ok}`。
  - `hostAction(action)` — `POST /api/agy2dsh.host-actions`，头 `Content-Type: application/json` + `X-Agy2dsh-Action: 1`，body `{action}`，返回 `{ok, ...}` 或 `{ok:false, code}`。
  - `t(key)` — locale 注入的取词函数；`ns='settings.agy2dsh'`，`ctx.locale.register(ns,{en,zh})`，**en/zh 两份都必须补齐**，缺键会直接显示原始 key。
- 保存语义：本地暂存 draft（`{revision, ops}`），只在点保存时一次提交
  `[{op:'set',path:['a','b'],value}, {op:'unset',path:[...]}]`，并带快照 `revision`。
  `dirty = !!draft`；`writable=false` 表示只读部署（显示"部署为只读"，禁用控件）。

## 4. 表单能改的键（来自 `src/webui/schema.mjs`，全部为 volatile 叶子）

| 键 | 类型 / 默认 | 说明 |
|---|---|---|
| `enhancements.useStockDshMode` | boolean，`true` | 默认保持原版 DSH 行为；关闭后进入自定义模式才启用 AGY 专属增强（如 Pi 批量编辑与 Standard 渐进披露） |
| `defaultPreset` | string，`agy-native` | 适配器回退模式 |
| `acp.mcpChannelMode` | `auto`\|`unified`\|`dual`，`auto` | MCP 通道 |
| `acp.standardAutoDefer` | boolean，`true` | Standard 渐进披露（`useStockDshMode: false` 时生效） |
| `prompt.identity.enabled` | boolean，`true` | AGY 默认身份 |
| `enhancements.fileEditBackend` | `pi`\|`stock`\|`external`，`pi` | 文件编辑后端（`useStockDshMode: false` 时生效） |
| `compactor.summarizationProvider` + `.summarizationModel` | string | **成对提交**，取值来自模型目录的"模型组 / 模型"，不写死模型名 |
| `compactor.summarizationScope` | `agy-native`\|`all`，`agy-native` | 摘要模型作用域（仅 AGY Native 或全部使用 AGY 的模式） |
| `compactor.fallbackEnabled` | boolean，`true` | 关闭时保留并禁用回退模型选择器，停止回退请求 |
| `compactor.fallbackProvider` + `.fallbackModel` | string，空=自动 | AGY 整段文本重放预算拒收摘要历史时使用。空值表示用宿主默认模型（`agentDefaultModel`），选项里**不列** `antigravity-acp` 的模型 |
| `compactor.interceptNativeAutoCheckpoint` | boolean，`false` | 默认关闭（低风险原版优先）；开启后启用可选 `dsh-guarded` 硬阻断副本并置灰下方触发策略 |
| `compactor.nativeCheckpointPolicy` | `ask`\|`dsh-recompact`\|`keep-agy`，`ask` | 原版模式下漏网触发 AGY 原生自动检查点时的处理策略；`ask` 复用 DSH 原生审批窗口固定二选一，无交互前端自动回退 `dsh-recompact` |

禁止新增可写键：可执行路径、shell 参数、token 目录、沙箱路径都属于宿主 bootstrap 配置，不能出现在表单里。

## 5. 显示层映射（易错）

- 回退模式显示值需归一化：`agy-optimized-e2` → `agy-optimized-preview`；`agy-dsh-standard|ptc|minimal|cordis` → 去掉前缀。
- 六个模式标签：`DSH Standard`、`PTC`、`Minimal`、`Creator`、`AGY Native`、`AGY Optimized`；首位是"继承"（`id:''` → 提交 `unset`）。
- 插件详情里的设置页位于很长的 README **下方**，需要滚动才可见（不是缺失、不是 404）。

## 6. 验证（都要跑）

```bash
cd /home/dev/rcm-workspaces/ws_cecee720e67547ed591b2129/checkout
node --test test/webui-settings.test.mjs test/webui-host-actions.test.mjs   # 必过
npm test                                                                     # 全量
npm pack --dry-run                                                           # 确认 client.js 在包内
```

GUI 侧证据（顺序固定，不要自创探测）：

1. 从 `/` 的 `__DSH_BOOT__.entries` 里确认含 `agy2dsh`；
2. 用页面 HTML 里给出的 `rev` 拼批次 URL `GET /plugins/??agy2dsh/client.js&rev=<rev>`，应 200 且含 `__ModuleLoader__.load`；
3. 浏览器 console 里 `document.querySelector('[data-plugin-config]')` 为真，且能读到表单字段。

**坑**：手工拼 `rev` 或猜 URL 形态会得到 404，这不代表页面缺失；上一轮曾因此误判，已在提交 `889cb21` 更正。

## 7. 边界

- 只改 `src/webui/client.js`（必要时连同 `src/webui/schema.mjs`、`src/webui/host-actions.mjs` 与对应测试），不要动 ACP 协议、preset 定义、`cordis.patch.yml`。
- 文件改动范围限当前工作区（`workspace-write`）；不要重启任何常驻服务，不要碰生产 dev-sg / dj-pc。
- 交付物形态是 `npm pack` 出的 tarball（如 `delivery/agy2dsh-0.2.1.tgz`，不要提交进 Git），重建后需更新 SHA-256。
