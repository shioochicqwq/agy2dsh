# DSH 0.3.0-rc.1 交付记录（agy2dsh 0.2.1）

本文件记录 `agy2dsh@0.2.1` 候选包的目标宿主、安装/回滚步骤和已验证范围。包内容与所列提交一致；SHA-256 记录在交付目录的 `agy2dsh-0.2.1.tgz.sha256`，不写入包内以免自引用。

## 适用宿主

- DSH **`0.3.0-rc.1`**（npm `next`；截至记录时没有 `0.3.0` 正式版）。`engines.dsh` 与可选 peer 都是精确版本，不兼容 `0.2.3-alpha.3`。
- Node `^24.22.3 || >=26.13.1`，Web profile（`dsh plugin --profile web`）。
- Desktop 仅在应用自身升级到 `0.3.0-rc.1` 后适用；其安装与 GUI 验收仍独立待办。
- 0.2.3-alpha.3 宿主继续使用旧包 `agy2dsh@0.2.0`，不要混装。

## 安装

```sh
dsh --version        # 必须为 0.3.0-rc.1
dsh plugin --profile web add "/absolute/path/agy2dsh-0.2.1.tgz"
dsh --profile web --dump-config
```

Windows 使用同一 profile 的 `dsh.cmd`。安装后应看到 `agy2dsh/agent-factory`、`agy2dsh/llm-provider`、`preset-standard`、`preset-ptc`、`preset-minimal`、`preset-cordis`、`preset-chat`、`preset-agy-native`、`preset-agy-optimized-preview`，以及历史兼容行 `agy-dsh-*` 和 `agy-optimized-e2`。`chat` 是上游预设，本插件不接管。

插件安装在 profile 内，不带自己的 `node_modules`；`peerDependencies` 为可选的精确 `0.3.0-rc.1`，运行期从宿主解析到同一份 SDK。安装后确认 profile 下没有第二份 `@deepseek-ai/dsh`。

## 回滚

1. 回滚宿主到 `0.2.3-alpha.3` 时，同时回滚插件：`dsh plugin --profile web add "/absolute/path/agy2dsh-0.2.0.tgz"`。
2. 只回滚插件而不回滚宿主没有意义：0.2.0 的 `engines.dsh` 不接受 `0.3.0-rc.1`。
3. 回滚前保留 profile 的 `package.json`、锁文件和 `cordis.patch.yml`；不要删除现有 `DSH_HOME`。

## 配置与会话迁移边界

- 预设 ID、设置命名空间 `agy2dsh`、`$DSH_HOME/agy2dsh` 状态布局和旧会话恢复行保持原样；升级不需要改用户 patch。
- 上游 `0.3.0-rc.1` 新增的 `chat` 预设与 `models/catalog` 由宿主负责，本插件不改写。
- 不自动导入旧 remote 私有库或 AGY 原生 SQLite 历史；旧 native 会话仍按其记录的状态文件恢复。
- 不涉及认证、凭证、配额、网络拦截或二进制改动。

## 验证记录

| 项目 | 方式 | 结果 |
|---|---|---|
| 包内容与提交一致 | 解包后与 `git archive` 逐文件比较 | 一致（仅 `files` 白名单差异） |
| 真实安装 | 独立 `DSH_HOME` + 独立 pnpm store，`dsh plugin add` 交付 tarball | 安装为 `agy2dsh@0.2.1` |
| 组合加载 | 同一 profile `--dump-config` | factory、provider、四个编码预设、`chat`、AGY Native、Optimized 与历史行齐全 |
| 启动 | 同一 profile 启动 `dsh web --no-open` | 输出启动地址，无加载错误 |
| SDK 同版 | 检查 profile 依赖树与宿主清单 | 宿主 `0.3.0-rc.1`，profile 内无第二份 `@deepseek-ai/dsh` |
| Linux 回归 | 隔离 HOME/`DSH_HOME` 全量测试（交付提交） | 121 项：119 通过、0 失败、2 项本机 AGY 认证探测跳过 |
| Windows 回归 | dj-pc 8 个测试文件，PowerShell 作父进程（`800e60f`；0.2.1 仅版本字符串变化，未重跑） | 64 项：64 通过、0 失败、0 跳过 |
| 默认权限 | Windows `workspace-write` 下 `pwsh` 读写、退出码、取消、后台任务（同上提交） | 通过；`read-only` 拒绝执行 |
| 会话恢复/压缩/权限 | 既有 Web 集成与 Cordis 生态测试 | 通过（见 `test/dsh-plugin-integration.test.mjs`、`test/dsh-ecosystem-compat.test.mjs`） |

## 仍未验收

- Desktop 安装、六模式 GUI、设置页、模型目录、普通工具、卸载与回退（需交互桌面）。
- 登录后的真实模型推理、AGY Native 长任务与工具执行。
- macOS、Android、DSH Go Local/Remote 真机。
- 生产切换、`dev-sg` 部署与 RCM 发布不在本包范围内。
