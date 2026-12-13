# 发布清单

适用于从 `29635b7` 收尾的开发分支。按[兼容矩阵](compatibility.md)限定发布声明。每次更换包、宿主或 CLI 版本后重新检查对应项目。

## 候选包

- [ ] 记录 Git 提交、包版本、系统和架构、Node、DSH、pnpm、AGY 版本。当前包仍为 `0.2.0`。正式发版前确认目标仓库的可用版本号和变更说明。
- [ ] 使用目标安装的 `@deepseek-ai/dsh-web-app` 运行 `node scripts/generate-presets.mjs <包目录> --check`，核对四个预设、上游工具、压缩和权限配置。不要用版本豁免代替验收。
- [ ] 在独立空白用户目录，设置 `AGY2DSH_DSH_DIR` 指向包含 `node_modules/@deepseek-ai/dsh` 的父目录（目标 `0.3.0-rc.1`），设 `AGY_BIN` 为不存在的测试路径，`AGY2DSH_DISABLE_LIVE_PROBE=1`。运行 `npm test`，逐条记录失败和跳过。现有 Web 测试会短暂启动回环进程。Linux 运维脚本和 POSIX 文件权限测试不作为 Windows 验收依据。
- [ ] `git diff --check`、`npm pack --dry-run --json` 和实际打包。检查包中有入口、补丁、客户端、语言包、脚本、使用文档和许可声明，排除本机状态、测试数据及构建产物。
- [ ] 按[安装指引](install.md)在一次性 Web profile 安装旧包、换新包、移除和重装。验证实际加载的代码、四个原生预设、两个 AGY 预设、旧 ID 和第三方扩展。验证卸载去掉注册并保留会话状态。正式版本号确定后再测跨版本升级和回退。

## 运行边界

- [ ] 开启编码工具后目录有六个正式项，关闭后符合上游规则。历史四个 `agy-dsh-*` 及 E2 可恢复，不重新出现在新建目录。RCM 独立核对，不由插件写配置。
- [ ] 检查 Pi 批量编辑、Minimal 原生行为、第三方 edit 互斥、Standard 延迟工具、显式披露、第三方预设及压缩器、失败后无重复摘要、分支恢复和图片回放。
- [ ] 在声明支持的平台检查 `initialize`、stdio 退出、MCP、附件读回和含空格路径。若要声明新版 AGY 登录后可用，需另行在获准的测试账户验证 `session/new`、工具刷新、恢复、取消和附件。空白目录收到 `agy-auth-required` 仅记录为认证边界。
- [ ] Windows Optimized 在默认 `workspace-write` 下验证 `pwsh` 读写、退出码、输出和取消。dj-pc 仅有 Windows PowerShell 5.1，尚无 PowerShell 7 实测；不再以 MSYS2、Git Bash 或 `bash.exe` 作为验收条件。保留非 Linux 外部隔离限制。
- [ ] Desktop 升级须在交互桌面、确认无在途任务后由用户执行；本轮安装包已核验但未安装，独立 profile 和 GUI 仍未验。若要扩大支持声明，补 [Desktop 独立 profile 和 GUI](compatibility.md#windows-desktop)、macOS、Termux、Go Local/PRoot 和 Go Remote 真机验收。参照 [Local](research/dsh-go-local.md) 和 [Remote](research/dsh-go-remote.md) 的各自清单。
- [ ] 发布前由维护者确认版本、回退包和发布范围。测试通过不触发部署、推送、合并或发布。
