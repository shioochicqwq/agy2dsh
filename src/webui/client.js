// Official DSH browser module ABI (0.3.0-rc.2). No bundled React, CSS or renderer.
window.__ModuleLoader__.load({
  id: 'agy2dsh',
  factory(require) {
    const R = require('react')
    const h = R.createElement
    const {
      SettingsForm,
      Switch,
      Button,
      Menu,
      Tooltip,
      IconChevronDownOutlineRegular,
      IconWarningOutlineRegular,
      IconRefreshOutlineRegular,
    } = require('@deepseek-ai/dsh-client-ui-primitives/client')

    const ns = 'settings.agy2dsh'
    const slot = 'plugins.bundle.config'

    const en = {
      sectionAdapter: 'Adapter',
      sectionCompactor: 'Compactor',
      sectionImport: 'Import native AGY sessions',
      sectionHost: 'Host CLI',
      mode: 'Adapter fallback preset',
      modeHelp: 'Fallback preset used when a session does not explicitly select one.',
      channel: 'MCP channel',
      channelHelp: 'Applies to new ACP hosts. auto selects automatically; unified or dual forces a mode.',
      stockDshMode: 'Use stock DSH mode',
      stockDshModeHelp: 'Keep stock DSH behavior for all sessions by default. Turn off for Custom Mode to enable AGY-only enhancements (such as Pi batch edit and Standard progressive disclosure); non-AGY sessions always remain stock DSH.',
      piEdit: 'File edit backend',
      piEditHelp: 'Applies to AGY sessions when stock DSH mode is off. External leaves edit to another plugin while keeping stock apply_patch (reload required for external).',
      pi: 'Pi batch edit',
      stock: 'Stock DSH edit',
      external: 'Third-party edit',
      disclosure: 'Standard progressive disclosure',
      disclosureHelp: 'Defers tool definitions on demand for AGY sessions in Standard mode when stock DSH mode is off. Applies on the next invocation.',
      identity: 'Antigravity default identity',
      provider: 'Summary model',
      summaryScope: 'Summary model scope',
      summaryScopeHelp: 'Choose whether the summary model applies only to AGY Native or to all modes (Standard, PTC, Minimal, Creator, and AGY Native).',
      summaryScopeAgyNative: 'AGY Native only',
      summaryScopeAll: 'All modes',
      fallbackEnabled: 'Enable compaction fallback',
      fallbackEnabledHelp: 'If the full history exceeds the AGY replay limit, another model can summarize it. Turning this off keeps your selection and stops fallback requests.',
      fallback: 'Compaction fallback model',
      fallbackAuto: 'Host default model',
      fallbackHelp: 'If AGY rejects the full selection before output because it cannot fit, this model receives it for summarization. The host default must be outside AGY.',
      nativeCheckpoint: 'Hard-block AGY auto-checkpoints (dsh-guarded)',
      nativeCheckpointHelp: 'Off by default (low-risk original-first): uses the unmodified original AGY binary with headroom and official hooks so DSH compacts first without binary patches. Turn on for the optional dsh-guarded binary copy in new sessions.',
      nativeCheckpointPolicy: 'When AGY auto-checkpoint triggers',
      nativeCheckpointPolicyHelp: 'Applies in original AGY mode (when hard-block is off). Choose to ask in DSH’s native prompt, automatically re-compact with DSH, or keep AGY’s checkpoint and align the boundary. Non-interactive runs automatically fall back to DSH re-compaction.',
      nativeCheckpointPolicyAsk: 'Ask via DSH prompt (default)',
      nativeCheckpointPolicyDshRecompact: 'Re-compact with DSH',
      nativeCheckpointPolicyKeepAgy: 'Keep AGY checkpoint',
      inherit: 'Inherit',
      save: 'Save',
      saving: 'Saving…',
      readOnly: 'Read-only deployment',
      unavailable: 'Plugin unavailable',
      saveFailed: 'Settings changed or could not be saved. Reopen before retrying.',
      catalogError: 'Model catalog unavailable.',
      retry: 'Retry',
      hostHelp: 'Shows local CLI diagnostics. Management actions appear only when enabled by the host.',
      cliVersion: 'CLI version',
      versionUnknown: 'Version not probed',
      missing: 'Not installed',
      runtimeLabel: 'AGY working copy',
      'runtime.ready': 'Ready',
      'runtime.pending': 'Preparing',
      'runtime.missing': 'CLI missing',
      'runtime.error': 'Preparation failed',
      authLabel: 'Google login',
      catalogLabel: 'ACP model discovery',
      'catalog.idle': 'Not probed',
      'catalog.probing': 'Probing…',
      'catalog.live': 'Models listed by ACP',
      'catalog.fallback': 'Unverified fallback',
      contextLabel: 'Context windows',
      measured: 'Observed',
      estimated: 'Estimated',
      lastCall: 'Last AGY model call',
      'model.unknown': 'Unknown',
      'model.success': 'Succeeded',
      'model.auth': 'Sign-in required',
      'model.denied': 'Access denied',
      'model.quota': 'Quota exhausted',
      'model.rate-limit': 'Rate limited',
      'model.quota-or-rate-limit': 'Quota or rate limit',
      'model.disabled': 'Discovery disabled',
      'model.missing': 'CLI missing',
      'model.runtime': 'Working copy unavailable',
      'model.incompatible': 'Incompatible ACP server',
      'model.empty': 'No models returned',
      'model.failed': 'Failed',
      mcpLabel: 'Expected MCP channel',
      document: 'Host configuration',
      openDocument: 'Open',
      openDocumentError: 'Could not open configuration file.',
      refresh: 'Refresh',
      hostUnavailable: 'Host diagnostics unavailable.',
      install: 'Install managed CLI',
      update: 'Update managed CLI',
      login: 'Sign in via host terminal',
      confirm: 'Confirm',
      cancel: 'Cancel',
      running: 'Running host action…',
      hostError: 'Host action failed',
      'auth.authenticated': 'Signed in (cached)',
      'auth.unauthenticated': 'Not signed in',
      'auth.expired': 'Expired',
      'auth.invalid': 'Unavailable',
      'auth.unknown': 'Unknown',
      importHelp: 'Reads local Antigravity CLI conversations read-only and adopts an isolated SQLite copy into a new DSH session without modifying the original database.',
      importPreset: 'Target preset',
      importPresetHelp: 'AGY Native preserves the native SQLite context and resumes via session/load. DSH modes project readable conversation and tool summaries for DSH prompts and MCP tools.',
      importScan: 'Scan sessions',
      importScanning: 'Scanning…',
      importHint: 'Click Scan sessions to discover native AGY conversations on this host.',
      importEmpty: 'No importable native AGY conversations found.',
      importButton: 'Import',
      importImporting: 'Importing…',
      importImported: 'Imported',
      importSteps: 'steps',
      importCheckpoint: 'checkpoint',
      importSuccess: 'Imported into DSH session',
      importError: 'Native session import failed',
    }

    const zh = {
      sectionAdapter: '适配器',
      sectionCompactor: '压缩器',
      sectionImport: '导入原生 AGY 会话',
      sectionHost: '宿主 CLI',
      mode: '适配器回退模式',
      modeHelp: '会话未显式指定预设时使用的默认回退模式。',
      channel: 'MCP 通道',
      channelHelp: '在新 ACP 宿主生效。auto 自动匹配，unified 或 dual 强制指定通道模式。',
      stockDshMode: '使用原版 DSH 模式',
      stockDshModeHelp: '默认所有会话保持原版 DSH 行为。关闭后进入定制模式，仅对 AGY 会话启用 Pi 批量编辑与 Standard 渐进披露等定制优化；非 AGY 会话始终保持原版 DSH。',
      piEdit: '文件编辑后端',
      piEditHelp: '关闭「使用原版 DSH 模式」后仅对 AGY 会话生效。选择第三方时本插件不注册 edit，原生 apply_patch 仍保留（第三方需重载生效）。',
      pi: 'Pi 批量编辑',
      stock: 'DSH 原生 edit',
      external: '第三方 edit',
      disclosure: 'Standard 渐进披露',
      disclosureHelp: '关闭「使用原版 DSH 模式」后，在 Standard 模式的 AGY 会话中按需延迟披露工具定义，下次调用生效。',
      identity: 'Antigravity 默认身份',
      provider: '压缩模型',
      summaryScope: '压缩模型生效范围',
      summaryScopeHelp: '选择压缩模型仅对 AGY Native 生效，还是对所有模式（Standard、PTC、Minimal、Creator 与 AGY Native）生效。',
      summaryScopeAgyNative: '仅 AGY Native',
      summaryScopeAll: '所有模式',
      fallbackEnabled: '启用压缩回退',
      fallbackEnabledHelp: '整段历史超过 AGY 重放上限时，可由其他模型生成摘要。关闭后保留已选模型，不再发送回退请求。',
      fallback: '压缩回退模型',
      fallbackAuto: '宿主默认模型',
      fallbackHelp: 'AGY 确认无法容纳完整选区且尚未生成内容时，才会将该选区交给此模型摘要。宿主默认模型为 AGY 时无法回退。',
      nativeCheckpoint: '强制硬阻断 AGY 自动检查点（dsh-guarded）',
      nativeCheckpointHelp: '默认关闭（推荐，低风险原版优先）：使用未修改的原版 AGY 二进制，通过安全余量与官方钩子让 DSH 优先压缩。开启后在新会话中启用可选的 dsh-guarded 副本硬阻断 AGY 自动检查点。',
      nativeCheckpointPolicy: 'AGY 原生检查点触发策略',
      nativeCheckpointPolicyHelp: '在原版 AGY 模式下（未开启硬阻断时）生效。可选择通过 DSH 原生窗口询问、自动使用 DSH 重新压缩，或沿用本次 AGY 检查点并同步对齐边界；无人值守/非交互会话在“弹窗询问”下会自动回退为 DSH 重新压缩。',
      nativeCheckpointPolicyAsk: '弹窗询问（默认）',
      nativeCheckpointPolicyDshRecompact: '使用 DSH 重新压缩',
      nativeCheckpointPolicyKeepAgy: '沿用本次 AGY 检查点',
      inherit: '继承',
      save: '保存',
      saving: '保存中…',
      readOnly: '部署为只读',
      unavailable: '插件不可用',
      saveFailed: '设置已变更或保存失败，请重新打开。',
      catalogError: '无法读取模型目录。',
      retry: '重试',
      hostHelp: '显示本机 CLI 诊断状态；安装、更新与登录操作仅在宿主启用后显示。',
      cliVersion: 'CLI 版本',
      versionUnknown: '尚未探测版本',
      missing: '未安装',
      runtimeLabel: 'AGY 运行副本',
      'runtime.ready': '就绪',
      'runtime.pending': '正在准备',
      'runtime.missing': '缺少 CLI',
      'runtime.error': '准备失败',
      authLabel: 'Google 登录',
      catalogLabel: 'ACP 模型探测',
      'catalog.idle': '尚未探测',
      'catalog.probing': '正在探测…',
      'catalog.live': 'ACP 已列出模型',
      'catalog.fallback': '备用目录（未验证）',
      contextLabel: '上下文窗口',
      measured: '已观测',
      estimated: '估计',
      lastCall: '最近一次 AGY 模型调用',
      'model.unknown': '未知',
      'model.success': '成功',
      'model.auth': '需要登录',
      'model.denied': '无访问权限',
      'model.quota': '配额耗尽',
      'model.rate-limit': '请求频率受限',
      'model.quota-or-rate-limit': '配额或频率受限',
      'model.disabled': '探测已禁用',
      'model.missing': '缺少 CLI',
      'model.runtime': '运行副本不可用',
      'model.incompatible': 'ACP 服务版本不兼容',
      'model.empty': '未返回模型',
      'model.failed': '失败',
      mcpLabel: '预计 MCP 通道',
      document: '宿主配置文件',
      openDocument: '打开',
      openDocumentError: '无法打开配置文件。',
      refresh: '刷新',
      hostUnavailable: '无法读取宿主诊断信息。',
      install: '安装托管 CLI',
      update: '更新托管 CLI',
      login: '在宿主终端登录',
      confirm: '确认',
      cancel: '取消',
      running: '正在执行宿主操作…',
      hostError: '宿主操作失败',
      'auth.authenticated': '已登录（本机缓存）',
      'auth.unauthenticated': '未登录',
      'auth.expired': '已过期',
      'auth.invalid': '不可用',
      'auth.unknown': '未知',
      importHelp: '只读扫描本机原生 Antigravity CLI 旧会话，并通过隔离的 SQLite 副本安全接管到新建的 DSH 会话中，绝不修改原 AGY 数据库。',
      importPreset: '导入目标预设',
      importPresetHelp: 'AGY Native 无损保留派生 SQLite 副本并通过 session/load 直接续跑；DSH 桥接模式会投影可读对话与工具摘要，以切换至 DSH 提示词与 MCP 工具集继续。',
      importScan: '扫描会话',
      importScanning: '扫描中…',
      importHint: '点击「扫描会话」发现本机可导入的原生 AGY 旧会话。',
      importEmpty: '未发现可导入的原生 AGY 旧会话。',
      importButton: '导入',
      importImporting: '导入中…',
      importImported: '已导入',
      importSteps: '步',
      importCheckpoint: '含检查点',
      importSuccess: '已导入为 DSH 会话',
      importError: '导入原生会话失败',
    }

    const HAIRLINE = '0.5px solid var(--dsw-alias-border-l2)'

    const styles = {
      section: (first) => ({
        minWidth: 0,
        padding: first ? '0 0 12px' : '16px 0 12px',
        borderTop: first ? undefined : HAIRLINE,
      }),
      sectionHead: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        marginBottom: 4,
      },
      sectionTitleGroup: {
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        minWidth: 0,
      },
      heading: {
        margin: 0,
        fontSize: 13,
        fontWeight: 600,
        lineHeight: 1.5,
        color: 'var(--dsw-alias-label-primary)',
      },
      row: (divider) => ({
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 16,
        minHeight: 46,
        padding: '8px 0',
        borderTop: divider ? HAIRLINE : undefined,
      }),
      labelGroup: {
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        flex: '1 1 auto',
        minWidth: 0,
      },
      label: {
        fontSize: 13,
        fontWeight: 500,
        lineHeight: 1.5,
        overflowWrap: 'anywhere',
        color: 'var(--dsw-alias-label-primary)',
      },
      controlWrap: {
        flex: '0 0 auto',
        minWidth: 0,
        maxWidth: '60%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-end',
        gap: 8,
      },
      infoButton: {
        flex: 'none',
        width: 20,
        height: 20,
        padding: 0,
        borderRadius: 'var(--dsw-radius-sm)',
        color: 'var(--dsw-alias-label-tertiary)',
      },
      selectTrigger: (disabled, hovered) => ({
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        minWidth: 'min(164px, 100%)',
        maxWidth: '100%',
        height: 34,
        padding: '0 10px 0 12px',
        border: '0.5px solid var(--dsw-alias-border-l4)',
        borderRadius: 'var(--dsw-radius-md)',
        backgroundColor: hovered && !disabled ? 'var(--dsw-alias-interactive-bg-hover)' : 'var(--dsw-alias-bg-layer-3)',
        font: 'inherit',
        fontSize: 13,
        lineHeight: 1.5,
        color: disabled ? 'var(--dsw-alias-label-tertiary)' : 'var(--dsw-alias-label-primary)',
        cursor: disabled ? 'default' : 'pointer',
      }),
      selectValue: {
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      chevron: {
        flex: 'none',
        color: 'var(--dsw-alias-label-tertiary)',
      },
      inlineNotice: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        padding: '0 0 8px',
        fontSize: 12,
        lineHeight: 1.5,
        color: 'var(--dsw-alias-state-error-primary)',
      },
      retryButton: {
        border: 0,
        padding: 0,
        background: 'transparent',
        font: 'inherit',
        fontSize: 12,
        lineHeight: 1.5,
        color: 'var(--dsw-alias-brand-primary)',
        cursor: 'pointer',
      },
      facts: {
        margin: 0,
      },
      factRow: (divider) => ({
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 16,
        minHeight: 40,
        padding: '8px 0',
        borderTop: divider ? HAIRLINE : undefined,
      }),
      factTerm: {
        flex: 'none',
        fontSize: 13,
        lineHeight: '20px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      factValue: {
        minWidth: 0,
        margin: 0,
        fontSize: 13,
        lineHeight: '20px',
        color: 'var(--dsw-alias-label-primary)',
        textAlign: 'end',
        overflowWrap: 'anywhere',
      },
      mutedStatus: {
        margin: 0,
        padding: '8px 0',
        fontSize: 13,
        lineHeight: '20px',
        color: 'var(--dsw-alias-label-tertiary)',
      },
      actionRow: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 8,
        padding: '10px 0 4px',
        borderTop: HAIRLINE,
      },
      confirmBar: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        marginTop: 8,
        padding: '8px 12px',
        borderRadius: 'var(--dsw-radius-md)',
        background: 'var(--dsw-alias-bg-module-platform)',
        border: HAIRLINE,
        fontSize: 13,
        lineHeight: 1.5,
        color: 'var(--dsw-alias-label-primary)',
      },
      confirmButtons: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 8,
      },
      statusText: {
        margin: '8px 0 0',
        fontSize: 12,
        lineHeight: 1.5,
        color: 'var(--dsw-alias-label-secondary)',
      },
      errorText: {
        margin: '8px 0 0',
        fontSize: 12,
        lineHeight: 1.5,
        color: 'var(--dsw-alias-state-error-primary)',
      },
      docError: {
        fontSize: 12,
        lineHeight: 1.5,
        color: 'var(--dsw-alias-state-error-primary)',
      },
      importList: {
        display: 'flex',
        flexDirection: 'column',
        marginTop: 4,
        borderTop: HAIRLINE,
      },
      importItem: (divider) => ({
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        padding: '10px 0',
        borderTop: divider ? HAIRLINE : undefined,
      }),
      importMain: {
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        minWidth: 0,
        flex: '1 1 auto',
      },
      importTitle: {
        fontSize: 13,
        fontWeight: 500,
        color: 'var(--dsw-alias-label-primary)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      importMeta: {
        fontSize: 11,
        lineHeight: 1.4,
        color: 'var(--dsw-alias-label-tertiary)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      importBadge: {
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
        padding: '2px 8px',
        borderRadius: 6,
        background: 'var(--dsw-alias-fill-primary-hover)',
        flexShrink: 0,
      },
      importBanner: {
        marginTop: 8,
        padding: '8px 10px',
        borderRadius: 'var(--dsw-radius-md)',
        border: HAIRLINE,
        fontSize: 12,
        lineHeight: 1.5,
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-module-platform)',
      },
      importEmpty: {
        marginTop: 8,
        fontSize: 12,
        lineHeight: 1.5,
        color: 'var(--dsw-alias-label-tertiary)',
      },
    }

    const path = (obj, key) => key.split('.').reduce((a, k) => a?.[k], obj)

    function InfoTip({ text, label }) {
      return h(
        Tooltip,
        { label: text, side: 'bottom', delayMs: 250, maxWidth: 280, portal: true, openOnClick: true },
        h(
          Button,
          { type: 'button', variant: 'ghost', size: 'sm', style: styles.infoButton, 'aria-label': label },
          h(IconWarningOutlineRegular, { size: 13, 'aria-hidden': 'true' }),
        ),
      )
    }

    function Section({ id, title, help, action, first, children }) {
      return h(
        'section',
        { 'aria-labelledby': id, style: styles.section(first) },
        h(
          'div',
          { style: styles.sectionHead },
          h(
            'div',
            { style: styles.sectionTitleGroup },
            h('h3', { id, style: styles.heading }, title),
            help ? h(InfoTip, { text: help, label: title }) : null,
          ),
          action ?? null,
        ),
        children,
      )
    }

    function SettingRow({ label, labelId, htmlFor, help, divider = true, control }) {
      return h(
        'div',
        { style: styles.row(divider) },
        h(
          'div',
          { style: styles.labelGroup },
          h(htmlFor ? 'label' : 'span', { id: labelId, htmlFor, style: styles.label }, label),
          help ? h(InfoTip, { text: help, label }) : null,
        ),
        h('div', { style: styles.controlWrap }, control),
      )
    }

    function Picker({ id, labelId, label, value, valueLabel, options, pick, disabled }) {
      const [open, setOpen] = R.useState(false)
      const [hovered, setHovered] = R.useState(false)
      const shown = open && !disabled
      const displayLabel = valueLabel ?? options.find((o) => !o.type && o.id === value)?.label ?? value
      const valueId = id ? id + '-value' : undefined
      return h(Menu, {
        portal: true,
        align: 'end',
        autoFocus: true,
        minWidthFromAnchor: true,
        open: shown,
        onClose: () => setOpen(false),
        items: options,
        selectedId: value,
        onSelect: (next) => {
          setOpen(false)
          pick(next)
        },
        anchor: h(
          'button',
          {
            id,
            type: 'button',
            disabled,
            'aria-haspopup': 'menu',
            'aria-expanded': shown,
            'aria-labelledby': labelId && valueId ? labelId + ' ' + valueId : undefined,
            'aria-label': !labelId ? label : undefined,
            onClick: () => setOpen((v) => !v),
            onMouseEnter: () => setHovered(true),
            onMouseLeave: () => setHovered(false),
            style: styles.selectTrigger(disabled, hovered),
          },
          h('span', { id: valueId, style: styles.selectValue }, displayLabel),
          h(IconChevronDownOutlineRegular, { size: 12, style: styles.chevron }),
        ),
      })
    }

    function HostSection({ id, call, openDocument, groups, reloadCatalog, t }) {
      const [statusState, setStatusState] = R.useState({ loaded: false, data: null })
      const [querying, setQuerying] = R.useState(false)
      const [statusTick, setStatusTick] = R.useState(0)
      const [confirm, setConfirm] = R.useState(null)
      const [running, setRunning] = R.useState(false)
      const [error, setError] = R.useState(null)
      const [docError, setDocError] = R.useState(false)
      const data = statusState.data

      R.useEffect(() => {
        let active = true
        setQuerying(true)
        const finish = status => {
          if (!active) return
          setStatusState({ loaded: true, data: status?.ok ? status : null })
          setQuerying(false)
        }
        void call('status').then(finish, () => finish(null))
        return () => { active = false }
      }, [call, groups, statusTick])

      const run = async () => {
        if (!confirm || running || !data?.actions?.[confirm]) return
        setRunning(true)
        setError(null)
        try {
          const result = await call(confirm)
          if (!result?.ok) setError(result?.code ?? 'unavailable')
        } catch {
          setError('unavailable')
        } finally {
          setRunning(false)
          setConfirm(null)
          setStatusTick(n => n + 1)
        }
      }

      const handleOpenDocument = async () => {
        setDocError(false)
        try {
          const r = await openDocument()
          if (!r?.ok) setDocError(true)
        } catch {
          setDocError(true)
        }
      }

      const actions = ['install', 'update', 'login'].filter((k) => data?.actions?.[k])
      const versionText = data?.binary.found
        ? (data.binary.version ?? t('versionUnknown')) + (data.binary.source ? ' (' + data.binary.source + ')' : '')
        : t('missing')
      const { runtime, catalog } = data ?? {}
      const fact = (label, value, divider = true) => h(
        'div', { style: styles.factRow(divider) },
        h('dt', { style: styles.factTerm }, t(label)),
        h('dd', { style: styles.factValue }, value),
      )

      return h(
        Section,
        {
          id,
          title: t('sectionHost'),
          help: t('hostHelp'),
          first: false,
          action: h(
            Button,
            {
              type: 'button',
              variant: 'ghost',
              size: 'sm',
              disabled: querying || running,
              icon: h(IconRefreshOutlineRegular, { size: 12 }),
              onClick: () => { reloadCatalog(); setStatusTick(n => n + 1) },
            },
            t('refresh'),
          ),
        },
        data
          ? h(
              'dl',
              { style: styles.facts },
              fact('cliVersion', versionText, false),
              runtime && fact('runtimeLabel', [t('runtime.' + runtime.state), runtime.state === 'ready' ? runtime.version : runtime.code].filter(Boolean).join(' · ')),
              fact('authLabel', t('auth.' + data.auth)),
              catalog && fact('catalogLabel', [t('catalog.' + catalog.source), catalog.count || null, catalog.issue && t('model.' + catalog.issue)].filter(Boolean).join(' · ')),
              catalog?.count > 0 && fact('contextLabel', `${t('measured')} ${catalog.observed} · ${t('estimated')} ${catalog.estimated} · ${t('model.unknown')} ${catalog.count - catalog.observed - catalog.estimated}`),
              catalog && fact('lastCall', t('model.' + catalog.lastCall)),
              fact('mcpLabel', data.mcp.detected),
            )
          : statusState.loaded
            ? h('p', { style: styles.mutedStatus }, t('hostUnavailable'))
            : null,
        h(SettingRow, {
          label: t('document'),
          divider: true,
          control: h(
            R.Fragment,
            null,
            docError ? h('span', { role: 'alert', style: styles.docError }, t('openDocumentError')) : null,
            h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: handleOpenDocument }, t('openDocument')),
          ),
        }),
        actions.length > 0
          ? h(
              'div',
              { style: styles.actionRow },
              ...actions.map((k) =>
                h(
                  Button,
                  {
                    type: 'button',
                    variant: 'outline',
                    size: 'sm',
                    key: k,
                    disabled: running,
                    onClick: () => {
                      setConfirm(k)
                      setError(null)
                    },
                  },
                  t(k),
                ),
              ),
            )
          : null,
        confirm
          ? h(
              'div',
              { role: 'status', style: styles.confirmBar },
              h('span', null, t(confirm)),
              h(
                'div',
                { style: styles.confirmButtons },
                h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: running, onClick: run }, t('confirm')),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: running, onClick: () => setConfirm(null) }, t('cancel')),
              ),
            )
          : null,
        running ? h('p', { role: 'status', style: styles.statusText }, t('running')) : null,
        error ? h('p', { role: 'alert', style: styles.errorText }, t('hostError') + ': ' + error) : null,
      )
    }

    function formatImportTimestamp(iso) {
      if (typeof iso !== 'string' || !iso) return ''
      try {
        return new Date(iso).toLocaleString()
      } catch {
        return iso
      }
    }

    function formatTokenBrief(item) {
      const used = item?.usage?.total ?? item?.estimatedTokensUsed
      const max = item?.maxContextTokens
      if (!used && !max) return ''
      const fmt = (n) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n))
      if (used && max) return `${fmt(used)}/${fmt(max)} tok`
      return used ? `${fmt(used)} tok` : `${fmt(max)} max`
    }

    function NativeImportSection({ id, call, disabled, t }) {
      const [presetId, setPresetId] = R.useState('agy-native')
      const [scanState, setScanState] = R.useState({ scanned: false, sessions: [] })
      const [scanning, setScanning] = R.useState(false)
      const [importingId, setImportingId] = R.useState(null)
      const [lastImported, setLastImported] = R.useState(null)
      const [error, setError] = R.useState(null)

      const presetOptions = [
        { id: 'agy-native', label: 'AGY Native' },
        { id: 'standard', label: 'DSH Standard' },
        { id: 'ptc', label: 'PTC' },
        { id: 'minimal', label: 'Minimal' },
        { id: 'cordis', label: 'Creator' },
      ]
      const presetSelectId = id + '-preset'

      const scan = async () => {
        if (scanning) return
        setScanning(true)
        setError(null)
        try {
          const res = await call('list-native-sessions')
          if (res?.ok && Array.isArray(res.sessions)) {
            setScanState({ scanned: true, sessions: res.sessions })
          } else {
            setScanState({ scanned: true, sessions: [] })
            setError(res?.code ?? 'unavailable')
          }
        } catch {
          setScanState({ scanned: true, sessions: [] })
          setError('unavailable')
        } finally {
          setScanning(false)
        }
      }

      const adopt = async (nativeId) => {
        if (disabled || importingId) return
        setImportingId(nativeId)
        setError(null)
        setLastImported(null)
        try {
          const res = await call('import-native-session', { nativeId, presetId })
          if (res?.ok && res.session) {
            setLastImported(res.session)
            const listed = await call('list-native-sessions').catch(() => null)
            if (listed?.ok && Array.isArray(listed.sessions)) {
              setScanState({ scanned: true, sessions: listed.sessions })
            } else {
              setScanState((prev) => ({
                scanned: true,
                sessions: prev.sessions.map((item) =>
                  item.nativeId === nativeId
                    ? { ...item, imported: { dshSessionId: res.session.sessionId, presetId: res.session.presetId } }
                    : item,
                ),
              }))
            }
          } else {
            setError(res?.code ?? 'import-failed')
          }
        } catch {
          setError('import-failed')
        } finally {
          setImportingId(null)
        }
      }

      return h(
        Section,
        {
          id,
          title: t('sectionImport'),
          help: t('importHelp'),
          first: false,
          action: h(
            Button,
            {
              type: 'button',
              variant: 'ghost',
              size: 'sm',
              disabled: scanning || importingId !== null,
              icon: h(IconRefreshOutlineRegular, { size: 12 }),
              onClick: scan,
            },
            scanning ? t('importScanning') : scanState.scanned ? t('refresh') : t('importScan'),
          ),
        },
        h(SettingRow, {
          label: t('importPreset'),
          labelId: presetSelectId + '-label',
          htmlFor: presetSelectId,
          help: t('importPresetHelp'),
          divider: false,
          control: h(Picker, {
            id: presetSelectId,
            labelId: presetSelectId + '-label',
            label: t('importPreset'),
            value: presetId,
            options: presetOptions,
            disabled: disabled || importingId !== null,
            pick: (next) => setPresetId(next),
          }),
        }),
        lastImported
          ? h(
              'div',
              { role: 'status', style: styles.importBanner },
              `${t('importSuccess')}: ${lastImported.sessionId} (${lastImported.presetId}) · ${lastImported.title}`,
            )
          : null,
        error
          ? h('div', { role: 'alert', style: styles.errorText }, `${t('importError')}: ${error}`)
          : null,
        !scanState.scanned
          ? h('div', { style: styles.importEmpty }, t('importHint'))
          : scanState.sessions.length === 0
            ? h('div', { style: styles.importEmpty }, t('importEmpty'))
            : h(
                'div',
                { style: styles.importList },
                ...scanState.sessions.map((item, idx) => {
                  const metaParts = [
                    item.cwdLabel,
                    `${item.steps} ${t('importSteps')}`,
                    formatTokenBrief(item),
                    item.hasCheckpoint ? t('importCheckpoint') : '',
                    formatImportTimestamp(item.updatedAt),
                  ].filter(Boolean)
                  const isBusy = importingId === item.nativeId
                  return h(
                    'div',
                    { key: item.nativeId, style: styles.importItem(idx > 0) },
                    h(
                      'div',
                      { style: styles.importMain },
                      h('span', { style: styles.importTitle, title: item.preview || item.title }, item.title || item.nativeId),
                      h('span', { style: styles.importMeta }, metaParts.join(' · ')),
                    ),
                    item.imported
                      ? h(
                          'span',
                          { style: styles.importBadge },
                          `${t('importImported')} · ${item.imported.dshSessionId}`,
                        )
                      : h(
                          Button,
                          {
                            type: 'button',
                            variant: 'outline',
                            size: 'sm',
                            disabled: disabled || importingId !== null,
                            onClick: () => adopt(item.nativeId),
                          },
                          isBusy ? t('importImporting') : t('importButton'),
                        ),
                  )
                }),
              ),
      )
    }

    function Page({ form, query, watch, openDocument, hostAction, t }) {
      const snap = R.useSyncExternalStore((fn) => form.subscribe(fn), () => form.getSnapshot())
      const [draft, setDraft] = R.useState(null)
      const [saving, setSaving] = R.useState(false)
      const [failed, setFailed] = R.useState(false)
      const [groups, setGroups] = R.useState([])
      const [catalogBad, setCatalogBad] = R.useState(false)
      const [catalogTick, setCatalogTick] = R.useState(0)
      const baseId = R.useId ? R.useId() : 'agy2dsh-settings'

      R.useEffect(() => {
        let generation = 0
        const refresh = async () => {
          const id = ++generation
          try {
            const r = await query()
            if (id === generation) {
              setGroups(r?.ok ? r.value.groups : [])
              setCatalogBad(!r?.ok)
            }
          } catch {
            if (id === generation) {
              setGroups([])
              setCatalogBad(true)
            }
          }
        }
        void refresh()
        const off = watch(refresh)
        return () => {
          ++generation
          off.forEach((fn) => fn())
        }
      }, [query, watch, catalogTick])

      const effective = (k) => (draft && Object.hasOwn(draft.ops, k) ? draft.ops[k] ?? path(snap.base, k) : path(snap.value, k))
      const change = (ops) => {
        setFailed(false)
        setDraft((d) => ({ revision: d?.revision ?? snap.revision, ops: { ...d?.ops, ...ops } }))
      }
      const save = async () => {
        if (!draft || saving || !snap.writable) return
        setSaving(true)
        try {
          const ok = await form.mutate(
            Object.entries(draft.ops).map(([k, value]) =>
              value == null ? { op: 'unset', path: k.split('.') } : { op: 'set', path: k.split('.'), value },
            ),
            draft.revision,
          )
          if (ok) setDraft(null)
          setFailed(!ok)
        } catch {
          setFailed(true)
        } finally {
          setSaving(false)
        }
      }

      const disabled = saving || !snap.writable
      const inherit = { id: '', label: t('inherit') }

      const modes = {
        standard: 'DSH Standard',
        ptc: 'PTC',
        minimal: 'Minimal',
        cordis: 'Creator',
        'agy-native': 'AGY Native',
      }
      const fallback = effective('defaultPreset') ?? ''
      const mode =
        fallback === 'agy-optimized-e2' || fallback === 'agy-optimized-preview'
          ? 'agy-native'
          : fallback.replace(/^agy-dsh-(standard|ptc|minimal|cordis)$/, '$1')
      const modeOptions = [inherit, ...Object.entries(modes).map(([id, label]) => ({ id, label }))]

      const channelOptions = [inherit, ...['auto', 'unified', 'dual'].map((x) => ({ id: x, label: x }))]
      const editOptions = [
        { id: 'pi', label: t('pi') },
        { id: 'stock', label: t('stock') },
        { id: 'external', label: t('external') },
      ]
      const summaryScopeOptions = [
        { id: 'agy-native', label: t('summaryScopeAgyNative') },
        { id: 'all', label: t('summaryScopeAll') },
      ]
      const nativeCheckpointPolicyOptions = [
        { id: 'ask', label: t('nativeCheckpointPolicyAsk') },
        { id: 'dsh-recompact', label: t('nativeCheckpointPolicyDshRecompact') },
        { id: 'keep-agy', label: t('nativeCheckpointPolicyKeepAgy') },
      ]
      const stockDshMode = effective('enhancements.useStockDshMode') !== false
      const summaryScope = effective('compactor.summarizationScope') === 'all' ? 'all' : 'agy-native'
      const interceptNativeAutoCheckpoint = effective('compactor.interceptNativeAutoCheckpoint') === true
      const rawCheckpointPolicy = effective('compactor.nativeCheckpointPolicy')
      const nativeCheckpointPolicy = ['ask', 'dsh-recompact', 'keep-agy'].includes(rawCheckpointPolicy)
        ? rawCheckpointPolicy
        : 'ask'

      const fallbackEnabled = effective('compactor.fallbackEnabled') !== false
      function modelRow(kind) {
        const isFallback = kind === 'fallback'
        const pk = `compactor.${kind}Provider`
        const mk = `compactor.${kind}Model`
        const p = effective(pk)
        const m = effective(mk)
        const value = p && m ? JSON.stringify([p, m]) : ''
        const options = [isFallback ? { id: '', label: t('fallbackAuto') } : inherit]
        let valueLabel = value ? undefined : options[0].label
        for (const g of groups) {
          if (!g.models?.length || (isFallback && g.id === 'antigravity-acp')) continue
          const groupName = g.name || g.id
          options.push({ type: 'label', id: 'provider:' + g.id, text: groupName })
          for (const v of g.models) {
            const id = JSON.stringify([g.id, v.id])
            const label = v.name || v.id
            options.push({ id, label })
            if (id === value) valueLabel = groupName + ' / ' + label
          }
        }
        if (value && !valueLabel) {
          valueLabel = p + ' / ' + m
          // Keep a missing route visible without offering AGY as its own fallback.
          if (!isFallback || p !== 'antigravity-acp') {
            options.push({ type: 'separator', id: 'sep-current' }, { id: value, label: valueLabel })
          }
        }
        const id = baseId + '-' + kind
        const labelId = id + '-label'
        const label = t(isFallback ? 'fallback' : 'provider')
        return h(SettingRow, {
          label, labelId, htmlFor: id, divider: isFallback,
          help: isFallback ? t('fallbackHelp') : undefined,
          control: h(Picker, {
            id, labelId, label, value, valueLabel, options, disabled: disabled || (isFallback && !fallbackEnabled),
            pick: (next) => {
              const [provider, model] = next ? JSON.parse(next) : [null, null]
              change({ [pk]: provider, [mk]: model })
            },
          }),
        })
      }

      const modeId = baseId + '-mode'
      const channelId = baseId + '-channel'
      const editId = baseId + '-edit'
      const summaryScopeId = baseId + '-summary-scope'
      const nativeCheckpointPolicyId = baseId + '-native-checkpoint-policy'

      return h(
        SettingsForm,
        {
          labels: Object.fromEntries(['save', 'saving', 'readOnly', 'unavailable', 'saveFailed'].map((k) => [k, t(k)])),
          state: {
            available: snap.status === 'ready',
            writable: snap.writable,
            dirty: !!draft,
            invalid: false,
            saving,
            failed,
          },
          onSave: save,
          onDiscard: () => {
            setDraft(null)
            setFailed(false)
          },
        },
        h(
          Section,
          { id: baseId + '-adapter', title: t('sectionAdapter'), first: true },
          h(SettingRow, {
            label: t('mode'),
            labelId: modeId + '-label',
            htmlFor: modeId,
            help: t('modeHelp'),
            divider: false,
            control: h(Picker, {
              id: modeId,
              labelId: modeId + '-label',
              label: t('mode'),
              value: mode,
              options: modeOptions,
              disabled,
              pick: (id) => change({ defaultPreset: id || null }),
            }),
          }),
          h(SettingRow, {
            label: t('channel'),
            labelId: channelId + '-label',
            htmlFor: channelId,
            help: t('channelHelp'),
            control: h(Picker, {
              id: channelId,
              labelId: channelId + '-label',
              label: t('channel'),
              value: effective('acp.mcpChannelMode') ?? '',
              options: channelOptions,
              disabled,
              pick: (id) => change({ 'acp.mcpChannelMode': id || null }),
            }),
          }),
          h(SettingRow, {
            label: t('stockDshMode'),
            help: t('stockDshModeHelp'),
            control: h(Switch, {
              checked: stockDshMode,
              disabled,
              label: t('stockDshMode'),
              onChange: (v) => change({ 'enhancements.useStockDshMode': v }),
            }),
          }),
          h(SettingRow, {
            label: t('piEdit'),
            labelId: editId + '-label',
            htmlFor: editId,
            help: t('piEditHelp'),
            control: h(Picker, {
              id: editId,
              labelId: editId + '-label',
              label: t('piEdit'),
              value: effective('enhancements.fileEditBackend') ?? 'pi',
              options: editOptions,
              disabled: disabled || stockDshMode,
              pick: (id) => change({ 'enhancements.fileEditBackend': id }),
            }),
          }),
          h(SettingRow, {
            label: t('disclosure'),
            help: t('disclosureHelp'),
            control: h(Switch, {
              checked: effective('acp.standardAutoDefer') !== false,
              disabled: disabled || stockDshMode,
              label: t('disclosure'),
              onChange: (v) => change({ 'acp.standardAutoDefer': v }),
            }),
          }),
          h(SettingRow, {
            label: t('identity'),
            control: h(Switch, {
              checked: effective('prompt.identity.enabled') !== false,
              disabled,
              label: t('identity'),
              onChange: (v) => change({ 'prompt.identity.enabled': v }),
            }),
          }),
        ),
        h(
          Section,
          { id: baseId + '-compactor', title: t('sectionCompactor'), first: false },
          modelRow('summarization'),
          h(SettingRow, {
            label: t('summaryScope'),
            labelId: summaryScopeId + '-label',
            htmlFor: summaryScopeId,
            help: t('summaryScopeHelp'),
            control: h(Picker, {
              id: summaryScopeId,
              labelId: summaryScopeId + '-label',
              label: t('summaryScope'),
              value: summaryScope,
              options: summaryScopeOptions,
              disabled,
              pick: (id) => change({ 'compactor.summarizationScope': id }),
            }),
          }),
          h(SettingRow, {
            label: t('fallbackEnabled'),
            help: t('fallbackEnabledHelp'),
            control: h(Switch, {
              checked: fallbackEnabled,
              disabled,
              label: t('fallbackEnabled'),
              onChange: (v) => change({ 'compactor.fallbackEnabled': v }),
            }),
          }),
          modelRow('fallback'),
          catalogBad
            ? h(
                'div',
                { role: 'alert', style: styles.inlineNotice },
                h('span', null, t('catalogError')),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: saving,
                    style: styles.retryButton,
                    onClick: () => setCatalogTick((n) => n + 1),
                  },
                  t('retry'),
                ),
              )
            : null,
          h(SettingRow, {
            label: t('nativeCheckpoint'),
            help: t('nativeCheckpointHelp'),
            control: h(Switch, {
              checked: interceptNativeAutoCheckpoint,
              disabled,
              label: t('nativeCheckpoint'),
              onChange: (v) => change({ 'compactor.interceptNativeAutoCheckpoint': v }),
            }),
          }),
          h(SettingRow, {
            label: t('nativeCheckpointPolicy'),
            labelId: nativeCheckpointPolicyId + '-label',
            htmlFor: nativeCheckpointPolicyId,
            help: t('nativeCheckpointPolicyHelp'),
            control: h(Picker, {
              id: nativeCheckpointPolicyId,
              labelId: nativeCheckpointPolicyId + '-label',
              label: t('nativeCheckpointPolicy'),
              value: nativeCheckpointPolicy,
              options: nativeCheckpointPolicyOptions,
              disabled: disabled || interceptNativeAutoCheckpoint,
              pick: (id) => change({ 'compactor.nativeCheckpointPolicy': id }),
            }),
          }),
        ),
        h(NativeImportSection, { id: baseId + '-import', call: hostAction, disabled, t }),
        h(HostSection, { id: baseId + '-host', call: hostAction, openDocument, groups, reloadCatalog: () => setCatalogTick(n => n + 1), t }),
      )
    }

    return {
      inject: ['slots', 'locale', 'configForms', 'remote', 'remote.models', 'remote.settings'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, { en, zh }), 'agy2dsh dictionaries')
        const hostAction = async (action, payload) => {
          const result = await window.fetch('/api/agy2dsh.host-actions', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', 'X-Agy2dsh-Action': '1' },
            body: JSON.stringify(payload && typeof payload === 'object' ? { action, ...payload } : { action }),
          })
          return await result.json()
        }
        const face = {
          hostAction,
          form: ctx.configForms.get('agy2dsh'),
          query: () => ctx.remote.models.catalog(),
          watch: (fn) => [
            ctx.remote.$on('llm/adapters-updated', fn),
            ctx.remote.$on('llm/models-updated', fn),
            ctx.on('connection/reset', fn),
          ],
          openDocument: () => ctx.remote.settings.openSettingsDocument(),
        }
        ctx.effect(
          () =>
            ctx.configForms.whileServed(['agy2dsh'], () =>
              ctx.slots.inject(slot, () =>
                ctx.slots.register({ name: slot, key: 'agy2dsh', locale: ns, inject: () => face }, Page),
              ),
            ),
          'agy2dsh settings',
        )
      },
    }
  },
})
