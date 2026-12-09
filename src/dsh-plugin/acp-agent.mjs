/**
 * DSH 0.2.3-alpha.3 Agent implementation backed by official Antigravity ACP v1.
 *
 * Bridges all 3 harness groups (AGY Native, DSH Native [Standard/PTC/Minimal/Creator],
 * AGY Optimized [Experimental · Frozen E2]) onto DSH's native Session, Agent,
 * Approval, UserQuestions, Permission, and Compaction seams so BOTH DSH Web UI
 * and unmodified upstream `ccch1mneyyy/dsh-Go` (via SSH or `ds-harness-remote`)
 * work seamlessly with zero new protocols.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { readNativeArtifacts } from '../acp/native-artifacts.mjs'
import { presentNativeArtifact } from './artifact-present.mjs'
import { isNativePlanPermission, reviewNativePlan } from './plan-review.mjs'
import { openAgyAcp } from '../acp/agy-acp.mjs'
import { defaultGeminiDir, resolveAgyBinary } from '../acp/agy-binary.mjs'
import { formatLoginGuidance } from '../acp/agy-auth.mjs'
import { resolveAgyModelValue } from '../acp/agy-bridge-host.mjs'
import { isValidPermissionPreset } from '../acp/agy-sandbox.mjs'
import {
  compactNativeSession,
  measureNativeContext,
  readTranscript,
} from '../acp/agy-compactor.mjs'
import {
  buildElicitationResponse,
  createQuotaErrorFilter,
  createToolTracker,
  inspectNativeBackgroundTasks,
  isCompatibleAgyAgent,
  isLegacyInteractionPermission,
  normalizeAcpUsage,
  normalizeConfigOptions,
  parseElicitationRequest,
  parseInteractionPermissionAsQuestion,
} from '../acp/agy-protocol-adapter.mjs'
import {
  materializeAgentBundle,
  resolveHarnessAcpOverlay,
} from '../dsh-native/agent-bundle.mjs'
import { AGY_PROVIDER_ID, resolveEffectiveSessionPolicy } from '../config.mjs'

const INIT_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: { elicitation: { form: {} } },
  clientInfo: { name: 'agy2dsh', version: '0.1.0' },
}
const CANCEL_OUTCOME = { outcome: { outcome: 'cancelled' } }
const CANCEL_ELICITATION = { action: 'cancel' }

function extractTextFromUserMessage(message) {
  if (!message) return ''
  if (typeof message === 'string') return message
  const parts = Array.isArray(message.content) ? message.content : []
  return parts
    .filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim()
}

function toAcpPromptBlocks(message) {
  const parts = Array.isArray(message?.content) ? message.content : []
  const blocks = []
  for (const part of parts) {
    if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      blocks.push({ type: 'text', text: part.text })
    } else if (part?.type === 'image' && typeof part.data === 'string') {
      blocks.push({ type: 'image', mimeType: part.mediaType || 'image/png', data: part.data })
    }
  }
  if (blocks.length === 0) {
    const fallback = extractTextFromUserMessage(message)
    if (fallback) blocks.push({ type: 'text', text: fallback })
  }
  return blocks
}

function makeMessageId() {
  return `msg_${randomUUID()}`
}

function makeAttemptId() {
  return `att_${randomUUID()}`
}

/**
 * Create an Agent-compatible object matching DSH 0.2.3-alpha.3's `Agent` contract.
 */
export class AgyAcpAgent {
  constructor({
    ctx,
    agentCtx,
    session,
    options = {},
    config,
    stateStore,
    presetId,
    connect = openAgyAcp,
    emitAgentEvent,
    emitAssistantStream,
  }) {
    this.id = session.id
    this.rootCtx = ctx
    this.ctx = agentCtx
    this.session = session
    this.options = {
      provider: AGY_PROVIDER_ID,
      model: options.model || 'gemini-4-neon',
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...options,
    }
    this.config = config
    this.stateStore = stateStore
    this.connect = connect
    this._emitAgentEvent = emitAgentEvent
    this._emitAssistantStream = emitAssistantStream

    const saved = this.stateStore.get(this.id)
    const effectivePresetId = presetId || saved?.presetId || session.header?.agentPreset || config.defaultPreset
    const savedPerm = saved?.permissionPreset || config.permission.defaultPreset
    const savedCompactor = saved?.compactorMode

    this.policy = resolveEffectiveSessionPolicy(config, {
      presetId: effectivePresetId,
      permissionPreset: savedPerm,
      compactorMode: savedCompactor,
    })

    this.nativeId = saved?.nativeId || null
    this.generation = saved?.generation || 1
    this.previousNativeIds = Array.isArray(saved?.previousNativeIds) ? [...saved.previousNativeIds] : []
    this.compactions = Array.isArray(saved?.compactions) ? [...saved.compactions] : []
    this.cwd = session.header?.cwd || saved?.cwd || process.cwd()

    this.status = 'idle'
    this.conn = null
    this.acpCaps = null
    this.configOptions = []
    this.turnNumber = this._initialTurnCount()
    this.promptSeq = 0
    this.streamRevision = 0
    this.activeAbort = null
    this.activeTurnPromise = null
    this.maintenancePromise = null
    this.compacting = false
    this.disposed = false
    this.pendingPermissions = new Map()
    this.pendingQuestions = new Map()
    this._lastContextWindow = undefined
    this._cancelTimer = null

    this._selectedModel = {
      provider: this.options.provider || AGY_PROVIDER_ID,
      model: this.options.model || 'gemini-4-neon',
      ...(this.options.reasoningEffort ? { reasoningEffort: this.options.reasoningEffort } : {}),
    }

    this._nextTurn = []
    this._nextStep = []
    this._idleWaiters = []

    this.model = {
      current: () => ({ ...this._selectedModel }),
      select: (selection) => {
        this._selectedModel = { ...selection }
        try {
          this.session.append('model/selection', { ...selection })
        } catch { /* ignore if session closed */ }
        void this._syncModelToLiveAcp().catch(() => {})
      },
    }

    const self = this
    this.inbox = {
      get nextTurn() { return [...self._nextTurn] },
      get nextStep() { return [...self._nextStep] },
      clear() {
        self._nextStep.length = 0
        self._nextTurn.length = 0
      },
      append(target, message) {
        const list = target === 'next-step' ? self._nextStep : self._nextTurn
        list.push(message)
      },
      prepend(target, message) {
        const list = target === 'next-step' ? self._nextStep : self._nextTurn
        list.unshift(message)
      },
      replace(messageId, newMessage) {
        for (const list of [self._nextStep, self._nextTurn]) {
          const idx = list.findIndex((m) => m?.id === messageId)
          if (idx >= 0) { list[idx] = newMessage; return true }
        }
        return false
      },
      remove(messageId) {
        for (const list of [self._nextStep, self._nextTurn]) {
          const idx = list.findIndex((m) => m?.id === messageId)
          if (idx >= 0) { list.splice(idx, 1); return true }
        }
        return false
      },
      splice(target, start, deleteCount, inserted = []) {
        const list = target === 'next-step' ? self._nextStep : self._nextTurn
        return list.splice(start, deleteCount, ...inserted)
      },
      restoreInterrupted() { /* no-op for ACP agent */ },
    }

    this._persistState()
  }

  _initialTurnCount() {
    try {
      const events = typeof this.session.snapshotEvents === 'function' ? this.session.snapshotEvents() : []
      let maxTurn = 0
      for (const ev of events) {
        if (ev?.type === 'turn/start' && typeof ev.data?.turn === 'number') {
          maxTurn = Math.max(maxTurn, ev.data.turn)
        }
      }
      return maxTurn
    } catch {
      return 0
    }
  }

  _persistState() {
    this.stateStore.set(this.id, {
      nativeId: this.nativeId,
      presetId: this.policy.presetId,
      group: this.policy.group,
      dshNativeMode: this.policy.dshNativeMode,
      experimental: this.policy.experimental,
      permissionPreset: this.policy.permissionPreset,
      compactorMode: this.policy.compactor.mode,
      generation: this.generation,
      previousNativeIds: this.previousNativeIds,
      compactions: this.compactions,
      cwd: this.cwd,
    })
  }

  _setStatus(status) {
    if (this.status === status) return
    this.status = status
    this._emitAgentEvent?.('agent/status', { agent: this, status })
    if (status === 'idle' && !this.maintenancePromise) {
      this._flushIdleWaiters()
    }
  }

  _flushIdleWaiters() {
    while (this._idleWaiters.length > 0) {
      const resolve = this._idleWaiters.shift()
      resolve()
    }
  }

  async whenIdle() {
    if (this.status === 'idle' && !this.activeTurnPromise && !this.maintenancePromise) return
    await new Promise((resolve) => this._idleWaiters.push(resolve))
  }

  async runMaintenance(task) {
    if (this.status === 'running' || this.maintenancePromise) {
      throw new Error('agy2dsh: agent is busy')
    }
    const abort = new AbortController()
    this.activeAbort = abort
    const promise = (async () => {
      try {
        return await task(abort.signal)
      } finally {
        this.maintenancePromise = null
        if (this.activeAbort === abort) this.activeAbort = null
        if (this.status === 'idle') this._flushIdleWaiters()
      }
    })()
    this.maintenancePromise = promise
    return await promise
  }

  send(message, target = 'next-turn', wakeup = true) {
    if (this.disposed) return
    const normalized = {
      id: message?.id || makeMessageId(),
      role: 'user',
      content: Array.isArray(message?.content) ? message.content : [{ type: 'text', text: String(message ?? '') }],
      source: message?.source || { kind: 'user' },
    }
    if (target === 'next-step' && this.status === 'running' && this.conn && this.nativeId) {
      // Native AGY ACP steering: concurrent session/prompt supersedes in-flight prompt.
      this._nextStep.push(normalized)
      void this._deliverSteer(normalized)
      return
    }
    this.inbox.append(target, normalized)
    if (wakeup) {
      void this._wakeDriver()
    }
  }

  followup(message) {
    this.send(message, 'next-turn', true)
  }

  steer(message) {
    this.send(message, 'next-step', true)
  }

  inject(message) {
    this.send(message, 'next-step', false)
  }

  cancel(cause = { kind: 'user' }, options = {}) {
    if (!options?.keepInbox) {
      this.inbox.clear()
    }
    // Cancel any open permission/question waiters cleanly.
    for (const [id, pending] of this.pendingPermissions.entries()) {
      pending.abort?.()
      this.pendingPermissions.delete(id)
    }
    for (const [id, pending] of this.pendingQuestions.entries()) {
      pending.abort?.()
      this.pendingQuestions.delete(id)
    }
    if (this.activeAbort) {
      this.activeAbort.abort(cause)
    }
    if (this.conn && this.nativeId && this.status === 'running') {
      try {
        this.conn.notify('session/cancel', { sessionId: this.nativeId })
        clearTimeout(this._cancelTimer)
        const connRef = this.conn
        this._cancelTimer = setTimeout(() => {
          if (this.conn === connRef && this._activeTurn) {
            try { connRef.close(Object.assign(new Error('agy-cancel-timeout'), { status: 504, code: 'agy-cancel-timeout' })) } catch { /* ignore */ }
          }
        }, 10_000)
        this._cancelTimer.unref?.()
      } catch { /* ignore */ }
    }
  }

  /**
   * Switch permission preset while idle, restarting the ACP child with the new
   * launch flags and resuming the same native AGY conversation. Rolls back on error.
   * Never silently escalates confirmation mode to danger-full-access.
   */
  async setPermissionPreset(nextPreset, { confirmDanger = false } = {}) {
    if (!isValidPermissionPreset(nextPreset)) {
      throw new Error(`agy2dsh: invalid permission preset "${nextPreset}"`)
    }
    if (nextPreset === 'danger-full-access' && !confirmDanger) {
      throw new Error('agy2dsh: danger-full-access requires explicit confirmDanger: true')
    }
    if (nextPreset === 'read-only' && this.config.permission.sandbox.enabled !== true) {
      throw new Error('agy2dsh: read-only requires permission.sandbox.enabled = true (bubblewrap)')
    }
    if (this.status === 'running' || this.compacting) {
      throw new Error('agy2dsh: cannot change permission preset while session is active')
    }
    const prevPreset = this.policy.permissionPreset
    if (prevPreset === nextPreset) return this.policy

    const prevPolicy = this.policy
    this.policy = resolveEffectiveSessionPolicy(this.config, {
      presetId: this.policy.presetId,
      permissionPreset: nextPreset,
      compactorMode: this.policy.compactor.mode,
    })

    const hadLiveConn = Boolean(this.conn)
    if (hadLiveConn) {
      await this._closeAcp()
    }
    try {
      if (hadLiveConn || this.nativeId) {
        await this._ensureConnected()
      }
      this._persistState()
      return this.policy
    } catch (err) {
      this.policy = prevPolicy
      await this._closeAcp()
      this._persistState()
      throw err
    }
  }

  /**
   * Switch compactor mode orthogonally ('native' vs 'external') without losing
   * session state or changing harness group.
   */
  setCompactorMode(mode) {
    if (mode !== 'native' && mode !== 'external') {
      throw new Error(`agy2dsh: invalid compactor mode "${mode}" (expected "native" or "external")`)
    }
    this.policy = resolveEffectiveSessionPolicy(this.config, {
      presetId: this.policy.presetId,
      permissionPreset: this.policy.permissionPreset,
      compactorMode: mode,
    })
    this._persistState()
    return this.policy
  }

  _buildOverlay() {
    const overlay = resolveHarnessAcpOverlay(this.policy.presetId, {
      cwd: this.cwd,
      dshHome: process.env.DSH_HOME,
      permissionPreset: this.policy.permissionPreset,
      model: this._selectedModel.model,
    })
    if (overlay) {
      const bundleBase = this.config.acp.geminiDir || defaultGeminiDir()
      mkdirSync(bundleBase, { recursive: true })
      materializeAgentBundle(overlay, { baseDir: bundleBase })
    }
    return overlay
  }

  async _resolveExecutable() {
    if (this.config.acp.executable) return this.config.acp.executable
    return await resolveAgyBinary({ autoInstall: this.config.acp.autoInstall })
  }

  async _ensureConnected() {
    if (this.conn) return this.conn
    const overlay = this._buildOverlay()
    const executable = await this._resolveExecutable()
    // Apply AGY_CLI_AUTO_COMPACT_OVERRIDE ONLY when external compaction is explicitly enabled.
    // Preserves unmodified AGY Native baseline & user's own env when compactor.mode === 'native'.
    const extraEnv = this.policy.compactor.enabled && this.policy.compactor.nativeAutoCompactOverride
      ? { AGY_CLI_AUTO_COMPACT_OVERRIDE: this.policy.compactor.nativeAutoCompactOverride }
      : undefined
    const conn = this.connect({
      executable,
      cwd: this.cwd,
      geminiDir: this.config.acp.geminiDir,
      agent: overlay?.agentName,
      permissionPreset: this.policy.permissionPreset,
      sandbox: this.config.permission.sandbox,
      ...(extraEnv ? { extraEnv } : {}),
      onUpdate: (params) => this._onAcpUpdate(params),
      onRequest: (msg) => this._onAcpRequest(msg),
      onClose: () => {
        if (this.conn === conn) this.conn = null
      },
    })
    this.conn = conn
    try {
      const hello = await conn.request('initialize', INIT_PARAMS, 20_000)
      if (!isCompatibleAgyAgent(hello)) {
        throw new Error('agy2dsh: incompatible Antigravity ACP server')
      }
      this.acpCaps = hello.agentCapabilities ?? {}
      const mcpServers = overlay?.acpMcpServers ?? []
      let sessionRes
      const parentSessionId = this.session?.header?.parentSessionId
      const parentSaved = parentSessionId ? this.stateStore.get(parentSessionId) : null
      if (this.nativeId && this.acpCaps?.sessionCapabilities?.resume) {
        sessionRes = await conn.request('session/resume', {
          sessionId: this.nativeId,
          cwd: this.cwd,
          mcpServers,
        }, 30_000)
      } else if (!this.nativeId && parentSaved?.nativeId && this.acpCaps?.sessionCapabilities?.fork) {
        sessionRes = await conn.request('session/fork', {
          sessionId: parentSaved.nativeId,
          cwd: this.cwd,
          mcpServers,
        }, 30_000)
        this.nativeId = sessionRes.sessionId
        this._persistState()
      } else {
        sessionRes = await conn.request('session/new', {
          cwd: this.cwd,
          mcpServers,
        }, 30_000)
        this.nativeId = sessionRes.sessionId
        this._persistState()
      }
      this.configOptions = normalizeConfigOptions(sessionRes?.configOptions, sessionRes?.modes)
      await this._syncModelToLiveAcp()
      return conn
    } catch (err) {
      this.conn = null
      try { conn.close(err) } catch { /* ignore */ }
      if (/authentication required|not logged in|unauthenticated/i.test(String(err?.message ?? err))) {
        throw new Error(formatLoginGuidance({ geminiDir: this.config.acp.geminiDir }))
      }
      throw err
    }
  }

  _readArtifacts(nativeId) {
    if (this.policy.group !== 'agy-native') return []
    return readNativeArtifacts({
      nativeId,
      geminiDir: this.config.acp.geminiDir || defaultGeminiDir(),
      appDataDir: this.config.acp.appDataDir,
    })
  }

  _trackNativeArtifacts(turnState, conn) {
    if (this.policy.group !== 'agy-native') return async () => {}
    const nativeId = this.nativeId
    const ctx = this.ctx ?? this.rootCtx
    const published = new Map()
    let pending
    const isCurrent = () => !this.disposed && this.conn === conn && this.nativeId === nativeId &&
      this._activeTurn === turnState && this.activeAbort?.signal.aborted !== true
    const scan = () => {
      if (pending || !isCurrent()) return pending
      pending = (async () => {
        for (const artifact of await this._readArtifacts(nativeId)) {
          if (!isCurrent()) break
          if (published.get(artifact.name) === artifact.revision) continue
          try {
            if (await presentNativeArtifact(ctx, this.session, turnState.turn, nativeId, artifact, isCurrent)) {
              published.set(artifact.name, artifact.revision)
            }
          } catch { /* optional presentation; never affect a native turn */ }
        }
      })().catch(() => {}).finally(() => { pending = undefined })
      return pending
    }
    // Poll only during the active turn: works even when AGY has not created
    // the brain directory yet and when it atomically replaces paired files.
    const timer = setInterval(scan, 1250)
    timer.unref?.()
    return async () => {
      clearInterval(timer)
      await pending
      await scan()
    }
  }

  async _reviewNativeArtifactPermission(msg, conn) {
    const { params } = msg
    const turnState = this._activeTurn
    const nativeId = this.nativeId
    const isCurrent = () => this.conn === conn && this.nativeId === nativeId && !this.disposed &&
      params.sessionId === nativeId && this._activeTurn === turnState && turnState?.nativePromptStartedAt !== undefined
    const req = new AbortController()
    const key = String(msg.id)
    const ui = (this.ctx ?? this.rootCtx)?.get?.('userQuestions')
    this.pendingQuestions.set(key, { abort: () => req.abort() })
    try {
      const reply = await reviewNativePlan({
        params,
        artifacts: isCurrent() ? await this._readArtifacts(nativeId) : [],
        ask: typeof ui?.ask === 'function' ? (options) => ui.ask({ agent: this, ...options }) : undefined,
        signal: req.signal,
        isCurrent,
        readAgain: () => this._readArtifacts(nativeId),
        startedAt: turnState?.nativePromptStartedAt,
      })
      conn.respond(msg.id, reply)
    } catch {
      try { conn.respond(msg.id, CANCEL_OUTCOME) } catch { /* connection closed */ }
    } finally {
      this.pendingQuestions.delete(key)
    }
  }

  async _syncModelToLiveAcp() {
    if (!this.conn || !this.nativeId) return
    const modelOpt = this.configOptions.find((o) => o.category === 'model')
    const effortOpt = this.configOptions.find((o) => o.category === 'thought_level')
    if (modelOpt && this._selectedModel.model) {
      const advertised = modelOpt.options.map((o) => o.value)
      const resolvedModel = resolveAgyModelValue(
        this._selectedModel.model,
        this._selectedModel.reasoningEffort,
        advertised,
        effortOpt?.currentValue,
      )
      if (advertised.includes(resolvedModel) && modelOpt.currentValue !== resolvedModel) {
        await this.conn.request('session/set_config_option', {
          sessionId: this.nativeId,
          configId: modelOpt.id,
          value: resolvedModel,
        }, 15_000)
        modelOpt.currentValue = resolvedModel
      }
    }
    if (effortOpt && this._selectedModel.reasoningEffort && effortOpt.currentValue !== this._selectedModel.reasoningEffort) {
      const valid = effortOpt.options.some((o) => o.value === this._selectedModel.reasoningEffort)
      if (valid) {
        await this.conn.request('session/set_config_option', {
          sessionId: this.nativeId,
          configId: effortOpt.id,
          value: this._selectedModel.reasoningEffort,
        }, 15_000)
        effortOpt.currentValue = this._selectedModel.reasoningEffort
      }
    }
  }

  async _closeAcp() {
    const conn = this.conn
    this.conn = null
    if (!conn) return
    try {
      if (this.nativeId) await conn.request('session/close', { sessionId: this.nativeId }, 3000)
    } catch { /* ignore */ }
    try {
      await conn.shutdown()
    } catch {
      try { conn.close() } catch { /* ignore */ }
    }
  }

  async _wakeDriver() {
    if (this.activeTurnPromise || this.disposed) return
    const p = this._drainLoop()
    this.activeTurnPromise = p
    try {
      await p
    } finally {
      if (this.activeTurnPromise === p) this.activeTurnPromise = null
      this._setStatus('idle')
      if (!this.disposed && (this._nextTurn.length > 0 || this._nextStep.length > 0)) {
        void this._wakeDriver()
      }
    }
  }

  async _drainLoop() {
    while (!this.disposed) {
      const next = this._nextStep.shift() ?? this._nextTurn.shift()
      if (!next) break
      await this._runTurn(next)
    }
  }

  async _deliverSteer(message) {
    if (!this.conn || !this.nativeId || !this._activeTurn) return
    const blocks = toAcpPromptBlocks(message)
    if (blocks.length === 0) return
    this.promptSeq += 1
    const seq = this.promptSeq
    this.session.append('user/message', message, { surfaceOp: 'append' })
    try {
      const promptTimeout = this.config.acp.turnTimeoutMs > 0 ? this.config.acp.turnTimeoutMs : null
      await this.conn.request('session/prompt', {
        sessionId: this.nativeId,
        prompt: blocks,
      }, promptTimeout, { resetOnActivity: promptTimeout !== null })
    } catch (err) {
      if (this._activeTurn && seq === this.promptSeq) {
        this._activeTurn.error = err
      }
    }
  }

  async _runTurn(userMessage) {
    this._setStatus('running')
    const turn = ++this.turnNumber
    const abort = new AbortController()
    this.activeAbort = abort

    this.session.append('turn/start', { turn })
    let step = 1
    this.session.append('step/start', { turn, step })
    this.session.append('user/message', userMessage, { surfaceOp: 'append' })

    const quotaFilter = createQuotaErrorFilter()
    const toolTracker = createToolTracker()

    const turnState = {
      turn,
      step,
      attemptId: makeAttemptId(),
      revision: ++this.streamRevision,
      chunkIndex: 0,
      streamStarted: false,
      text: '',
      reasoning: '',
      streamRecords: [],
      usage: undefined,
      toolTracker,
      quotaFilter,
      settled: false,
      error: null,
    }
    this._activeTurn = turnState

    let stopReason = 'end_turn'
    let stopTrackingArtifacts
    try {
      const conn = await this._ensureConnected()
      turnState.nativePromptStartedAt = Date.now()
      stopTrackingArtifacts = this._trackNativeArtifacts(turnState, conn)
      const blocks = toAcpPromptBlocks(userMessage)
      const mySeq = ++this.promptSeq
      const promptTimeout = this.config.acp.turnTimeoutMs > 0 ? this.config.acp.turnTimeoutMs : null
      const res = await conn.request('session/prompt', {
        sessionId: this.nativeId,
        prompt: blocks,
      }, promptTimeout, { resetOnActivity: promptTimeout !== null })

      // Flush any trailing filtered text
      const tailText = quotaFilter.flush()
      if (tailText) {
        this._emitTextDelta(turnState, tailText)
      }
      if (res?.usage) {
        turnState.usage = normalizeAcpUsage(res.usage)
      }
      stopReason = res?.stopReason || 'end_turn'

      // If superseded by a concurrent steer prompt, wait is handled by the newer prompt.
      if (mySeq !== this.promptSeq && turnState.error) {
        throw turnState.error
      }
    } catch (err) {
      stopReason = abort.signal.aborted ? 'cancelled' : 'error'
      turnState.error = err
    } finally {
      await stopTrackingArtifacts?.()
      clearTimeout(this._cancelTimer)
      this._cancelTimer = null
      this._finalizeStep(turnState, { interrupted: stopReason === 'cancelled' })
      // Close any unsettled tools on cancel/error so UI never hangs in running state.
      const unsettled = toolTracker.settleOpen(stopReason === 'cancelled' ? 'interrupted' : 'error')
      for (const item of unsettled) {
        this._appendToolResult(turnState, item)
      }
      this.session.append('step/end', { turn, step: turnState.step })
      const dshEndReason = stopReason === 'cancelled'
        ? 'cancelled'
        : stopReason === 'error'
          ? 'error'
          : 'completed'
      this.session.append('turn/end', { turn, reason: dshEndReason })
      this._activeTurn = null
      if (this.activeAbort === abort) this.activeAbort = null
    }

    // External compactor: ONLY at safe completed end_turn boundaries when enabled.
    if (
      stopReason === 'end_turn' &&
      this.policy.compactor.enabled &&
      this.pendingPermissions.size === 0 &&
      this.pendingQuestions.size === 0 &&
      this.compactions.length < this.policy.compactor.maxRotations
    ) {
      await this._maybeRunExternalCompaction()
    }
  }

  _ensureStreamStarted(ts) {
    if (ts.streamStarted) return
    ts.streamStarted = true
    this._emitAssistantStream?.({
      agent: this,
      frame: {
        type: 'start',
        attemptId: ts.attemptId,
        revision: ts.revision,
        turn: ts.turn,
        step: ts.step,
      },
    })
  }

  _emitTextDelta(ts, text) {
    if (!text) return
    this._ensureStreamStarted(ts)
    const now = Date.now()
    ts.text += text
    const chunk = { type: 'text-delta', text }
    ts.streamRecords.push({ time: now, chunk })
    this._emitAssistantStream?.({
      agent: this,
      frame: {
        type: 'chunk',
        attemptId: ts.attemptId,
        revision: ts.revision,
        index: ts.chunkIndex++,
        time: now,
        chunk,
      },
    })
  }

  _emitReasoningDelta(ts, text) {
    if (!text) return
    this._ensureStreamStarted(ts)
    const now = Date.now()
    ts.reasoning += text
    const chunk = { type: 'reasoning-delta', text }
    ts.streamRecords.push({ time: now, chunk })
    this._emitAssistantStream?.({
      agent: this,
      frame: {
        type: 'chunk',
        attemptId: ts.attemptId,
        revision: ts.revision,
        index: ts.chunkIndex++,
        time: now,
        chunk,
      },
    })
  }

  _finalizeStep(ts, { interrupted = false } = {}) {
    if (ts.settled) return
    ts.settled = true
    const content = []
    if (ts.reasoning) content.push({ type: 'reasoning', text: ts.reasoning })
    if (ts.text) content.push({ type: 'text', text: ts.text })
    if (content.length === 0 && !ts.streamStarted) return

    if (content.length > 0) {
      const event = this.session.append('assistant/message', {
        turn: ts.turn,
        step: ts.step,
        message: {
          id: makeMessageId(),
          role: 'assistant',
          content,
          source: {
            provider: this._selectedModel.provider,
            model: this._selectedModel.model,
          },
        },
        stream: ts.streamRecords,
        ...(ts.usage ? { usage: ts.usage } : {}),
        ...(interrupted ? { interrupted: true } : {}),
      }, { surfaceOp: 'append' })
      if (ts.streamStarted) {
        this._emitAssistantStream?.({
          agent: this,
          frame: {
            type: 'end',
            attemptId: ts.attemptId,
            revision: ts.revision,
            index: ts.chunkIndex,
            outcome: { kind: 'committed', eventType: 'assistant/message', seq: event.seq },
          },
        })
      }
    } else if (ts.streamStarted) {
      const event = this.session.append('assistant/attempt', {
        turn: ts.turn,
        step: ts.step,
        stream: ts.streamRecords,
      })
      this._emitAssistantStream?.({
        agent: this,
        frame: {
          type: 'end',
          attemptId: ts.attemptId,
          revision: ts.revision,
          index: ts.chunkIndex,
          outcome: { kind: 'committed', eventType: 'assistant/attempt', seq: event.seq },
        },
      })
    }
  }

  _appendToolResult(ts, toolEvent) {
    const isError = toolEvent.isError === true
    const text = toolEvent.text || (isError ? `Tool ${toolEvent.name} ${toolEvent.errorCode || 'failed'}` : 'OK')
    this.session.append('tool/result', {
      turn: ts.turn,
      step: ts.step,
      message: {
        id: makeMessageId(),
        role: 'tool',
        toolCallId: toolEvent.callId,
        toolName: toolEvent.name,
        content: [{ type: 'text', text }],
        isError,
      },
      ...(isError ? { error: { name: 'ToolError', code: toolEvent.errorCode || 'TOOL_FAILED', reason: text } } : {}),
      ...(toolEvent.meta ? { meta: toolEvent.meta } : {}),
    }, { surfaceOp: 'append' })
  }

  _onAcpUpdate(params) {
    if (!params || params.sessionId !== this.nativeId) return
    const update = params.update
    if (!update) return
    const ts = this._activeTurn

    if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') {
      const modeOpt = this.configOptions.find((o) => o.category === 'mode')
      if (modeOpt) modeOpt.currentValue = update.currentModeId
      return
    }

    if (update.sessionUpdate === 'usage_update') {
      const used = Number(update.used)
      const size = Number(update.size)
      if (Number.isInteger(size) && size > 0) {
        this._lastContextWindow = size
      }
      const effectiveWindow = Number.isInteger(size) && size > 0 ? size : this._lastContextWindow
      if (Number.isFinite(used) && used >= 0 && Number.isInteger(effectiveWindow) && effectiveWindow > 0) {
        try {
          this.session.append('request/context', {
            provider: this._selectedModel.provider,
            model: this._selectedModel.model,
            contextWindow: effectiveWindow,
            usedTokens: Math.round(used),
          })
        } catch { /* ignore if schema differs */ }
      }
      return
    }

    if (!ts) return

    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      const filtered = ts.quotaFilter.push(update.content.text)
      if (filtered) this._emitTextDelta(ts, filtered)
      return
    }

    if (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
      this._emitReasoningDelta(ts, update.content.text)
      return
    }

    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      if (update.sessionUpdate === 'tool_call' && (ts.text || ts.reasoning)) {
        // Flush current step text before starting a tool call so timeline order matches DSH/dsh-Go.
        this._finalizeStep(ts)
        ts.step += 1
        ts.attemptId = makeAttemptId()
        ts.revision = ++this.streamRevision
        ts.chunkIndex = 0
        ts.streamStarted = false
        ts.text = ''
        ts.reasoning = ''
        ts.streamRecords = []
        ts.settled = false
      }
      const { emitCall, emitResult } = ts.toolTracker.accept(update)
      if (emitCall) {
        this.session.append('tool/call', {
          turn: ts.turn,
          step: ts.step,
          callId: emitCall.callId,
          name: emitCall.name,
          arguments: typeof emitCall.arguments === 'string' ? emitCall.arguments : JSON.stringify(emitCall.arguments ?? {}),
        })
      }
      if (emitResult) {
        this._appendToolResult(ts, emitResult)
      }
      return
    }
  }

  _onAcpRequest(msg) {
    if (!msg || typeof msg.method !== 'string') return false

    if (msg.method === 'session/request_permission') {
      void this._handlePermissionRequest(msg)
      return true
    }

    if (msg.method === 'elicitation/create') {
      void this._handleElicitationRequest(msg)
      return true
    }

    return false
  }

  async _handlePermissionRequest(msg) {
    const conn = this.conn
    if (!conn) return
    const params = msg.params ?? {}
    const options = Array.isArray(params.options) ? params.options : []

    if (this.policy.group === 'agy-native' && isNativePlanPermission(params)) {
      await this._reviewNativeArtifactPermission(msg, conn)
      return
    }

    // Legacy interaction_* permissions map to structured user questions.
    if (isLegacyInteractionPermission(params)) {
      const parsed = parseInteractionPermissionAsQuestion(params)
      if (parsed) {
        await this._handleQuestionInteraction(msg, parsed, (answer) => {
          const opt = answer?.selected?.[0]
          const matched = options.find((o) => o.name === opt || o.optionId === opt)
          return matched
            ? { outcome: { outcome: 'selected', optionId: matched.optionId } }
            : CANCEL_OUTCOME
        })
        return
      }
    }

    const toolName = params.toolCall?.name || params.toolCall?.kind || 'tool'
    const callId = params.toolCall?.toolCallId
    if (this._activeTurn?.toolTracker) {
      this._activeTurn.toolTracker.recordPermission(params.toolCall)
    }
    const reason = params.toolCall?.title || `Allow ${toolName}?`
    const allowOnce = options.find((o) => o.kind === 'allow_once')
    const allowAlways = options.find((o) => o.kind === 'allow_always')
    const rejectOnce = options.find((o) => o.kind === 'reject_once')

    const approval = this.rootCtx?.get?.('approval')
    if (!approval || typeof approval.request !== 'function') {
      // Fail closed — NEVER auto-approve when no interactive approval service is mounted!
      try {
        conn.respond(msg.id, rejectOnce ? { outcome: { outcome: 'selected', optionId: rejectOnce.optionId } } : CANCEL_OUTCOME)
      } catch { /* ignore */ }
      return
    }

    const reqAbort = new AbortController()
    const key = String(msg.id)
    this.pendingPermissions.set(key, { abort: () => reqAbort.abort() })
    try {
      const outcome = await approval.request({
        agent: this,
        tool: toolName,
        callId,
        reason,
        signal: reqAbort.signal,
      })
      let reply = CANCEL_OUTCOME
      if (outcome === 'allow-once' || outcome === 'allow' || outcome === 'approved') {
        reply = allowOnce
          ? { outcome: { outcome: 'selected', optionId: allowOnce.optionId } }
          : (allowAlways ? { outcome: { outcome: 'selected', optionId: allowAlways.optionId } } : CANCEL_OUTCOME)
      } else if (outcome === 'allow-always' || outcome === 'always') {
        reply = allowAlways
          ? { outcome: { outcome: 'selected', optionId: allowAlways.optionId } }
          : (allowOnce ? { outcome: { outcome: 'selected', optionId: allowOnce.optionId } } : CANCEL_OUTCOME)
      } else if (outcome === 'reject' || outcome === 'denied') {
        this._activeTurn?.toolTracker?.markPermissionOutcome(callId, true)
        reply = rejectOnce
          ? { outcome: { outcome: 'selected', optionId: rejectOnce.optionId } }
          : CANCEL_OUTCOME
      }
      conn.respond(msg.id, reply)
    } catch {
      try {
        conn.respond(msg.id, rejectOnce ? { outcome: { outcome: 'selected', optionId: rejectOnce.optionId } } : CANCEL_OUTCOME)
      } catch { /* ignore */ }
    } finally {
      this.pendingPermissions.delete(key)
    }
  }

  async _handleElicitationRequest(msg) {
    const conn = this.conn
    if (!conn) return
    const parsed = parseElicitationRequest(msg.params)
    if (!parsed) {
      try { conn.respond(msg.id, CANCEL_ELICITATION) } catch { /* ignore */ }
      return
    }
    await this._handleQuestionInteraction(msg, parsed, (answers) => buildElicitationResponse(parsed, answers))
  }

  async _handleQuestionInteraction(msg, parsed, buildReply) {
    const conn = this.conn
    const uq = this.rootCtx?.get?.('userQuestions')
    if (!uq || typeof uq.ask !== 'function') {
      try { conn.respond(msg.id, CANCEL_ELICITATION) } catch { /* ignore */ }
      return
    }
    const reqAbort = new AbortController()
    const key = String(msg.id)
    this.pendingQuestions.set(key, { abort: () => reqAbort.abort() })
    try {
      const result = await uq.ask({
        agent: this,
        questions: parsed.questions,
        signal: reqAbort.signal,
      })
      const reply = buildReply(result)
      conn.respond(msg.id, reply)
    } catch {
      try { conn.respond(msg.id, CANCEL_ELICITATION) } catch { /* ignore */ }
    } finally {
      this.pendingQuestions.delete(key)
    }
  }

  /**
   * Turn-boundary external compaction: measures real AGY transcript tokens,
   * summarizes via verbatim DSH compaction prompt, rotates to a new native AGY
   * conversation, and persists atomically ONLY after rotation succeeds.
   */
  async _maybeRunExternalCompaction({ force = false } = {}) {
    if (!this.nativeId || this.compacting) return null
    const bgTasks = inspectNativeBackgroundTasks(this.nativeId, this.config.acp.geminiDir)
    if (bgTasks.some((t) => t.status === 'running')) return null

    const measured = await measureNativeContext(this.nativeId, { geminiDir: this.config.acp.geminiDir })
    if (!measured) return null
    if (!force && measured.contextTokens < this.policy.compactor.thresholdTokens) {
      return null
    }
    const transcript = await readTranscript(this.nativeId, { geminiDir: this.config.acp.geminiDir })
    if (!transcript?.records?.length) return null

    this.compacting = true
    const oldNativeId = this.nativeId
    try {
      await this._closeAcp()
      const overlay = this._buildOverlay()
      const executable = await this._resolveExecutable()
      const result = await compactNativeSession({
        executable,
        cwd: this.cwd,
        geminiDir: this.config.acp.geminiDir,
        agent: overlay?.agentName,
        mcpServers: overlay?.acpMcpServers ?? [],
        oldNativeId,
        records: transcript.records,
        thresholdTokens: this.policy.compactor.thresholdTokens,
        maxDigestChars: this.policy.compactor.maxDigestChars,
        tailTurns: this.policy.compactor.tailTurns,
        timeoutMs: this.policy.compactor.timeoutMs,
        connect: this.connect,
        sandbox: this.config.permission.sandbox,
      })
      // Atomic commit ONLY after rotation succeeded!
      this.previousNativeIds.push({
        nativeId: oldNativeId,
        rotatedAt: result.at,
        generation: this.generation,
        contextTokens: measured.contextTokens,
      })
      this.generation += 1
      this.nativeId = result.newNativeId
      this.compactions.push({
        at: result.at,
        generation: this.generation,
        thresholdTokens: result.thresholdTokens,
        contextTokens: measured.contextTokens,
        digestChars: result.digestChars,
        summaryChars: result.summaryChars,
        truncated: result.truncated,
        deniedTool: result.deniedTool,
        wallSeconds: result.wallSeconds,
      })
      this._persistState()
      // Notify DSH host session of post-compaction zero occupancy using standard request/context.
      if (Number.isInteger(this._lastContextWindow) && this._lastContextWindow > 0) {
        try {
          this.session.append('request/context', {
            provider: this._selectedModel.provider,
            model: this._selectedModel.model,
            contextWindow: this._lastContextWindow,
            usedTokens: 0,
          })
        } catch { /* ignore if schema differs */ }
      }
      return result
    } catch (err) {
      // Rollback: keep oldNativeId untouched so no context is ever lost.
      this.nativeId = oldNativeId
      this._persistState()
      return { error: err?.message ?? String(err) }
    } finally {
      this.compacting = false
    }
  }

  async compactNow() {
    if (this.status === 'running' || this.compacting) {
      throw new Error('agy2dsh: cannot compact while turn is active')
    }
    if (!this.policy.compactor.enabled) {
      throw new Error('agy2dsh: external compactor is disabled (mode is "native")')
    }
    return await this._maybeRunExternalCompaction({ force: true })
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this.cancel({ kind: 'disposed' }, { keepInbox: true })
    await this._closeAcp()
    this._setStatus('idle')
    this._flushIdleWaiters()
  }
}
