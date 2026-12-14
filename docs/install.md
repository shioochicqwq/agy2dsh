# 安装、升级与卸载

在**运行 DSH 的宿主**操作。DSH Go Remote 使用远端宿主，Go Local 使用应用自己的 Ubuntu/PRoot。浏览器、Android 共享存储和独立 Termux 环境不会替这些宿主加载插件。先查[兼容矩阵](compatibility.md)。

## 1. 确认目标

在同一用户、同一 `DSH_HOME`、同一发行版和同一 profile 下完成整个过程。下文以 npm CLI 的 `web` 为例。Desktop 使用其插件管理器或随应用提供的命令管理已初始化的 `desktop`，普通 npm CLI 不管理该保留名称。不要直接改应用安装目录。

```sh
dsh --version
node -v
pnpm --version
node -e "const db=new (require('node:sqlite').DatabaseSync)(':memory:'); console.log(db.prepare('select 1').get()); db.close()"
agy --version
```

- `agy2dsh@0.2.2` 只面向 DSH `0.3.0-rc.2`。Node 范围与宿主一致，`^24.22.3 || >=26.13.1`。包无额外 npm 运行时依赖，主机提供 Cordis、DSH 服务和 `node:sqlite`。CLI 将插件操作交给 pnpm，Linux 回归使用 `12.29.0`。
- AGY 用宿主可执行文件。可设置 `acp.executable` 或 `AGY_BIN` 为绝对路径，兼容 `PI_AGY_PATH`。含空格路径作为单个参数传递，配置值中不要再嵌入 shell 引号或参数。Windows 指向真实 `agy.exe`，不要指向脚本。服务和图形应用的 PATH 可能与终端不同。
- 自动查找依次检查 PATH、用户的 `.local/bin`、Windows 的 `%LOCALAPPDATA%\agy\bin\agy.exe` 和 `$DSH_HOME/agy2dsh/bin`。未配置 `DSH_HOME` 时，CLI 默认使用用户主目录下的 `.dsh`。不要混用不同 ABI 的受管目录。
- 没有 AGY 时，可从源码目录显式执行 `node bin/agy2dsh.mjs install-agy`。它按平台查询 Google manifest、核对下载域名和 SHA-512。压缩包需要系统 `tar`，Windows x64 本次为直接下载的 exe。受管安装跟随上游版本，`--force` 刷新检查，不固定版本，也不替换 PATH 中的程序。需要固定版本时显式配置已验证的可执行文件。
- AGY 登录由宿主用户用官方终端流程完成。`check` 和 `auth status` 会读取本机登录状态。只需无凭据预检时使用上面的版本检查。Web 管理动作默认关闭，详见[管理边界](host-actions.md)。

### Windows 上的 AGY Optimized

仅 `agy-optimized-preview` 跟随宿主的 shell 选择。插件读取 DSH 公开的 `ctx.shell.program`（`{ dialect, executable }`），据此决定工具名、提示词和执行器；宿主挂载 `dsh-pwsh-sandbox` 时用 `pwsh`，挂载 bash 时保持原有 Bash 路径。DSH 原生四个编码预设、AGY Native 和冻结 E2 不变。

1. 在启动 DSH 的同一环境确认 PowerShell 可用：`Get-Command pwsh.exe -All` 优先返回 PowerShell 7；没有 7 时，上游执行器按自身次序回退到 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`（Windows PowerShell 5.1）。dj-pc 实测只有 5.1，插件不做替换或安装。
2. 可执行文件优先采用宿主 `ctx.shell.program.executable`；需要显式覆盖时设置 `AGY2DSH_PWSH` 为绝对路径。两者都没有时由 DSH 的 `resolvePwshPath` 选择。插件不写系统环境变量、不安装程序。
3. 每次调用都是新的 PowerShell 进程（`-NoLogo -NoProfile -NonInteractive -Command`），从会话工作区启动，路径使用原生 Windows 形式，环境变量用 `$env:NAME`。`workspace-write` 经过 DSH 的 Windows ACL 执行器；`read-only` 在插件层拒绝执行；`danger-full-access` 无进程写隔离，插件不会自动切换。超时、取消、输出上限和后台任务沿用 DSH 执行器。Windows PowerShell 5.1 读取无 BOM 的 UTF-8 文件仍需显式 `-Encoding utf8`，输出编码由执行器固定为 UTF-8。

### Desktop 前置检查

核对应用内置的 DSH 和 Node 版本，系统 npm CLI 的版本独立。仅在应用内置 DSH 为 `0.3.0-rc.2` 时测试本包。先在可交互桌面初始化独立测试 profile。若使用随应用提供的 `dsh.cmd plugin --profile desktop`，按其提示完全退出应用后再操作，始终使用同一测试 `DSH_HOME`。旧版 Desktop 的实测记录见[兼容矩阵](compatibility.md#windows-desktop)。下文 Web 命令仅用于 Web。

## 2. 安装与核对

从源码根目录打包，或直接使用已取得的候选包。以下示例使用 `npm pack` 的默认文件名。若收到的是 `agy2dsh.tgz`，直接使用该文件的绝对路径。

```sh
npm pack
dsh plugin --profile web add "/absolute/path/agy2dsh-0.2.2.tgz"
dsh --profile web --dump-config
```

Windows PowerShell 使用原生 npm 启动器并传入完整路径。若当前终端没有 `dsh.cmd`，先确认实际 npm 全局安装位置。

```powershell
npm.cmd pack
$pkg = (Resolve-Path .\agy2dsh-0.2.2.tgz).Path
& "$env:APPDATA\npm\dsh.cmd" plugin --profile web add $pkg
& "$env:APPDATA\npm\dsh.cmd" --profile web --dump-config
```

`--dump-config` 只检查组合，输出可能含本机配置，请勿公开粘贴。确认 `agy2dsh/agent-factory`、`agy2dsh/llm-provider` 和四个 `preset-*` 行都存在。出现 `preset-standard not found` 等告警时核对 profile 是否含上游 Web bundle、加载顺序是否正确、是否被用户层覆盖。不要以 `add` 退出码判定六模式可用。

首次使用按宿主正常流程启动。已运行的宿主在维护窗口重新加载，bundle 自带的 patch 变化需要重新组合，不能依赖配置热更新。开启编码工具后检查六个正式选项，第三方预设可额外出现。DSH 原生预设需在模型选择器选择 `antigravity-acp`。插件的 `defaultPreset: agy-native` 不会覆盖 DSH 全局选择。

## 3. 升级、回退和卸载

1. 保留上一个包、profile 依赖清单和锁文件、用户 patch 以及会话状态的备份。确认前后使用同一 pnpm store。若出现 `ERR_PNPM_UNEXPECTED_STORE`，先核对用户、HOME、XDG 路径和 `pnpm store path`，不要删除现有 store。
2. 用 `dsh plugin --profile web add "<新包绝对路径>"` 更新。检查实际安装内容，避免缓存复用。重新组合后核对目录、旧 ID 恢复、第三方工具和压缩器。回退到 DSH `0.3.0-rc.1` 时同时恢复 `agy2dsh@0.2.1` 及其配置。旧会话仍需其原始预设和状态。
3. 卸载前把新会话默认值改回可用的原生预设和模型，核对自定义 patch 对插件的引用。执行 `dsh plugin --profile web remove agy2dsh`，重新组合后确认不再加载适配器。已卸载时无法保证依赖它的会话可运行。
4. 卸载不会删除 `$DSH_HOME/agy2dsh` 下的状态和受管版本，也不会替用户清理 AGY 目录。若用过桥接或 Optimized，核对 `acp.geminiDir`（默认 `~/.gemini`）下的 `config/agents/agy2dsh-*` 和 `mcp_config.json` 中本插件生成的条目。仅在确认无需恢复且已有备份时按归属清理。保留其他 MCP 服务、原生会话和登录数据，切勿整目录删除。

保存过设置后，卸载可能在用户 patch 中留下 `agy2dsh` 行，组合时提示 `entry "agy2dsh" not found`。先核对插件注册已移除、原生预设已还原。若不再使用该插件，备份用户 patch 后仅清理对应行。
