/**
 * DSH Agent implementation backed by official Antigravity ACP v1.
 *
 * Bridges AGY Native and Optimized Preview onto DSH's native Session, Agent,
 * Approval, UserQuestions, Permission, and Compaction seams so BOTH DSH Web UI
 * and unmodified upstream `ccch1mneyyy/dsh-Go` (via SSH or `ds-harness-remote`)
 * work seamlessly with zero new protocols.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { importHostModule } from '../node-runtime.mjs'
import { readNativeArtifacts } from '../acp/native-artifacts.mjs'
import { hasNativeGaps, readNativeBoundary, repairNativeHistory } from '../acp/native-sources.mjs'
import { compactableSpan, retentionFailure, retentionPlan } from './retention.mjs'
import { resolveHostShell } from '../dsh-native/host-shell.mjs'
import { beforeSessionCreation, createImport, matchesConversationCheckpoint, readConversationCheckpoint, verifyImport } from '../acp/conversation-store.mjs'
import { collectConversations } from '../acp/conversation-lifetime.mjs'
import { checkImageBlock, checkStepBudget, prepareHistory, supportsImport } from '../acp/native-history.mjs'
import { projectPrompt, promptText } from '../acp/prompt-projection.mjs'
import { stepByteLimit } from '../acp/step-chunks.mjs'
import { splitSystemAndConversation, transcriptDigest } from '../acp/reconcile.mjs'
import { presentNativeArtifact } from './artifact-present.mjs'
import { projectToolImages } from './tool-images.mjs'
import { isNativePlanPermission, reviewNativePlan } from './plan-review.mjs'
import { openAgyAcp } from '../acp/agy-acp.mjs'
import { openInvocationHooks } from '../acp/invocation-hooks.mjs'
import { LOCAL_GEMINI_MARKER, openStepLoopback } from '../acp/step-loopback.mjs'
import { DSH_APP_DATA, ensureDshProfile, markGeneration, openDshGeneration, prepareGeneration } from '../acp/dsh-generation.mjs'
import { defaultGeminiDir, resolveAgyBinary, verifyNativeCheckpointBinary } from '../acp/agy-binary.mjs'
import { prepareRuntime } from '../acp/compatible-runtime.mjs'
import { DEFAULT_APP_DATA_DIR, formatLoginGuidance } from '../acp/agy-auth.mjs'
import { resolveAgyModelValue } from '../acp/agy-bridge-host.mjs'
import { isValidPermissionPreset } from '../acp/agy-sandbox.mjs'
import { antigravityIdentityFor, stripStockCodingPersona } from '../dsh-native/agy-identity.mjs'
import { stripHarnessDevContextFromBlocks, stripHarnessDevContextFromText } from '../dsh-native/prompt-compat.mjs'
import {
  latestNativeCheckpoint, nativeBindingKey, nativeCommandReceipt, nativeCommandResult,
  nativeSettledResults, nativeSettledNotice, nativeTaskHandoffMessage, nativeReplayPrompt,
} from './native-checkpoint.mjs'
import {
  makeAcceptedCheckpoint,
  matchesAcceptedCheckpoint,
  resolveNativeCheckpointDecision,
} from './native-checkpoint-policy.mjs'
import { CompactionFailure, compactionFailure, nativeFailure } from './compaction-errors.mjs'
import {
  buildElicitationResponse,
  createQuotaErrorFilter,
  createToolTracker,
  currentAgyModel,
  finalApiError,
  inspectNativeBackgroundTasks,
  isCompatibleAgyAgent,
  isLegacyInteractionPermission,
  normalizeAcpUsage,
  normalizeConfigOptions,
  parseElicitationRequest,
  parseInteractionPermissionAsQuestion,
  trailingWarningIndex,
} from '../acp/agy-protocol-adapter.mjs'
import {
  materializeAgentBundle,
  resolveHarnessAcpOverlay,
} from '../dsh-native/agent-bundle.mjs'
import { AGY_PROVIDER_ID, nativeCheckpointBinary, resolveEffectiveSessionPolicy } from '../config.mjs'
import { AGY2DSH_VERSION } from '../version.mjs'

const INIT_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: { elicitation: { form: {} }, session: { compaction: {} } },
  clientInfo: { name: 'agy2dsh', version: AGY2DSH_VERSION },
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

async function toAcpPromptBlocks(message, attachments, signal) {
  const parts = Array.isArray(message?.content) ? message.content : []
  const blocks = []
  for (const part of parts) {
    if (part?.type === 'text' && typeof part.text === 'string' && part.text.length) {
      blocks.push({ type: 'text', text: part.text })
    } else if (part?.type === 'image') {
      if (part.offloaded === true) {
        blocks.push({ type: 'text', text: '[Image offloaded from retained context]' })
      } else if (typeof part.data === 'string') {
        blocks.push({ type: 'image', mimeType: part.mediaType || part.mimeType || 'image/png', data: part.data })
      } else if (part.attachment && attachments?.readImage) {
        const stored = await attachments.readImage(part.attachment, signal)
        blocks.push({ type: 'image', mimeType: stored.ref?.mediaType ?? part.attachment.mediaType, data: Buffer.from(stored.data).toString('base64') })
      } else {
        throw new Error('AGY could not resolve a retained DSH image attachment. Please retry.')
      }
    }
  }
  if (blocks.length === 0) {
    const fallback = extractTextFromUserMessage(message)
    if (fallback) blocks.push({ type: 'text', text: fallback })
  }
  const filtered = stripHarnessDevContextFromBlocks(blocks, { role: message?.role ?? 'user' })
  return filtered.length > 0 ? filtered : blocks
}

function makeMessageId() {
  return `msg_${randomUUID()}`
}

function makeAttemptId() {
  return `att_${randomUUID()}`
}

// Bound only the local wait. Timing out an ACP RPC itself closes the shared
// worker, which may still own running commands in the original session.
async function waitForHandoff(operation, ms, signal) {
  const timer = new AbortController()
  const stop = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal
  try {
    return await Promise.race([operation, delay(ms, null, { signal: stop }).catch(() => null)])
  } finally {
    timer.abort()
  }
}

/**
 * Create an Agent-compatible object matching DSH's `Agent` contract.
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
    // An explicitly bound, private model transport. Never autodiscovered
    // from HTTP headers, credential environment, or the model request body.
    stepBarrier,
    readBoundary,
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
    this.stepBarrier = stepBarrier
    this._readBoundaryImpl = typeof readBoundary === 'function' ? readBoundary : readNativeBoundary
    this.stepLoopback = null
    this._emitAgentEvent = emitAgentEvent
    this._emitAssistantStream = emitAssistantStream

    const saved = this.stateStore.get(this.id)
    this._stateRevision = saved?.revision ?? 0
    this._persistedNativeId = saved?.nativeId
    this._workerLeases = new Map()
    this._workerCleanup = new Set()
    this.nativeFork = saved?.nativeFork ?? null
    const effectivePresetId = presetId || saved?.presetId || session.header?.agentPreset || config.defaultPreset
    const savedPerm = saved?.permissionPreset || config.permission.defaultPreset

    this.policy = resolveEffectiveSessionPolicy(config, {
      presetId: effectivePresetId,
      permissionPreset: savedPerm,
    })

    this.nativeId = saved?.nativeId || null
    this.appliedCompactionId = saved?.appliedCompactionId ?? null
    this.nativeCheckpoint = saved?.nativeCheckpoint ?? null
    this.acceptedNativeCheckpoint = saved?.acceptedNativeCheckpoint ?? null
    this.nativeImport = saved?.nativeImport ?? null
    this.nativeReplayPending = saved?.nativeReplayPending === true
    this.nativeContextDirty = saved?.nativeContextDirty === true
    this.launchPolicy = undefined
    this.generation = saved?.generation || 1
    this.previousNativeIds = Array.isArray(saved?.previousNativeIds) ? [...saved.previousNativeIds] : []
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
    this.disposed = false
    this.pendingPermissions = new Map()
    this.pendingQuestions = new Map()
    this.previewJobs = new Set()
    this._lastContextWindow = undefined
    this.nativeStatus = saved?.nativeStatus ?? {}
    // A legacy incomplete mirror may also have lost ACP updates. Image metadata
    // alone cannot establish that it is safe to unlock such a session.
    this.historyIncomplete = saved?.historyIncomplete === true
    this.nativeReferences = saved?.nativeReferences ?? []
    this._cancelTimer = null
    this._idleTimer = null

    const lastSelection = this.session.snapshotEvents?.().findLast((e) => e.type === 'model/selection')?.data ??
      this.session.requestHeader?.()?.config
    this._hasExplicitModel = Boolean(lastSelection?.provider && lastSelection?.model) || typeof options.model === 'string'
    this._selectedModel = lastSelection?.provider && lastSelection?.model ? lastSelection : {
      provider: this.options.provider || AGY_PROVIDER_ID,
      model: this.options.model || 'gemini-4-neon',
      ...(this.options.reasoningEffort ? { reasoningEffort: this.options.reasoningEffort } : {}),
    }

    // Pre-routing state files always refer to the original AGY login profile.
    const lastUsed = this.session.requestHeader?.()?.config
    this.binding = saved?.binding ?? this._bindingFor(this.nativeId && this.policy.compactor.enabled
      ? (lastUsed?.provider === AGY_PROVIDER_ID ? lastUsed : { provider: AGY_PROVIDER_ID }) : this._selectedModel)
    this._nextTurn = []
    this._nextStep = []
    this._idleWaiters = []

    this.model = {
      current: () => ({ ...this._selectedModel }),
      select: (selection) => {
        if (!selection?.provider || !selection.model) throw new Error('Select a provider and model together')
        this.session.append('model/selection', { ...selection })
        this._hasExplicitModel = true
        this._selectedModel = { ...selection }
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

  _nativeProfile(binding = this.binding) {
    return { geminiDir: this.config.acp.geminiDir || defaultGeminiDir(),
      appDataDir: (binding?.provider ?? AGY_PROVIDER_ID) === AGY_PROVIDER_ID ? this.config.acp.appDataDir : DSH_APP_DATA }
  }

  _watchCleanup(operation) {
    const cleanup = operation.catch(() => { /* outstanding claims remain recoverable by the store */ })
    this._workerCleanup.add(cleanup)
    void cleanup.finally(() => this._workerCleanup.delete(cleanup))
  }

  _trackNative(nativeId, conn, owned = false) {
    if (!nativeId || !this.stateStore.lease) return
    let handles = this._workerLeases.get(conn)
    if (!handles) {
      this._workerLeases.set(conn, handles = new Map())
      // ACP onClose only signals disconnection. Wait for child.close before
      // releasing resources on a crash or a timed-out session/close.
      if (conn.finished) void conn.finished.then(() => this._watchCleanup(this._releaseNative(conn)), () => {})
    }
    if (!handles.has(nativeId)) handles.set(nativeId, this.stateStore.lease({ ...this._nativeProfile(), nativeId, owned,
      kind: owned ? 'candidate' : 'active' }))
  }

  async _releaseNative(conn, nativeId) {
    const handles = this._workerLeases.get(conn)
    if (!handles) return
    if (nativeId) {
      handles.get(nativeId)?.()
      handles.delete(nativeId)
    } else {
      this._workerLeases.delete(conn)
      for (const release of handles.values()) release()
    }
    await collectConversations(this.stateStore)
  }

  async _closeNativeSession(conn, sessionId) {
    try {
      await conn.request('session/close', { sessionId }, 3_000)
      await this._releaseNative(conn, sessionId)
    } catch { /* an unconfirmed close remains leased until process exit */ }
  }

  _persistState(overrides) {
    const patch = {
      nativeId: this.nativeId,
      nativeFork: this.nativeFork,
      binding: this.binding,
      presetId: this.policy.presetId,
      group: this.policy.group,
      dshNativeMode: this.policy.dshNativeMode,
      experimental: this.policy.experimental,
      permissionPreset: this.policy.permissionPreset,
      appliedCompactionId: this.appliedCompactionId,
      nativeCheckpoint: this.nativeCheckpoint,
      acceptedNativeCheckpoint: this.acceptedNativeCheckpoint,
      nativeImport: this.nativeImport,
      nativeReplayPending: this.nativeReplayPending,
      nativeContextDirty: this.nativeContextDirty,
      nativeStatus: this.nativeStatus,
      generation: this.generation,
      previousNativeIds: this.previousNativeIds,
      historyIncomplete: this.historyIncomplete,
      nativeReferences: this.nativeReferences,
      cwd: this.cwd,
      ...overrides,
    }
    const resources = []
    const add = (nativeId, kind, binding) => {
      if (nativeId) resources.push({ ...this._nativeProfile(binding), nativeId, kind })
    }
    add(patch.nativeId, 'current')
    add(patch.nativeCheckpoint?.conversationId, 'checkpoint')
    add(patch.nativeImport?.conversationId, 'candidate')
    add(patch.nativeFork?.nativeId, 'fork', patch.nativeFork?.binding)
    for (const ref of patch.nativeReferences) add(ref.nativeId, 'source', ref.binding)
    for (const old of patch.previousNativeIds) add(typeof old === 'string' ? old : old?.nativeId, 'history', old?.binding)
    const saved = this.stateStore.set(this.id, patch, { expectedRevision: this._stateRevision, resources, scope: 'native' })
    this._stateRevision = saved?.revision ?? this._stateRevision
    // Rollback can unlink a failed candidate *after* the worker has closed.
    if (this._persistedNativeId && !resources.some(r => r.nativeId === this._persistedNativeId)) {
      this._watchCleanup(collectConversations(this.stateStore))
    }
    this._persistedNativeId = patch.nativeId
    return patch
  }

  /**
   * Adopt a copy-on-import native AGY conversation clone into this live
   * `agy-native` agent so the very first user turn resumes seamlessly via
   * `session/load` while staying under DSH compactor and step-hook management.
   */
  async adoptImportedNativeSession({ nativeId, nativeCheckpoint, selectedModel, turns = 0, cwd } = {}) {
    if (!nativeId) throw new Error('agy2dsh: missing adopted native session id')
    if (selectedModel?.provider && selectedModel?.model) {
      this._hasExplicitModel = true
      this._selectedModel = { ...selectedModel }
    }
    if (cwd) this.cwd = cwd
    const persona = await this._persona(this._selectedModel)
    this.binding = this._bindingFor(this._selectedModel, persona)
    this.nativeId = nativeId
    this.nativeFork = null
    this.nativeCheckpoint = nativeCheckpoint ?? null
    this.acceptedNativeCheckpoint = null
    this.nativeImport = null
    this.nativeReplayPending = false
    this.nativeContextDirty = false
    this.historyIncomplete = false
    this.appliedCompactionId = null
    this.turnNumber = Math.max(this.turnNumber, Number.isSafeInteger(turns) ? turns : 0)
    const profile = this._nativeProfile()
    const patch = {
      nativeId: this.nativeId,
      nativeFork: this.nativeFork,
      binding: this.binding,
      presetId: this.policy.presetId,
      group: this.policy.group,
      dshNativeMode: this.policy.dshNativeMode,
      experimental: this.policy.experimental,
      permissionPreset: this.policy.permissionPreset,
      appliedCompactionId: this.appliedCompactionId,
      nativeCheckpoint: this.nativeCheckpoint,
      acceptedNativeCheckpoint: this.acceptedNativeCheckpoint,
      nativeImport: this.nativeImport,
      nativeReplayPending: this.nativeReplayPending,
      nativeContextDirty: this.nativeContextDirty,
      nativeStatus: this.nativeStatus,
      generation: this.generation,
      previousNativeIds: this.previousNativeIds,
      historyIncomplete: this.historyIncomplete,
      nativeReferences: this.nativeReferences,
      cwd: this.cwd,
    }
    const resources = [
      { ...profile, nativeId: this.nativeId, owned: true, kind: 'current' },
      ...(this.nativeCheckpoint?.conversationId
        ? [{ ...profile, nativeId: this.nativeCheckpoint.conversationId, owned: true, kind: 'checkpoint' }]
        : []),
    ]
    const saved = this.stateStore.set(this.id, patch, { expectedRevision: this._stateRevision, resources, scope: 'native' })
    this._stateRevision = saved?.revision ?? this._stateRevision
    this._persistedNativeId = this.nativeId
    return saved
  }

  _setStatus(status) {
    if (this.status === status) return
    this.status = status
    this._emitAgentEvent?.('agent/status', { agent: this, status })
    if (status === 'idle' && !this.maintenancePromise) {
      this._flushIdleWaiters()
      this._armIdleStop()
    } else if (status === 'running') {
      this._cancelIdleStop()
    }
  }

  _isIdleForWorkerStop() {
    return !this.disposed &&
      Boolean(this.conn) &&
      this.status === 'idle' &&
      !this.activeTurnPromise &&
      !this.maintenancePromise &&
      this._nextTurn.length === 0 &&
      this._nextStep.length === 0 &&
      this.pendingPermissions.size === 0 &&
      this.pendingQuestions.size === 0 &&
      this.previewJobs.size === 0 &&
      !this._nativeHasRunningTasks()
  }

  _cancelIdleStop() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer)
      this._idleTimer = null
    }
  }

  _armIdleStop() {
    this._cancelIdleStop()
    const idleMs = this.config?.acp?.idleStopMs
    if (!Number.isFinite(idleMs) || idleMs <= 0 || !this._isIdleForWorkerStop()) return
    const timer = setTimeout(() => {
      if (this._idleTimer === timer) this._idleTimer = null
      if (!this._isIdleForWorkerStop()) return
      void this._closeAcp().catch(() => { /* next send() reconnects cleanly */ })
    }, idleMs)
    timer.unref?.()
    this._idleTimer = timer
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

  async retryPendingCompaction(signal) {
    const checkpoint = latestNativeCheckpoint(this.session)
    if (!this.policy.compactor.enabled || !checkpoint || checkpoint.id === this.appliedCompactionId) return false
    await this.runMaintenance(async (maintenanceSignal) => {
      await this._rebindCompactedSession(await this._ensureConnected(), AbortSignal.any([signal, maintenanceSignal]))
    })
    return true
  }

  runMaintenance(task) {
    return this.runExclusive(async (signal) => {
      if (this._guarded()) {
        this._assertSettled()
        await this._repairHistory(signal)
      }
      if (this.historyIncomplete) throw new Error('AGY history is incomplete; repair the mirror before compacting. Please retry.')
      const result = await task(signal)
      if (this.policy.compactor.enabled && (result?.compactionId || (latestNativeCheckpoint(this.session)?.id ?? null) !== this.appliedCompactionId)) {
        await this._rebindCompactedSession(await this._ensureConnected(), signal)
      }
      return result
    }, { wakeOnFailure: true })
  }

  // Publication also parks waking input, without starting compaction or opening ACP.
  runExclusive(task, { wakeOnFailure = false } = {}) {
    if (this.status === 'running' || this.activeTurnPromise || this.maintenancePromise || this.disposed) {
      throw new Error('agy2dsh: agent is busy')
    }
    this._cancelIdleStop()
    const abort = new AbortController()
    this.activeAbort = abort
    const promise = Promise.resolve().then(() => task(abort.signal)).catch(error => {
      if (!wakeOnFailure) this.wakeAfterMaintenance = false
      throw error
    }).finally(() => {
      this.maintenancePromise = null
      if (this.activeAbort === abort) this.activeAbort = null
      if (this.wakeAfterMaintenance) {
        this.wakeAfterMaintenance = false
        void this._wakeDriver()
      }
      if (this.status === 'idle') {
        this._flushIdleWaiters()
        this._armIdleStop()
      }
    })
    this.maintenancePromise = promise
    return promise
  }

  send(message, target = 'next-turn', wakeup = true) {
    if (this.disposed) return
    const normalized = {
      id: message?.id || makeMessageId(),
      role: 'user',
      content: Array.isArray(message?.content) ? message.content : [{ type: 'text', text: String(message?.content ?? message ?? '') }],
      source: message?.source?.kind ? message.source : { kind: 'user' },
    }
    if (target === 'next-step' && this.status === 'running' && this.conn && this.nativeId &&
        this._activeTurn?.acceptingUpdates && !this._activeTurn.primarySettled && !this._activeTurn.handoff) {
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
        const candidate = this._activeTurn?.candidateWaiting
        if (candidate && candidate !== this.nativeId) this.conn.notify('session/cancel', { sessionId: candidate })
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
    const presets = this.policy.compactor.enabled ? this._service('permissionPresets') : undefined
    if (typeof presets?.set === 'function') {
      if (nextPreset === 'danger-full-access' && !confirmDanger) {
        throw new Error('agy2dsh: danger-full-access requires explicit confirmDanger: true')
      }
      presets.set(this.session, nextPreset)
      return { ...this.policy, permissionPreset: presets.current(this.session) }
    }
    if (!isValidPermissionPreset(nextPreset)) {
      throw new Error(`agy2dsh: invalid permission preset "${nextPreset}"`)
    }
    if (nextPreset === 'danger-full-access' && !confirmDanger) {
      throw new Error('agy2dsh: danger-full-access requires explicit confirmDanger: true')
    }
    if (nextPreset === 'read-only' && this.config.permission.sandbox.enabled !== true) {
      throw new Error('agy2dsh: read-only requires permission.sandbox.enabled = true (bubblewrap)')
    }
    if (this.status === 'running' || this.maintenancePromise) {
      throw new Error('agy2dsh: cannot change permission preset while session is active')
    }
    const prevPreset = this.policy.permissionPreset
    if (prevPreset === nextPreset) return this.policy

    const prevPolicy = this.policy
    this.policy = resolveEffectiveSessionPolicy(this.config, {
      presetId: this.policy.presetId,
      permissionPreset: nextPreset,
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

  _service(name) {
    return this.ctx?.get?.(name) ?? this.rootCtx?.get?.(name)
  }

  _resolveLaunchPolicy() {
    const fallback = this.policy.permissionPreset
    const host = this.policy.compactor.enabled ? this._service('sandboxPolicy')?.resolve({ session: this.session }) : undefined
    const pendingMode = host?.mode ?? fallback
    const approval = this._service('approval')?.effectivePolicy?.(this.session)
    // AGY's full-access flag also suppresses interactive asks. Never use it
    // for a custom DSH full-filesystem + ask combination.
    const mode = pendingMode === 'danger-full-access' && host && approval !== 'never'
      ? 'workspace-write' : pendingMode
    const configured = this.config.permission.sandbox
    if (mode === 'read-only' && configured.enabled !== true) {
      throw new Error('AGY read-only requires a configured OS sandbox (bubblewrap); not launching without confinement')
    }
    const cwd = host?.workspaceRoot ?? this.cwd
    const extraWritable = host ? [...(host.additionalWritableRoots ?? [])] : configured.extraWritable
    const sandbox = { ...configured, extraWritable }
    return { mode, cwd, sandbox, key: nativeBindingKey({ mode, cwd, extraWritable }) }
  }

  _previewIdentityFor(selection) {
    return antigravityIdentityFor({ ...selection, enabled: this.config.prompt.identity.enabled }) ?? ''
  }

  _bindingFor(selected, persona) {
    if (!this.policy.compactor.enabled) return { provider: AGY_PROVIDER_ID }
    const { provider, model, reasoningEffort } = selected
    return { provider, model, reasoningEffort,
      identity: this.policy.presetId === 'agy-optimized-preview' && Boolean(this._previewIdentityFor(selected)),
      personaHash: persona ? createHash('sha256').update(persona).digest('hex') : undefined }
  }

  // The deployment and scoped persona are the only DSH system sections that
  // belong in an AGY loop. Never append DSH tools or its runtime instructions.
  async _persona(selection, signal) {
    const prompt = this._service('systemPrompt')
    if (!this.policy.compactor.enabled || !prompt?.assemble) return ''
    const { renderPrompt, PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION } = await importHostModule('@deepseek-ai/dsh-system-prompt')
    const assembly = await prompt.assemble({ agent: this, scope: this, signal, modelSelection: selection })
    const sections = assembly.sections.filter(s => s.name === PERSONA_PREFIX_SECTION || s.name === PERSONA_SUFFIX_SECTION)
    const rendered = renderPrompt({ ...assembly, sections, variables: { ...assembly.variables, model: selection.model } })
    // The official Web/Desktop bundle supplies DSH's stock coding-agent persona
    // globally. AGY Native keeps AGY's own identity; custom persona text stays.
    return this.policy.group === 'agy-native' ? stripStockCodingPersona(rendered, selection.model) : rendered
  }

  _sessionParams(cwd, overlay) {
    const append = this._activeTurn?.persona ?? this.workerPersona
    return { cwd, mcpServers: overlay?.acpMcpServers ?? [],
      ...(append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {}) }
  }

  _appDataDir() {
    return this.binding.provider === AGY_PROVIDER_ID ? this.config.acp.appDataDir : DSH_APP_DATA
  }

  _importContext() {
    return { geminiDir: this.config.acp.geminiDir || defaultGeminiDir(), appDataDir: this._appDataDir(),
      cwd: this.launchPolicy.cwd, binding: { ...this.binding, preset: this.policy.presetId, launch: this.launchPolicy.key } }
  }

  _guarded() {
    return this.policy.compactor.enabled
  }

  _hardBlocked() {
    return this.policy.compactor.enabled && this._liveConfig().compactor.interceptNativeAutoCheckpoint === true
  }

  _liveConfig() {
    return this._service('agy2dsh')?.config ?? this.config
  }

  _readNativeBoundary() {
    if (!this.nativeId) return undefined
    return this._readBoundaryImpl({ ...this._nativeProfile(), nativeId: this.nativeId })
  }

  _matchesAcceptedCheckpoint(nativeId, boundary) {
    return matchesAcceptedCheckpoint(this.acceptedNativeCheckpoint, nativeId, boundary)
  }

  async _decideNativeCheckpoint(boundary, signal) {
    return await resolveNativeCheckpointDecision({
      policy: this._liveConfig().compactor.nativeCheckpointPolicy,
      ctx: this.rootCtx,
      agent: this,
      session: this.session,
      signal,
      boundary,
    })
  }

  _assertSettled() {
    if (this.pendingPermissions.size || this.pendingQuestions.size || this._activeTurn?.steerPrompts.size ||
        (this.nativeId && this._nativeHasRunningTasks())) throw new Error('AGY still has running or unreadable background tasks. Retry after drain.')
  }

  _surfaceVersion() {
    const s = this.session.surface
    return s && [s.replaceGeneration, s.contentGeneration, s.nodes?.length, s.nodes?.at(-1)].join('/')
  }

  _assertSurface(digest, version = this._surfaceVersion()) {
    if (version !== this._surfaceVersion() || digest !== transcriptDigest(this.session.deriveMessages())) throw Object.assign(
      new Error('DSH history changed during native handoff. Retry on the current branch.'), { code: 'AGY_STATE_CONFLICT' })
  }

  // Repair only a known gap on the active surface. Preserve the raw event and
  // cite it in the public DSH replacement, so manual and automatic engines see
  // the same material as SQLite import, including after a cold restart.
  async _repairHistory(signal) {
    if (!this._guarded() || !this.session.deriveMessages) return
    const messages = this.session.deriveMessages()
    const gaps = this.historyIncomplete || hasNativeGaps({ messages, previousReferences: this.nativeReferences })
    if (!gaps && !this._activeTurn?.needsSourceRefs) return
    const events = this.session.snapshotEvents()
    const digest = transcriptDigest(messages)
    const version = this._surfaceVersion()
    const store = this._service('attachments')
    const profile = this._nativeProfile()
    let result
    if (this.nativeId) {
      try {
        result = await repairNativeHistory({ ...profile, nativeId: this.nativeId, events, messages, signal,
          saveImages: store?.saveImages && (async images => {
            const target = this._activeTurn?.selectedModel ?? this._selectedModel
            const info = await this._service('llm')?.resolveModelInfo?.(target.provider, target.model, signal)
            signal.throwIfAborted()
            if (!info?.inputModalities?.includes('image')) throw new Error('AGY cannot admit images for the selected route')
            return await store.saveImages(images)
          }), binding: this.binding, historyIncomplete: this.historyIncomplete,
          previousReferences: this.nativeReferences })
      } catch (error) {
        signal.throwIfAborted()
        if (!gaps) return
        throw new Error('AGY history is incomplete. The original conversation could not be verified.', { cause: error })
      }
    }
    signal.throwIfAborted()
    this._assertSurface(digest, version)
    const previousCount = this.nativeReferences.length
    if (result?.references?.length) {
      const refs = new Map(this.nativeReferences.map(r => [JSON.stringify(r), r]))
      for (const ref of result.references) {
        const item = { ...ref, binding: { provider: this.binding.provider, model: this.binding.model } }
        refs.set(JSON.stringify(item), item)
      }
      this.nativeReferences = [...refs.values()]
    }
    if (!result?.complete && gaps) {
      this.nativeStatus.sourceIssues = result?.issues ?? [{ code: 'missing-source' }]
      this._persistState()
      throw new Error('AGY history is incomplete. No verified source for the missing tool result or media. Please retry.')
    }
    if (result?.warnings?.length) this.nativeStatus.sourceIssues = result.warnings
    if (!result?.changed) {
      // A verified upstream preview or a child link has no replacement event.
      // Make its provenance available to a summary in this very operation.
      if (previousCount !== this.nativeReferences.length) this._persistState()
      return
    }
    const visible = new Set(this.session.surface.nodes)
    const changes = []
    let i = 0
    for (const message of result.messages) {
      const old = messages[i]
      if (old === message) { i++; continue }
      // rc.2 replacements require sourceEventSeqs, which assistant/message
      // forbids. A verified source remains recoverable without changing roles.
      if (message.role === 'assistant') {
        this._persistState()
        throw new Error('Verified assistant source retained. DSH cannot replace the original assistant event safely.')
      }
      if (message.role !== 'tool') throw new Error('AGY could not prove a unique tool result')
      if (!old) {
        const call = events.findLast(e => e.type === 'tool/call' && e.data.callId === message.toolCallId)
        if (!call) throw new Error('AGY could not prove a missing terminal result')
        changes.push(['tool/result', { turn: call.data.turn, step: call.data.step, message,
          meta: { agy: { nativeId: this.nativeId, status: message.isError ? 'failed' : 'completed' } } }, { surfaceOp: 'append' }])
        continue
      }
      const rows = events.filter(e => visible.has(e.seq) && e.type === 'tool/result' && e.data.message.id === message.id)
      if (rows.length !== 1 || old.id !== message.id) throw new Error('AGY cannot insert a tool result across a branch or an edit')
      const [{ seq, data }] = rows
      changes.push(['tool/result', { ...data, message },
        { sourceEventSeqs: [seq], surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq } }])
      i++
    }
    for (const change of changes) this.session.append(...change)
    await this._service('sessions').flush(this.session)
    signal.throwIfAborted()
    this._assertSurface(transcriptDigest(result.messages))
    this.nativeContextDirty = true
    this.historyIncomplete = false
    this._persistState()
    return true
  }

  async _loadHistory(conn, params, messages, signal, timeout = 30_000, projection) {
    const context = this._importContext()
    const filterText = (text, role) => stripHarnessDevContextFromText(text, { role })
    const history = projection?.prepared ?? await prepareHistory(messages, this._imageResolver(signal), { ...projection, filterText })
    signal?.throwIfAborted()
    const receipt = await createImport({ ...context, agent: this.workerAgent }, history, {
      create: () => conn.request('session/new', params, timeout),
      close: sessionId => conn.request('session/close', { sessionId }, 3_000), currentId: this.nativeId, signal,
      track: id => this._trackNative(id, conn, true),
      release: this.stateStore.lease ? id => this._releaseNative(conn, id) : undefined,
    })
    const sessionId = receipt.conversationId
    try {
      const response = await conn.request('session/load', { ...params, sessionId }, timeout)
      if (response?.sessionId !== sessionId || this.conn !== conn || this.disposed) throw new Error('AGY imported session identity mismatch')
      signal?.throwIfAborted()
      return { ...response, receipt }
    } catch (error) {
      await this._closeNativeSession(conn, sessionId)
      throw error
    }
  }

  // Change the worker only between prompts. Replaying the committed DSH
  // surface keeps prior tool results as history, never executable requests.
  async _prepareProjection(ts, signal, { missing = false } = {}) {
    if (!this.policy.compactor.enabled) {
      if (ts.selectedModel.provider !== AGY_PROVIDER_ID) throw new Error('Frozen E2 only supports its original AGY provider')
      return
    }
    ts.persona = await this._persona(ts.selectedModel, signal)
    const next = this._bindingFor(ts.selectedModel, ts.persona)
    const guarded = this._guarded() && (this.canImport || this.nativeCheckpoint || this.connect === openAgyAcp)
    const changed = next.provider !== this.binding.provider || ((ts.external || guarded) && next.model !== this.binding.model) ||
      next.identity !== this.binding.identity || next.personaHash !== this.binding.personaHash
    // Compaction can keep a loaded, ungenerated candidate across turns. A
    // surface edit or selector change invalidates it even on a warm worker.
    const staleImport = this.nativeImport && (this.nativeContextDirty || this.nativeImport.conversationId !== this.nativeId ||
      next.model !== this.binding.model || next.reasoningEffort !== this.binding.reasoningEffort ||
      this.nativeImport.digest !== transcriptDigest(this.session.deriveMessages()))
    // A completed conversation can also go stale without a provider switch.
    // E.g. the host may append or replace history while the worker is idle.
    const currentDigest = this.session.deriveMessages
      ? transcriptDigest(splitSystemAndConversation({ messages: this.session.deriveMessages() }).messages)
      : undefined
    let staleCompleted = this.nativeCheckpoint?.digest && this.session.deriveMessages &&
      this.nativeCheckpoint.digest !== currentDigest
    if (guarded && !staleCompleted && this.nativeId && !this.nativeImport && !this.nativeContextDirty) {
      if (this.nativeCheckpoint) {
        try {
          staleCompleted = !matchesConversationCheckpoint({ ...this._nativeProfile(), nativeId: this.nativeId }, this.nativeCheckpoint, !this.conn)
        } catch { staleCompleted = true }
      } else if (this.acceptedNativeCheckpoint?.conversationId === this.nativeId &&
          this.acceptedNativeCheckpoint.digest && this.acceptedNativeCheckpoint.digest === currentDigest && this.conn) {
        staleCompleted = false
      } else if (this.connect === openAgyAcp) staleCompleted = true
    }
    if (this.nativeId && !changed && !missing && !staleImport && !staleCompleted) return
    if (this.previewJobs.size) throw new Error('Collect the final Preview job_output on the current model before switching')
    if (this.historyIncomplete || (this.nativeId && this._nativeHasRunningTasks()) || this.pendingPermissions.size || this.pendingQuestions.size) {
      throw new Error('AGY cannot switch models until the current tools and history have settled')
    }
    const retained = this.session.deriveMessages?.()
    if ((this.nativeId || this.turnNumber > 1) && !retained) throw new Error('DSH history unavailable for the selected model')
    if (missing && !retained?.length) throw new Error('AGY session is missing and DSH has no history to restore')
    if (retained?.length) ts.retained = retained
    signal.throwIfAborted()
    if (this.nativeId) {
      ts.previous = { nativeId: this.nativeId, binding: this.binding, generation: this.generation,
        previousNativeIds: this.previousNativeIds, appliedCompactionId: this.appliedCompactionId,
        nativeCheckpoint: this.nativeCheckpoint, acceptedNativeCheckpoint: this.acceptedNativeCheckpoint,
        nativeImport: this.nativeImport, nativeReplayPending: this.nativeReplayPending,
        nativeContextDirty: this.nativeContextDirty, nativeFork: this.nativeFork,
        nativeStatus: this.nativeStatus, workerPersona: this.workerPersona, _lastContextWindow: this._lastContextWindow }
      await this._closeAcp()
      this.previousNativeIds = [...this.previousNativeIds, { nativeId: this.nativeId, generation: this.generation,
        binding: this.binding, compactionId: this.appliedCompactionId }]
      this.generation++
      this.nativeId = null
      this.nativeStatus = {}
      this._lastContextWindow = undefined
    }
    this.binding = next
    this.nativeCheckpoint = null
    this.acceptedNativeCheckpoint = null
    this.nativeImport = null
    this.appliedCompactionId = latestNativeCheckpoint(this.session)?.id ?? null
    this.nativeReplayPending = Boolean(ts.retained)
    this.nativeContextDirty = false
  }

  _buildOverlay({ cwd, mode }) {
    const selected = this._activeTurn?.selectedModel ?? this.binding
    // The host's mounted executor is the one shell fact the plugin reads;
    // everything AGY needs (tool name, prompt, executor) follows it.
    const shell = resolveHostShell(this.ctx)
    const overlay = resolveHarnessAcpOverlay(this.policy.presetId, {
      cwd,
      dshHome: process.env.DSH_HOME,
      // Use the effective launch mode, including the host's approval constraints.
      permissionPreset: this.policy.presetId === 'agy-optimized-preview'
        ? mode : this.policy.permissionPreset,
      model: selected.model,
      optimizedIdentity: this._previewIdentityFor(selected),
      shell,
    })
    if (overlay) {
      const bundleBase = this.config.acp.geminiDir || defaultGeminiDir()
      mkdirSync(bundleBase, { recursive: true })
      materializeAgentBundle(overlay, { baseDir: bundleBase, sessionMcp: this.policy.presetId === 'agy-optimized-preview' })
    }
    return overlay
  }

  async _resolveExecutable() {
    if (this.config.acp.executable) return this.config.acp.executable
    return await resolveAgyBinary({ autoInstall: this.config.acp.autoInstall })
  }

  async _ensureConnected() {
    const launch = this._resolveLaunchPolicy()
    if (this.conn && this.launchPolicy?.key === launch.key) return this.conn
    if (this.conn) await this._closeAcp()
    const patched = this.policy.compactor.enabled ? nativeCheckpointBinary(this.config) : undefined
    const managed = this.policy.compactor.enabled && this.connect === openAgyAcp && !patched
      ? await prepareRuntime({ executable: this.config.acp.executable,
        intercept: this.config.compactor.interceptNativeAutoCheckpoint, signal: this.activeAbort?.signal }) : undefined
    const executable = managed ? managed.path : patched
      ? await verifyNativeCheckpointBinary(patched, { executable: this.config.acp.executable, signal: this.activeAbort?.signal })
      : await this._resolveExecutable()
    const overlay = this._buildOverlay(launch)
    // Best-effort hint; AGY may still compact internally on ACP.
    const extraEnv = {
      ...(this.policy.compactor.enabled && this.policy.compactor.nativeAutoCompactOverride
        ? { AGY_CLI_AUTO_COMPACT_OVERRIDE: this.policy.compactor.nativeAutoCompactOverride } : {}),
      ...(patched || managed ? { AGY_CLI_DISABLE_AUTO_UPDATE: '1' } : {}),
    }
    let relay, hooks, conn
    const external = this.binding.provider !== AGY_PROVIDER_ID
    if (!this._activeTurn) this.workerPersona = await this._persona(this.binding, this.activeAbort?.signal)
    try {
      if (external) {
        ensureDshProfile(this.config.acp.geminiDir || defaultGeminiDir())
        relay = await openDshGeneration({ sessionId: this.id, preview: this.policy.presetId === 'agy-optimized-preview',
          activeTurn: () => this._activeTurn, attachments: this._service('attachments'),
          onUsage: (turn, usage, context) => this._observeExternalUsage(turn, usage, context) })
        this.stepLoopback = relay
        Object.assign(extraEnv, { GOOGLE_GEMINI_BASE_URL: relay.origin, GEMINI_API_KEY: relay.key, AGY_CLI_DISABLE_AUTO_UPDATE: '1' })
      }
      if (this.policy.compactor.enabled && this.config.acp.nativeInvocationHooks && !external &&
          this.connect === openAgyAcp && (this._canWatchNativeResults() || this._canCompactBetweenTools(this._activeTurn?.selectedModel ?? this.binding))) {
        if (this.config.acp.nativeStepEndpoint) throw new Error('Choose only one AGY step handoff mechanism')
        hooks = await openInvocationHooks({ geminiDir: this.config.acp.geminiDir || defaultGeminiDir() })
        this.invocationHooks = hooks
        extraEnv.AGY2DSH_INVOCATION = hooks.path
        if (process.versions.electron) extraEnv.ELECTRON_RUN_AS_NODE = '1'
      } else if (!external && this.policy.compactor.enabled && this.config.acp.nativeStepEndpoint) {
        const { geminiDir, appDataDir } = this.config.acp
        if (!geminiDir || !isAbsolute(geminiDir) || resolve(geminiDir) === defaultGeminiDir() || appDataDir !== 'antigravity-cli') {
          throw new Error('Native step handoff requires a dedicated Gemini profile')
        }
        let provider
        try { provider = JSON.parse(readFileSync(resolve(geminiDir, appDataDir, 'settings.json'), 'utf8')).modelProvider } catch { /* opt-in requires an existing profile */ }
        if (provider !== 'gemini') throw new Error('Native step handoff requires a configured local Gemini provider profile')
        relay = await openStepLoopback({ upstream: this.config.acp.nativeStepEndpoint, ownerLocal: true })
        this.stepLoopback = relay
        Object.assign(extraEnv, { GOOGLE_GEMINI_BASE_URL: relay.origin, GEMINI_API_KEY: LOCAL_GEMINI_MARKER })
      }
      if (this.disposed) throw new Error('agy2dsh: agent disposed during connection setup')
      conn = this.connect({
        executable,
        guardPrefix: this._hardBlocked(),
        cwd: launch.cwd,
        geminiDir: hooks?.geminiDir ?? this.config.acp.geminiDir ?? (this._guarded() ? defaultGeminiDir() : undefined),
        ...(this._appDataDir() !== DEFAULT_APP_DATA_DIR ? { appDataDir: this._appDataDir() } : {}),
        agent: overlay?.agentName,
        permissionPreset: launch.mode,
        sandbox: launch.sandbox,
        ...(Object.keys(extraEnv).length ? { extraEnv } : {}),
        onUpdate: (params) => { if (this.conn === conn) this._onAcpUpdate(params) },
        onRequest: (msg) => this.conn === conn && this._onAcpRequest(msg),
        onClose: () => {
          if (this.conn === conn) this.conn = null
          if (this.stepLoopback === relay) this.stepLoopback = null
          if (this.invocationHooks === hooks) this.invocationHooks = null
          void hooks?.close().catch(() => {})
          void relay?.close().catch(() => {})
        },
      })
    } catch (error) {
      this.stepLoopback = null
      this.invocationHooks = null
      await hooks?.close()
      await relay?.close()
      throw error
    }
    this.conn = conn
    this.workerAgent = overlay?.agentName
    this.launchPolicy = launch
    try {
      const hello = await conn.request('initialize', INIT_PARAMS, 20_000)
      if (!isCompatibleAgyAgent(hello)) {
        throw new Error('agy2dsh: incompatible Antigravity ACP server')
      }
      this.acpCaps = hello.agentCapabilities ?? {}
      this.canImport = this.policy.compactor.enabled && supportsImport(hello)
      if ((managed || patched) && !this.canImport) throw new Error('AGY worker did not confirm 1.5.28 SQLite history and session/load support')
      const params = this._sessionParams(launch.cwd, overlay)
      if (params._meta && !this.acpCaps._meta?.antigravity?.systemPrompt?.append) {
        throw new Error('AGY did not advertise support for appending the configured persona')
      }
      let sessionRes
      const header = this.session?.header
      const source = header?.isSeeded && header.parentSession ? this.stateStore.get(header.parentSession) : null
      // A rewind may be shorter than its source. Never fork the source's tail
      // into such a child or into an unseeded subagent.
      const parentSessionId = header?.parentSessionId ?? (source?.nativeCheckpoint?.digest &&
        source.nativeCheckpoint.conversationId === source.nativeId && !source.nativeContextDirty &&
        !source.nativeReplayPending && !source.historyIncomplete &&
        this.session.deriveMessages && source.nativeCheckpoint.digest === transcriptDigest(this.session.deriveMessages())
        ? header.parentSession : undefined)
      // A guarded turn always imports its own effective branch. A parent ID
      // alone proves neither the inherited cut nor the selected model.
      const parentSaved = parentSessionId && !(this._guarded() && this._activeTurn) ? this.stateStore.get(parentSessionId) : null
      const ts = this._activeTurn
      if (this.nativeId) this._trackNative(this.nativeId, conn)
      if (!this.nativeId && this.canImport && (ts?.retained || ts?.projection?.promptParts)) {
        sessionRes = await this._loadHistory(conn, params, ts.retained ?? [], this.activeAbort?.signal, 30_000, ts.projection)
        const options = external ? [] : normalizeConfigOptions(sessionRes.configOptions, sessionRes.modes)
        try {
          await this._syncModelToLiveAcp(conn, sessionRes.sessionId, options, { strict: true })
          this.activeAbort?.signal.throwIfAborted()
          if (this.disposed || this.conn !== conn) throw new Error('AGY disconnected during import')
          this._assertSurface(transcriptDigest(ts.retained ?? []))
          this._persistState({ nativeId: sessionRes.sessionId, nativeImport: sessionRes.receipt, nativeReplayPending: false })
        } catch (error) {
          await this._closeNativeSession(conn, sessionRes.sessionId)
          throw error
        }
        this.configOptions = options
        ts.projectedPrompt = Boolean(ts.projection?.promptParts)
        this.nativeId = sessionRes.sessionId
        this.nativeImport = sessionRes.receipt
        this.nativeReplayPending = false
        return conn
      } else if (this.nativeId && this.nativeImport && !this.nativeContextDirty) {
        if (!this.canImport || this.nativeImport.conversationId !== this.nativeId) throw new Error('Incompatible AGY import binding')
        try {
          verifyImport(this._importContext(), this.nativeImport, transcriptDigest(this.session.deriveMessages()))
        } catch (cause) {
          // This candidate has never generated. Rebuild only from DSH.
          throw Object.assign(new Error('Stale AGY import receipt', { cause }), { code: 'agy-native-session-not-found' })
        }
        sessionRes = await conn.request('session/load', { sessionId: this.nativeId, ...params }, 30_000)
        if (sessionRes?.sessionId !== this.nativeId) throw new Error('AGY reopened a different imported session')
      } else if (this.nativeId && this.acpCaps?.sessionCapabilities?.resume) {
        sessionRes = await conn.request('session/resume', {
          sessionId: this.nativeId,
          ...params,
        }, 30_000)
      } else if (this.nativeId && this.acpCaps.loadSession === true) {
        sessionRes = await conn.request('session/load', {
          sessionId: this.nativeId,
          ...params,
        }, 30_000)
      } else if (this.nativeId) {
        throw new Error('AGY ACP cannot safely reopen the existing session')
      } else if (!this.nativeReplayPending && !this._activeTurn?.previous && parentSaved?.nativeId &&
          (parentSaved.binding?.provider ?? AGY_PROVIDER_ID) === this.binding.provider && this.acpCaps?.sessionCapabilities?.fork) {
        const fresh = beforeSessionCreation(this._nativeProfile())
        this._trackNative(parentSaved.nativeId, conn)
        sessionRes = await conn.request('session/fork', {
          sessionId: parentSaved.nativeId,
          ...params,
        }, 30_000)
        if (!sessionRes?.sessionId || sessionRes.sessionId === parentSaved.nativeId) throw new Error('AGY did not fork a distinct native session')
        this._trackNative(sessionRes.sessionId, conn, fresh(sessionRes.sessionId))
        this.nativeFork = { nativeId: parentSaved.nativeId, binding: parentSaved.binding ?? this.binding }
        this.nativeId = sessionRes.sessionId
        this._persistState()
      } else {
        const fresh = beforeSessionCreation(this._nativeProfile())
        sessionRes = await conn.request('session/new', params, 30_000)
        if (!sessionRes?.sessionId || sessionRes.sessionId === this._activeTurn?.previous?.nativeId) {
          throw new Error('AGY did not create a distinct native session')
        }
        this._trackNative(sessionRes.sessionId, conn, fresh(sessionRes.sessionId))
        this.nativeId = sessionRes.sessionId
        if (!this._activeTurn?.previous) this._persistState()
      }
      this.configOptions = external ? [] : normalizeConfigOptions(sessionRes?.configOptions, sessionRes?.modes)
      if (this.nativeImport && !this.nativeContextDirty) {
        await this._syncModelToLiveAcp(conn, this.nativeId, this.configOptions, { strict: true })
        this._persistState()
      }
      return conn
    } catch (err) {
      this.conn = null
      try { conn.close(err) } catch { /* ignore */ }
      if (!conn.finished && conn.shutdown) {
        try { await conn.shutdown(); await this._releaseNative(conn) } catch { /* keep unconfirmed handles leased */ }
      }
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
      appDataDir: this._appDataDir(),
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
      })
      conn.respond(msg.id, reply)
    } catch {
      try { conn.respond(msg.id, CANCEL_OUTCOME) } catch { /* connection closed */ }
    } finally {
      this.pendingQuestions.delete(key)
    }
  }

  async _syncModelToLiveAcp(conn = this.conn, nativeId = this.nativeId, configOptions = this.configOptions, { strict = false, requestTimeout = 15_000 } = {}) {
    if (!conn || !nativeId) return
    if (this.binding.provider !== AGY_PROVIDER_ID) {
      if (!this.stepLoopback?.key) throw new Error('DSH model worker disconnected')
      return // The Gemini selector here only identifies the private ACP transport.
    }
    const modelOpt = configOptions.find((o) => o.category === 'model')
    const selected = this._activeTurn?.selectedModel ?? (this.binding.model ? this.binding : this._selectedModel)
    const explicit = this._activeTurn?.hasExplicitModel ?? this._hasExplicitModel
    let effortOpt = configOptions.find((o) => o.category === 'thought_level')
    if (strict && !modelOpt) throw new Error('AGY did not advertise a model selector for the replacement session')
    let bundledEffort = false
    if (modelOpt && selected.model) {
      const advertised = modelOpt.options.map((o) => o.value)
      const resolvedModel = resolveAgyModelValue(
        selected.model, selected.reasoningEffort, advertised, effortOpt?.currentValue,
      )
      if (modelOpt.currentValue !== resolvedModel && !advertised.includes(resolvedModel)) {
        throw new Error('Antigravity ACP did not advertise the selected model')
      }
      if (modelOpt.currentValue !== resolvedModel) {
        const result = await conn.request('session/set_config_option', {
          sessionId: nativeId, configId: modelOpt.id, value: resolvedModel,
        }, requestTimeout)
        const current = currentAgyModel(result?.configOptions)
        if (current !== resolvedModel) throw new Error('Antigravity ACP did not confirm the selected model')
        configOptions.splice(0, configOptions.length, ...normalizeConfigOptions(result.configOptions))
        effortOpt = configOptions.find(o => o.category === 'thought_level')
      }
      bundledEffort = Boolean(selected.reasoningEffort && resolvedModel === `${selected.model}-${selected.reasoningEffort}`)
    } else if (explicit) {
      // Some resume responses omit the catalogue. Do not infer a route
      // from the CLI default for a different user-selected model.
      const result = await conn.request('session/set_config_option', {
        sessionId: nativeId, configId: 'model', value: selected.model,
      }, requestTimeout)
      if (currentAgyModel(result?.configOptions) !== selected.model) {
        throw new Error('Antigravity ACP did not confirm the selected model')
      }
      configOptions.splice(0, configOptions.length, ...normalizeConfigOptions(result.configOptions))
      effortOpt = configOptions.find(o => o.category === 'thought_level')
    }
    if (selected.reasoningEffort && !bundledEffort && (!effortOpt ||
        !effortOpt.options.some((o) => o.value === selected.reasoningEffort))) {
      throw new Error('AGY could not preserve the original reasoning effort')
    }
    if (!bundledEffort && selected.reasoningEffort && effortOpt.currentValue !== selected.reasoningEffort) {
      const result = await conn.request('session/set_config_option', {
        sessionId: nativeId, configId: effortOpt.id, value: selected.reasoningEffort,
      }, requestTimeout)
      const options = normalizeConfigOptions(result?.configOptions)
      if (options.find(o => o.category === 'thought_level')?.currentValue !== selected.reasoningEffort ||
          currentAgyModel(options) !== currentAgyModel(configOptions)) {
        throw new Error('Antigravity ACP did not confirm the selected reasoning effort')
      }
      configOptions.splice(0, configOptions.length, ...options)
    }
  }

  async _closeAcp() {
    const conn = this.conn
    const relay = this.stepLoopback
    const hooks = this.invocationHooks
    this.stepLoopback = null
    this.invocationHooks = null
    this.conn = null
    if (!conn) { await Promise.all([relay?.close(), hooks?.close()]); return }
    if (this.nativeId) await this._closeNativeSession(conn, this.nativeId)
    try {
      await conn.shutdown()
      if (!conn.finished) await this._releaseNative(conn)
    } catch {
      try { conn.close() } catch { /* ignore */ }
    }
    await Promise.all([relay?.close(), hooks?.close()])
  }

  async _wakeDriver() {
    if (this.maintenancePromise) { this.wakeAfterMaintenance = true; return }
    if (this.activeTurnPromise || this.disposed) return
    this._cancelIdleStop()
    const p = this._drainLoop()
    this.activeTurnPromise = p
    try {
      await p
    } finally {
      if (this.activeTurnPromise === p) this.activeTurnPromise = null
      this._setStatus('idle')
      if (!this.disposed && (this._nextTurn.length > 0 || this._nextStep.length > 0)) {
        void this._wakeDriver()
      } else {
        this._armIdleStop()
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
    const conn = this.conn
    const nativeId = this.nativeId
    const owner = this._activeTurn
    const signal = this.activeAbort.signal
    let admitted = false
    try {
      const blocks = await toAcpPromptBlocks(message, this._service('attachments'), signal)
      if (this.canImport) for (const block of blocks) if (block.type === 'image') checkImageBlock(block)
      // A running ACP prompt cannot safely change its SQLite binding. Leave
      // a large steer in the inbox for the next safe import boundary.
      if (this.policy.compactor.enabled && Buffer.byteLength(promptText(markGeneration(blocks, owner))) > stepByteLimit('user')) return
      // Until dispatch the inbox owns this input. It may have been cancelled,
      // edited, or picked up by the next turn while an attachment was loading.
      const index = this._nextStep.indexOf(message)
      if (index < 0 || signal.aborted || !blocks.length || this.conn !== conn || this.nativeId !== nativeId ||
          this._activeTurn !== owner || !owner.acceptingUpdates || owner.primarySettled || owner.handoff) return
      this._nextStep.splice(index, 1)
      admitted = true
      this.promptSeq++
      this.session.append('user/message', message, { surfaceOp: 'append' })
      const promptTimeout = this.config.acp.turnTimeoutMs > 0 ? this.config.acp.turnTimeoutMs : null
      const prompt = conn.request('session/prompt', {
        sessionId: nativeId,
        prompt: markGeneration(blocks, owner),
      }, promptTimeout, { resetOnActivity: promptTimeout !== null })
      owner.steerPrompts.add(prompt)
      await prompt
    } catch (err) {
      if (admitted && this._activeTurn === owner && !signal.aborted) owner.error ??= err
    }
  }

  async _runTurn(userMessage) {
    this._setStatus('running')
    const turn = ++this.turnNumber
    const abort = new AbortController()
    this.activeAbort = abort

    this.session.append('turn/start', { turn })
    const step = 1
    let stepOpen = false

    const quotaFilter = createQuotaErrorFilter()
    const toolTracker = createToolTracker()

    const turnState = {
      userMessage,
      selectedModel: { ...this._selectedModel },
      hasExplicitModel: this._hasExplicitModel,
      turn,
      step,
      attemptId: makeAttemptId(),
      revision: ++this.streamRevision,
      chunkIndex: 0,
      streamStarted: false,
      text: '',
      pendingWarning: '',
      reasoning: '',
      streamRecords: [],
      usage: undefined,
      toolTracker,
      quotaFilter,
      settled: false,
      error: null,
      updateTail: Promise.resolve(),
      steerPrompts: new Set(),
      acceptingUpdates: false,
      primarySettled: false,
    }
    this._activeTurn = turnState

    let stopReason = 'end_turn'
    let stopTrackingArtifacts
    let admitted = false
    try {
      // Resolve the destination before the compactor inspects its context
      // window. A bad provider selection is a routing failure, not a summary.
      if (this.policy.compactor.enabled && turnState.selectedModel.provider !== AGY_PROVIDER_ID) {
        turnState.external = await prepareGeneration(this._service('llm'), turnState.selectedModel, abort.signal)
      }
      const input = await toAcpPromptBlocks(userMessage, this._service('attachments'), abort.signal)
      if (this.policy.compactor.enabled) {
        turnState.projection = projectPrompt(input, userMessage.id, Buffer.byteLength(promptText(markGeneration([], turnState))))
        if (turnState.projection.promptParts) turnState.projection.promptMessage = userMessage
      }
      if (this._guarded()) await this._repairHistory(abort.signal)
      const committed = this.policy.compactor.enabled ? latestNativeCheckpoint(this.session) : null
      // A checkpoint already committed by DSH must hand off first. Retrying
      // a failed rebind must not rerun the summary on that same history.
      if (!this.nativeReplayPending && (this.session.requestHeader?.() || (this._guarded() && this.session.eventAt)) &&
          (!committed || committed.id === this.appliedCompactionId)) {
        if (this._guarded() && this.session.deriveMessages) await this._planAdmission(turnState, input, abort.signal)
        else await this._considerDshCompaction(abort.signal, { beforeTurn: true })
      }
      const dispatchDigest = this._guarded() && this.session.deriveMessages && transcriptDigest(this.session.deriveMessages())
      const dispatchVersion = this._surfaceVersion()
      await this._prepareProjection(turnState, abort.signal)
      let conn
      try { conn = await this._ensureConnected() } catch (error) {
        // Only an explicit missing-session response before any prompt is safe
        // to recover here. Never retry an inference or authentication error.
        if (!this.nativeId || !this.policy.compactor.enabled || error.code !== 'agy-native-session-not-found') throw error
        await this._prepareProjection(turnState, abort.signal, { missing: true })
        conn = await this._ensureConnected()
      }
      const projection = turnState.projection
      if (projection?.promptParts && !this.canImport) checkStepBudget('user', promptText(markGeneration(input, turnState)))
      if (!turnState.projectedPrompt) await this._rebindCompactedSession(conn, abort.signal, projection)
      await this._syncModelToLiveAcp()
      abort.signal.throwIfAborted()
      this.binding = this._bindingFor(turnState.selectedModel, turnState.persona)
      this.workerPersona = turnState.persona
      this.session.append('step/start', { turn, step })
      stepOpen = true
      this._recordRequestHeader()
      const blocks = this.nativeReplayPending && !this.canImport
        ? await nativeReplayPrompt(this.session.deriveMessages(), userMessage, this._imageResolver(abort.signal))
        : projection?.prompt ?? input
      if (this.canImport) checkStepBudget('user', promptText(markGeneration(blocks, turnState)))
      abort.signal.throwIfAborted()
      if (dispatchDigest) this._assertSurface(dispatchDigest, dispatchVersion)
      if (this.policy.compactor.enabled) {
        // A crash or failed transport after dispatch must not cause replay into
        // a potentially partially populated conversation.
        this.nativeContextDirty = true
        this._persistState()
      }
      this.session.append('user/message', userMessage, { surfaceOp: 'append' })
      admitted = true
      const admittedVersion = this._surfaceVersion()
      turnState.nativePromptStartedAt = Date.now()
      turnState.acceptingUpdates = true
      stopTrackingArtifacts = this._trackNativeArtifacts(turnState, conn)
      const mySeq = ++this.promptSeq
      const stepBarrier = this.stepBarrier ?? this.invocationHooks?.arm ??
        (this.stepLoopback && (({ match }) => this.stepLoopback.holdNextGeneration({ match })))
      const eventOffset = stepBarrier ? this.session.snapshotEvents().length : 0
      const promptTimeout = this.config.acp.turnTimeoutMs > 0 ? this.config.acp.turnTimeoutMs : null
      const prompt = conn.request('session/prompt', {
        sessionId: this.nativeId,
        prompt: markGeneration(blocks, turnState),
      }, promptTimeout, { resetOnActivity: promptTimeout !== null })
      const dispatch = next => stepBarrier && this.policy.compactor.enabled
        ? this._continueAtGeneration({ conn, turnState, prompt: next, stepBarrier, eventOffset, ownerSeq: mySeq, signal: abort.signal, promptTimeout })
        : next
      let res
      try { res = await dispatch(prompt) }
      catch (error) {
        // A type-17 receipt proves the serializer rejected this invocation.
        // Never redispatch an answered step, an executing tool or a steer.
        if (error.code !== 'AGY_PREFIX_TRIM' || error.stopReason !== 'end_turn' || !this._guarded() ||
            !this.canImport || !this._compactionEngine()?.config || this._compactionEngine().config.auto === false ||
            turnState.handoffCommitted || turnState.previous || this.nativeImport) throw error
        turnState.handoff = true
        await turnState.updateTail
        abort.signal.throwIfAborted()
        if (turnState.streamStarted || turnState.toolTracker.size() || turnState.error || this.promptSeq !== mySeq ||
            this.conn !== conn || turnState.external?.calls || turnState.nativeCompacted) throw error
        this._assertSettled()
        const visible = this.session.deriveMessages()
        if (visible.length <= 1 || visible.at(-1).id !== userMessage.id || transcriptDigest([visible.at(-1)]) !== transcriptDigest([userMessage])) throw error
        this._assertSurface(transcriptDigest(visible), admittedVersion)
        if (dispatchDigest !== transcriptDigest(visible.slice(0, -1))) throw error
        await this._service('sessions').flush(this.session)
        this._assertSurface(transcriptDigest(visible), admittedVersion)
        await this._rebindCompactedSession(conn, abort.signal, projection, userMessage)
        abort.signal.throwIfAborted()
        this._assertSurface(transcriptDigest(visible), admittedVersion)
        this.nativeContextDirty = true
        this._persistState()
        turnState.handoff = false
        res = await dispatch(conn.request('session/prompt', { sessionId: this.nativeId, prompt: markGeneration(blocks, turnState) },
          promptTimeout, { resetOnActivity: promptTimeout !== null }))
      }

      if (res?.usage) {
        turnState.usage = normalizeAcpUsage(res.usage)
      }
      stopReason = res?.stopReason || 'end_turn'
    } catch (err) {
      // Preserve a request held back by retention, without replaying rejected
      // routing, attachment or per-step inputs into a later turn.
      stopReason = abort.signal.aborted ? 'cancelled' : 'error'
      turnState.error = err
      if (this._guarded() && !admitted && !abort.signal.aborted && (err.code === 'AGY_PREFIX_TRIM' ||
          (turnState.retainRequest && !['AGY_STATE_CONFLICT', 'AGY_STEP_TOO_LARGE'].includes(err.code)))) {
        try {
          this.session.append('user/message', userMessage, { surfaceOp: 'append' })
          this.nativeContextDirty = true
          this._persistState()
          await this._service('sessions')?.flush?.(this.session)
        } catch (saveError) { turnState.error = saveError }
      }
    } finally {
      turnState.primarySettled = true
      // A prompt's end_turn is not proof that a separately admitted ACP
      // steer prompt has also stopped. Do not rebind while it can still run.
      if (turnState.steerPrompts.size) {
        const results = await Promise.allSettled(turnState.steerPrompts)
        const failed = results.find(r => r.status === 'rejected')
        if (failed) turnState.error ??= failed.reason
        // Superseded ACP prompts can report cancelled. The last admitted
        // prompt owns the outcome unless the host cancelled or a request failed.
        if (!turnState.error && !abort.signal.aborted && ['end_turn', 'cancelled'].includes(stopReason)) {
          const last = results.at(-1).value
          stopReason = last?.stopReason ?? 'blocked'
          if (last?.usage) turnState.usage = normalizeAcpUsage(last.usage)
        }
      }
      turnState.acceptingUpdates = false
      await turnState.updateTail
      const external = turnState.external
      if (external) {
        turnState.usage = external.usage
        if (external.error) turnState.error = external.error
        else if (external.maxTokens) stopReason = 'max_tokens'
        else if (admitted && !external.calls && !turnState.error && !abort.signal.aborted) {
          turnState.error = new Error('AGY did not issue a recognized main generation to the selected DSH provider')
        }
      }
      if (!turnState.error && !abort.signal.aborted) {
        if (stopReason === 'end_turn') turnState.error = finalApiError(turnState.pendingWarning)
        if (turnState.error) turnState.pendingWarning = ''
        this._flushText(turnState)
      }
      await stopTrackingArtifacts?.()
      if (abort.signal.aborted) stopReason = 'cancelled'
      else if (turnState.error) stopReason = 'error'
      clearTimeout(this._cancelTimer)
      this._cancelTimer = null
      if (stepOpen) {
        this._finalizeStep(turnState, { interrupted: stopReason === 'cancelled' })
        for (const item of turnState.toolTracker.settleOpen(stopReason === 'cancelled' ? 'interrupted' : 'error')) {
          await this._appendToolResult(turnState, item)
        }
        this.session.append('step/end', { turn, step: turnState.step })
      }
      if (turnState.previous && ['error', 'cancelled', 'blocked'].includes(stopReason) && !turnState.handoffCommitted &&
          !turnState.toolTracker.size() && (!this.nativeId || !this._nativeHasRunningTasks())) {
        await this._closeAcp()
        Object.assign(this, turnState.previous)
        if (admitted) this.nativeContextDirty = true
        if (turnState.error?.code !== 'AGY_STATE_CONFLICT') {
          try { this._persistState() } catch (error) { turnState.error = error; stopReason = 'error' }
        }
      }
      if (turnState.handoffCommitted && stopReason !== 'end_turn') {
        // Results can arrive after the checkpoint flush, even when candidate
        // creation failed. Include them in the durable recovery history.
        try { await this._service('sessions').flush(this.session) }
        catch (error) {
          turnState.error = new Error('DSH could not flush the continuation history', { cause: error })
          if (stopReason !== 'cancelled') stopReason = 'error'
        }
      }
      if (stopReason === 'end_turn' && this.policy.compactor.enabled) {
        this.nativeReplayPending = false
        this.nativeImport = null
        this.nativeContextDirty = turnState.nativeCompacted === true
        this.nativeCheckpoint = null
        if (this._guarded() && turnState.toolTracker.size()) {
          try { await this._repairHistory(abort.signal) }
          catch (error) {
            this.nativeStatus.sourceIssues ??= [{ code: 'unverified-result' }]
            this.nativeContextDirty = true
            turnState.unverifiedSource = true
            if (error.code === 'AGY_STATE_CONFLICT' || abort.signal.aborted) { turnState.error = error; stopReason = 'error' }
          }
        }
        let turnBoundary
        if (this.nativeId && this.binding.provider === AGY_PROVIDER_ID) {
          try { turnBoundary = this._readNativeBoundary() } catch { /* optional boundary read */ }
          if (Number.isSafeInteger(turnBoundary?.maxContextTokens) && turnBoundary.maxContextTokens > 0) {
            try {
              this._service('agy2dsh')?.observeLocalMax?.(turnState.selectedModel.model, turnBoundary.maxContextTokens)
            } catch { /* ignore observer errors */ }
          }
        }
        const hasNewBoundaryCheckpoint = turnBoundary?.classification === 'checkpoint' &&
          !this._matchesAcceptedCheckpoint(this.nativeId, turnBoundary)
        if (!abort.signal.aborted && !turnState.unverifiedSource &&
            (turnState.nativeCompacted === true || hasNewBoundaryCheckpoint)) {
          const decision = await this._decideNativeCheckpoint(turnBoundary, abort.signal)
          if (decision === 'keep-agy') {
            this.nativeContextDirty = false
            const currentDigest = typeof this.session.deriveMessages === 'function'
              ? transcriptDigest(splitSystemAndConversation({ messages: this.session.deriveMessages() }).messages)
              : undefined
            this.acceptedNativeCheckpoint = makeAcceptedCheckpoint(this.nativeId, turnBoundary, currentDigest)
            turnState.keptNativeCheckpoint = true
          } else {
            this.nativeContextDirty = true
            this.nativeCheckpoint = null
            this.acceptedNativeCheckpoint = null
            turnState.recompactNativeCheckpoint = true
          }
        }
        if (!this.nativeContextDirty && !this.historyIncomplete && !this._nativeHasRunningTasks() &&
            typeof this.session.deriveMessages === 'function') {
          const { messages } = splitSystemAndConversation({ messages: this.session.deriveMessages() })
          const digest = transcriptDigest(messages)
          if (this.acceptedNativeCheckpoint?.conversationId === this.nativeId) {
            this.acceptedNativeCheckpoint = { ...this.acceptedNativeCheckpoint, digest }
          }
          try {
            const checkpoint = readConversationCheckpoint(this.config.acp.geminiDir || defaultGeminiDir(),
              this.nativeId, digest, this._appDataDir())
            this.nativeCheckpoint = { conversationId: this.nativeId, digest, checkpoint, appDataDir: this._appDataDir() }
          } catch { /* no verified checkpoint; retain ordinary replay fallback */ }
        }
        try { this._persistState() } catch (error) { turnState.error = error; stopReason = 'error' }
      }
      if (stopReason === 'end_turn' && !turnState.compactedBetweenTools && !turnState.unverifiedSource && !turnState.keptNativeCheckpoint) {
        try {
          await this._considerDshCompaction(abort.signal, {
            trigger: turnState.recompactNativeCheckpoint ? 'context-overflow' : 'pressure',
          })
        }
        catch (error) { turnState.error = error; stopReason = 'error' }
      }
      if (stopReason === 'error' && stepOpen && !turnState.handoffCommitted && !abort.signal.aborted &&
          !(turnState.error instanceof CompactionFailure) &&
          ['CONTEXT_OVERFLOW', 'CONTEXT_LENGTH_EXCEEDED'].includes(nativeFailure(turnState.error).code)) {
        try {
          if (this._guarded() && this.session.eventAt) {
            await this._repairHistory(abort.signal)
            const plan = await retentionPlan(this, turnState, abort.signal)
            await this._compactPlanned(turnState, { ...plan, unsafe: true }, abort.signal, [])
          } else await this._considerDshCompaction(abort.signal, { trigger: 'context-overflow' })
        }
        catch (error) { turnState.error = error }
      }
      const reason = stopReason === 'cancelled' || abort.signal.aborted
        ? { kind: 'aborted', reason: abort.signal.reason?.kind ? abort.signal.reason : { kind: 'user' } }
        : stopReason === 'error'
          ? { kind: 'error', error: nativeFailure(turnState.error) }
          : stopReason === 'max_tokens'
            ? { kind: 'max-tokens' }
            : stopReason === 'end_turn' ? { kind: 'completed' } : { kind: 'blocked' }
      if (turnState.selectedModel.provider === AGY_PROVIDER_ID && !turnState.external && admitted && !(turnState.error instanceof CompactionFailure)) {
        this._service('agy2dsh')?.reportModelOutcome?.(turnState.selectedModel.model, reason)
      }
      this.session.append('turn/end', { turn, reason })
      this._activeTurn = null
      if (this.activeAbort === abort) this.activeAbort = null
    }

  }

  _canWatchNativeResults() {
    return this.policy.presetId === 'agy-native' && this.binding.provider === AGY_PROVIDER_ID &&
      typeof this.session.deriveMessages === 'function' && typeof this._service('sessions')?.flush === 'function'
  }

  _canCompactBetweenTools(selectedModel) {
    const engine = this._compactionEngine()
    // The owner must attest an independent existing summary route. Stock
    // per-model overrides could otherwise route back into the held AGY worker.
    const side = engine?.config?.modelPolicies?.find(p =>
      p.provider === selectedModel.provider && p.model === selectedModel.model)
    const summaryProvider = side?.summarizationProvider ?? engine?.config?.summarizationProvider
    const summaryModel = side?.summarizationModel ?? engine?.config?.summarizationModel
    return Boolean(summaryProvider && summaryProvider !== AGY_PROVIDER_ID && summaryModel && engine.config?.auto !== false &&
      typeof engine.compactIfNeeded === 'function' && this.session.deriveMessages && this._service('sessions')?.flush &&
      typeof this.session.surface?.replaceGeneration === 'number')
  }

  /** Official invocation hooks fence each settled batch. The optional HTTP
   * barrier only qualifies for the independent, legacy command route. */
  async _continueAtGeneration({ conn, turnState: ts, prompt, stepBarrier, eventOffset: after, ownerSeq, signal, promptTimeout }) {
    const canCompact = !ts.handoffCommitted && this._canCompactBetweenTools(ts.selectedModel)
    const canProject = this.canImport && !!(this.invocationHooks || this.stepBarrier) && this._canWatchNativeResults()
    const guarded = canProject && this._guarded() && !!this.invocationHooks
    if (!canCompact && !canProject) return await prompt
    const engine = this._compactionEngine()
    const oldId = this.nativeId
    const oldGeneration = this.generation
    let admittedUpdates
    const calls = () => this.session.snapshotEvents().slice(after).filter(event => event.type === 'tool/call')
    const owns = () => this.conn === conn && this.nativeId === oldId && this.generation === oldGeneration && this._activeTurn === ts && this.promptSeq === ownerSeq &&
      ts.steerPrompts.size === 0 && this.pendingPermissions.size === 0 && this.pendingQuestions.size === 0 &&
      !this.historyIncomplete && !ts.nativeCompacted && !ts.error &&
      (!admittedUpdates || ts.updateTail === admittedUpdates)
    // A transport that cannot arm is a normal, non-handoff turn, not a failure.
    let gate
    try { gate = stepBarrier({ conn, nativeId: oldId, turn: ts.turn, signal, match: async (ids, requestSignal) => {
      // HTTP and ACP use separate pipes; wait briefly for publication of the
      // very same toolCallIds, then forward unfamiliar requests unchanged.
      for (let i = 0; i < 12 && !requestSignal.aborted && !signal.aborted; i++) {
        await ts.updateTail
        if (!owns()) return false
        if (ids.every(id => calls().some(e => e.data.callId === id && e.data.name === 'bash'))) {
          // Fence steering as soon as the request has matched, not one task
          // queue turn later when the hold promise is consumed.
          ts.handoff = true
          return true
        }
        await delay(25)
      }
      return false
    } }) } catch { return await prompt }
    if (!gate) return await prompt
    let mustStop = false
    const resumeOriginal = () => {
      if (mustStop) throw retentionFailure()
      ts.handoff = false
      gate.release()
      return prompt
    }
    let committed = false
    let retiring = false
    let gateRetired = false
    let candidateId
    let switched = false
    let before
    let pendingNotice
    let options
    let marker
    let candidateAckText = ''
    let candidateReceipt
    let splitHistory
    let prepared
    let originalStopped = false
    const settled = prompt.then(value => ({ value }), error => ({ error }))
    void settled.then(() => { originalStopped = true })
    const compact = async tools => {
      before = this.session.surface.replaceGeneration
      let result
      try {
        result = await engine.compactIfNeeded(this, 'pressure', signal)
      } catch (error) {
        // Never release a stale prompt after a failed summary transaction.
        if (!tools || signal.aborted) throw error
        throw await compactionFailure(error, engine, this)
      }
      committed = this.session.surface.replaceGeneration !== before
      return Boolean(result || committed)
    }
    try {
      let receipts, tools, overlapped, preceding = 0
      for (;;) {
        const result = await Promise.race([settled, gate.reached.then(reached => ({ reached }))])
        if ('error' in result) { gate.release(); throw result.error }
        if (!result.reached) { gate.release(); return 'value' in result ? result.value : await prompt }
        ts.handoff = true
        await ts.updateTail
        if (!owns() || originalStopped) return await resumeOriginal()
        tools = result.reached.tools
        overlapped = Array.isArray(result.reached) && this.stepLoopback
        if (!tools) break

        const events = this.session.snapshotEvents()
        mustStop = guarded
        let batch = events.slice(after).filter(e => e.type === 'tool/result').map(e => e.data.message)
        const preview = guarded && batch.some(m => m.content.some(p => p.text?.startsWith("The tool's output was truncated due to being too long")))
        let recovered = false
        if (preview) {
          this._assertSettled()
          await this._repairHistory(signal)
          const visible = this.session.deriveMessages()
          const replacements = batch.map(m => visible.find(n => n.id === m.id && n.role === 'tool' && n.toolCallId === m.toolCallId))
          if (replacements.some(m => !m)) throw retentionFailure()
          recovered = transcriptDigest(batch) !== transcriptDigest(replacements)
          batch = replacements
        }
        const plan = guarded ? await retentionPlan(this, ts, signal, { results: batch }) : undefined
        mustStop = recovered || !!plan?.unsafe || !!plan && (plan.fresh >= plan.local || plan.fresh + plan.output >= plan.provider)
        const large = canProject ? batch.filter(message =>
          message.content.reduce((size, p) => size + (p.type === 'text' ? Buffer.byteLength(p.text) : 0), 0) > stepByteLimit('tool')) : []
        if (guarded && large.length) mustStop = true
        const planned = guarded && (mustStop || (plan.needsSummary && engine?.config?.auto !== false))
        receipts = large.length || planned || (canCompact && !preceding && !guarded)
          ? nativeSettledResults(events, after, ts.toolTracker, tools,
            this.acpCaps?.promptCapabilities?.image === true, { project: !!large.length || planned, preceding })
          : undefined
        if ((large.length || planned) && !receipts) return await resumeOriginal()
        if (receipts) {
          if (recovered) for (const receipt of receipts) receipt.message = batch.find(m => m.toolCallId === receipt.id)
          if (this._nativeHasRunningTasks()) return await resumeOriginal()
          admittedUpdates = ts.updateTail
          if (guarded && (planned || large.length)) {
            // Commit all terminal receipts before retiring. Once the hook is
            // terminated, no exit may release the old model request.
            const digest = transcriptDigest(this.session.deriveMessages())
            const version = this._surfaceVersion()
            await this._service('sessions').flush(this.session)
            signal.throwIfAborted()
            if (!owns() || originalStopped) throw retentionFailure()
            this._assertSurface(digest, version)
            this._assertSettled()
            retiring = true
            gate.terminate()
            const stopped = await waitForHandoff(settled, 5_000, signal)
            if (stopped?.value?.stopReason !== 'end_turn' || !gate.retire()) throw new Error('AGY did not acknowledge retirement of the held prompt')
            gateRetired = true
            gate.release()
            await ts.updateTail
            this._assertSurface(digest, version)
            if (!owns()) throw new Error('AGY changed during invocation termination')
            this._assertSettled()
            // A repaired attachment may have replaced a result seq, changing
            // both its cost and the inclusive range accepted by compactRegion.
            const repaired = await this._repairHistory(signal)
            const current = repaired ? await retentionPlan(this, ts, signal, { results: batch }) : plan
            if (current.needsSummary && !current.rebuild) {
              before = this.session.surface.replaceGeneration
              committed = await this._compactPlanned(ts, current, signal, receipts)
              if (committed) ts.compactedBetweenTools = true
              const updated = await retentionPlan(this, ts, signal)
              if (updated.fresh >= updated.local || updated.fresh + updated.output >= updated.provider) throw retentionFailure()
            }
            if (!owns()) throw new Error('AGY changed while compacting the held batch')
            this._assertSettled()
            splitHistory = this.session.deriveMessages()
            if (!large.length) break
          }
          if (large.length) {
            // Check every current id and its exact payload. A large result
            // imported on a previous turn cannot trigger another handoff.
            splitHistory = this.session.deriveMessages()
            prepared = await prepareHistory(splitHistory, this._imageResolver(signal), {
              filterText: (text, role) => stripHarnessDevContextFromText(text, { role }),
            })
            signal.throwIfAborted()
            if (!owns() || (originalStopped && !gateRetired) || transcriptDigest(this.session.deriveMessages()) !== prepared.digest) {
              throw new Error('AGY history changed while projecting current tool results')
            }
            for (const message of large) {
              const sha = createHash('sha256').update(message.content.map(p => p.text ?? '').join('')).digest('hex')
              if (!prepared.projection.groups.some(g => g.role === 'tool' && g.callId === message.toolCallId &&
                  g.isError === !!message.isError && g.sha256 === sha)) {
                throw new Error('AGY cannot verify the oversized tool result on the retained surface')
              }
            }
            break
          }
          // Validate the batch before the preset can mutate the surface.
          if (this.canImport) await prepareHistory(this.session.deriveMessages(), this._imageResolver(signal))
          else await nativeReplayPrompt([], nativeSettledNotice(receipts, [], makeMessageId()), this._imageResolver(signal))
          signal.throwIfAborted()
          if (!owns() || originalStopped) return await resumeOriginal()
          if (await compact(tools)) break
          before = undefined
        }
        if (!canProject || !owns() || signal.aborted || !gate.advance?.()) return await resumeOriginal()
        preceding += tools.length
        after = this.session.snapshotEvents().length
        admittedUpdates = undefined
        ts.handoff = false
      }
      const commandsAtGate = calls().filter(e => e.data.name === 'bash')
      if (!tools && (!canCompact || calls().some(e => e.data.name !== 'bash') || !commandsAtGate.length || commandsAtGate.length > 32)) {
        return await resumeOriginal()
      }
      const prepareCandidate = async (history, projection) => {
        const binding = this.launchPolicy
        const overlay = this._buildOverlay(binding)
        const params = this._sessionParams(binding.cwd, overlay)
        const fresh = !history && beforeSessionCreation(this._nativeProfile())
        const create = history ? this._loadHistory(conn, params, history, signal, 30_000, projection)
          : conn.request('session/new', params, overlapped ? null : 3_000)
        const candidate = overlapped ? await waitForHandoff(create, 3_000, signal) : await create
        if (!candidate && overlapped) {
          // A local timeout does not cancel session/new. Keep the late handle
          // leased, then close it after the original commands have settled.
          void create.then(async late => {
            const id = late?.sessionId
            if (!id || id === oldId) return
            if (fresh) this._trackNative(id, conn, fresh(id))
            await settled
            if (this.conn === conn) await this._closeNativeSession(conn, id)
          }).catch(() => {})
        }
        if (typeof candidate?.sessionId !== 'string' || !candidate.sessionId || candidate.sessionId === oldId) throw new Error('AGY did not create a distinct continuation session')
        candidateId = candidate.sessionId
        if (fresh) this._trackNative(candidateId, conn, fresh(candidateId))
        candidateReceipt = candidate.receipt
        signal.throwIfAborted()
        options = normalizeConfigOptions(candidate.configOptions, candidate.modes)
        const configure = this._syncModelToLiveAcp(conn, candidateId, options, { strict: true,
          ...(overlapped ? { requestTimeout: null } : {}) })
        if (!overlapped) await configure
        else if (!(await waitForHandoff(configure.then(() => true), 3_000, signal))) {
          candidateId = undefined
          throw new Error('AGY candidate did not confirm its model in time')
        }
      }
      if (overlapped) {
        before = this.session.surface.replaceGeneration
        const checkpoint = await engine.compactIfNeeded(this, 'pressure', signal)
        committed = this.session.surface.replaceGeneration !== before
        if (!checkpoint && !committed) return await resumeOriginal()
        ts.handoffCommitted = true
        await this._service('sessions').flush(this.session)
        signal.throwIfAborted()
        if (!owns()) throw new Error('AGY changed while preparing a compacted continuation')
        await prepareCandidate()
        signal.throwIfAborted()
        marker = `agy2dsh-handoff-${randomUUID()}`
        pendingNotice = nativeTaskHandoffMessage(commandsAtGate.map(e => ({ id: e.data.callId })), makeMessageId(), { marker, pending: true })
        const pendingReplay = await nativeReplayPrompt(this.session.deriveMessages(), pendingNotice, this._imageResolver(signal))
        signal.throwIfAborted()
        if (!owns()) throw new Error('AGY changed while preparing candidate history')
        gate.routeCandidate(marker)
        ts.candidateWaiting = candidateId
        ts.candidateTool = false
        ts.candidateText = ''
        const early = conn.request('session/prompt', { sessionId: candidateId, prompt: markGeneration(pendingReplay, ts) }, null)
        const ack = await waitForHandoff(early, 10_000, signal)
        if (!ack) {
          gate.blockCandidate()
          if (!signal.aborted && this.conn === conn) conn.notify('session/cancel', { sessionId: candidateId })
          const done = await waitForHandoff(early.then(() => true, () => true), 3_000)
          if (!done) candidateId = undefined // Leave an unconfirmed handle alone while the original tasks drain.
        }
        ts.candidateWaiting = undefined
        const candidateError = finalApiError(ts.candidateText)
        if (candidateError) throw candidateError
        if (ack?.stopReason !== 'end_turn' || ts.candidateTool || !ts.candidateText.trim() || !gate.candidateAcknowledged()) {
          throw new Error('AGY candidate did not acknowledge the waiting task without tools')
        }
        candidateAckText = ts.candidateText
        signal.throwIfAborted()
      }
      // No synthetic deadline here: the held generation and the configured ACP
      // prompt timeout are the bound. A real task may run longer than 15s, and
      // cancelling it early terminates the command (verified with real AGY).
      while (!tools && !signal.aborted) {
        await ts.updateTail
        const events = this.session.snapshotEvents()
        const commands = calls().filter(e => e.data.name === 'bash')
        if (!owns() || commands.length > 32 || !commands.length || (overlapped && (commands.length !== commandsAtGate.length || calls().length !== commands.length))) break
        receipts = commands.map(e => nativeCommandReceipt(events, after, e.data.callId))
        if (receipts.every(Boolean) && ts.toolTracker.allSettled() && !this._nativeHasRunningTasks()) {
          if (Buffer.byteLength(JSON.stringify(receipts)) > 64 * 1024) receipts = undefined
          break
        }
        if (ts.toolTracker.allSettled() && receipts.some((r, i) => !r && events.slice(after).some(e =>
          e.type === 'tool/result' && e.data.message.toolCallId === commands[i].data.callId))) {
          receipts = undefined
          break
        }
        receipts = undefined
        await delay(25, undefined, { signal })
        // The prompt ended before a terminal receipt: this turn has no handoff.
        // Always disarm the transport gate, otherwise it would hold a later turn.
        if (originalStopped) {
          if (committed) throw new Error('AGY original prompt stopped before proving all task results')
          return await resumeOriginal()
        }
      }
      signal.throwIfAborted()
      if (!receipts || !owns()) {
        if (committed) throw new Error('AGY could not verify the original task results for the continuation')
        return await resumeOriginal()
      }
      if (!tools && !candidateId && !this.canImport) await prepareCandidate()
      signal.throwIfAborted()
      if (!owns() || this._nativeHasRunningTasks()) {
        if (committed) throw new Error('AGY original task ownership changed after compaction')
        return await resumeOriginal()
      }
      if (!tools && !overlapped && !(await compact(false))) return await resumeOriginal()
      const checkpoint = latestNativeCheckpoint(this.session)
      ts.handoffCommitted = true
      if (!splitHistory) ts.compactedBetweenTools = true
      const retained = overlapped ? null : splitHistory ?? this.session.deriveMessages()
      const continuation = tools ? nativeSettledNotice(receipts, retained, makeMessageId()) : nativeTaskHandoffMessage(receipts, makeMessageId())
      const recordContinuation = () => this.session.append('developer/message', { turn: ts.turn, step: ts.step,
        message: { ...continuation, role: 'developer', source: { kind: 'agy-native-handoff' } } }, { surfaceOp: 'append' })
      // A failed Stop, rebind or replay still needs to recover any results
      // that the just-committed checkpoint no longer retains verbatim.
      if (tools) recordContinuation()
      const expectedSurface = tools && transcriptDigest(this.session.deriveMessages())
      const expectedVersion = this._surfaceVersion()
      const projection = this.canImport && !overlapped && projectPrompt(
        await toAcpPromptBlocks(continuation, this._service('attachments'), signal), continuation.id,
        Buffer.byteLength(promptText(markGeneration([], ts))), 'developer',
      )
      const project = projection && (retained.length > 0 || projection.promptParts)
      const replay = overlapped ? continuation.content : projection ? projection.prompt
        : await nativeReplayPrompt(retained, continuation, this._imageResolver(signal))
      if (this.canImport) checkStepBudget('user', promptText(markGeneration(replay, ts)))
      await this._service('sessions').flush(this.session)
      signal.throwIfAborted()
      if (!owns() || this._nativeHasRunningTasks() || (tools && originalStopped && !gateRetired)) throw new Error('AGY changed while preparing a compacted continuation')

      // Require the official Stop acknowledgement as well as end_turn. A
      // normal end_turn alone cannot prove that PreInvocation terminated.
      if (!gateRetired) {
        retiring = true
        if (tools) gate.terminate()
        else conn.notify('session/cancel', { sessionId: oldId })
        const old = await waitForHandoff(settled, 3_000, signal)
        if (old?.value?.stopReason !== (tools ? 'end_turn' : 'cancelled') || (tools && !gate.retire())) {
          throw new Error('AGY did not acknowledge retirement of the held prompt')
        }
        const retireWait = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
        while (!gate.retire()) {
          retireWait.throwIfAborted()
          await delay(25, undefined, { signal: retireWait })
        }
        gateRetired = true
      }
      if (tools || !candidateId) {
        if (tools) gate.release()
        signal.throwIfAborted()
        if (!owns()) throw new Error('AGY changed during invocation termination')
        if (projection?.promptParts) {
          projection.promptRole = 'developer'
          projection.promptMessage = { ...continuation, role: 'developer' }
        } else if (prepared) projection.prepared = prepared
        await prepareCandidate(project ? retained : undefined, projection)
        signal.throwIfAborted()
        if (!owns() || this._nativeHasRunningTasks()) throw new Error('AGY changed after stopping the previous invocation')
      }
      // The old prompt has already acknowledged retirement. A close error
      // leaves an inert, persistable conversation but must not undo the switch.
      await this._closeNativeSession(conn, oldId)
      signal.throwIfAborted()
      await ts.updateTail
      if (tools && !owns()) throw new Error('AGY changed during continuation binding')
      if (ts.pendingWarning) this._flushText(ts)
      this._finalizeStep(ts)
      this.session.append('step/end', { turn: ts.turn, step: ts.step })
      ts.step++
      Object.assign(ts, { attemptId: makeAttemptId(), revision: ++this.streamRevision, chunkIndex: 0, streamStarted: false,
        text: '', reasoning: '', streamRecords: [], settled: false, toolTracker: createToolTracker() })
      this.session.append('step/start', { turn: ts.turn, step: ts.step })
      // Record the host-supplied contextual notice, never a synthetic tool result.
      if (pendingNotice) {
        const status = nativeTaskHandoffMessage(commandsAtGate.map(e => ({ id: e.data.callId })), pendingNotice.id, { pending: true })
        this.session.append('developer/message', { turn: ts.turn, step: ts.step,
          message: { ...status, role: 'developer', source: { kind: 'agy-native-handoff' } } }, { surfaceOp: 'append' })
        this.session.append('assistant/message', { turn: ts.turn, step: ts.step,
          message: { id: makeMessageId(), role: 'assistant', source: { kind: 'model', provider: ts.selectedModel.provider, model: ts.selectedModel.model },
            content: [{ type: 'text', text: candidateAckText }] }, stream: [] }, { surfaceOp: 'append' })
      }
      if (!tools) recordContinuation()
      await this._service('sessions').flush(this.session)
      signal.throwIfAborted()
      if (tools) this._assertSurface(expectedSurface, expectedVersion)
      const saved = this._persistState({ nativeId: candidateId, generation: this.generation + 1,
        appliedCompactionId: checkpoint?.id ?? this.appliedCompactionId, nativeContextDirty: true,
        nativeReplayPending: !candidateReceipt, nativeImport: candidateReceipt ?? null, nativeCheckpoint: null,
        acceptedNativeCheckpoint: null,
        previousNativeIds: [...this.previousNativeIds, { nativeId: oldId, generation: this.generation, binding: this.binding,
          compactionId: checkpoint?.id ?? null }] })
      this.nativeId = candidateId
      this.generation++
      this.appliedCompactionId = checkpoint?.id ?? this.appliedCompactionId
      this.previousNativeIds = saved.previousNativeIds
      this.configOptions = this.binding.provider === AGY_PROVIDER_ID ? options : []
      this.nativeReplayPending = !candidateReceipt
      this.nativeImport = candidateReceipt ?? null
      this.nativeCheckpoint = null
      this.acceptedNativeCheckpoint = null
      switched = true
      const eventOffset = this.session.snapshotEvents().length
      const next = conn.request('session/prompt', { sessionId: candidateId, prompt: markGeneration(replay, ts) }, promptTimeout,
        { resetOnActivity: promptTimeout !== null })
      if (tools && canProject && this.invocationHooks) {
        ts.handoff = false
        return this._continueAtGeneration({ conn, turnState: ts, prompt: next, stepBarrier, eventOffset, ownerSeq, signal, promptTimeout })
      }
      return await next
    } catch (error) {
      committed ||= before !== undefined && this.session.surface.replaceGeneration !== before
      ts.handoffCommitted ||= committed
      if (!mustStop && !(error instanceof CompactionFailure) && !splitHistory && !committed && !retiring && !signal.aborted) return await resumeOriginal()
      if (gate.terminate) {
        if (!switched && !gateRetired && this.conn === conn) {
          if (!retiring && !signal.aborted) {
            try { gate.terminate() } catch { conn.notify('session/cancel', { sessionId: oldId }) }
          }
          if (!await waitForHandoff(settled, 3_000)) conn.close?.()
        }
        throw error
      }
      if (!retiring && this.conn === conn && !signal.aborted) {
        // A failed candidate must not kill still-running native tools. Keep
        // the original generation parked while the known tools finish.
        while (!signal.aborted && this.conn === conn) {
          await ts.updateTail
          const events = this.session.snapshotEvents()
          const commands = calls().filter(e => e.data.name === 'bash')
          if (commands.length && commands.every(e => nativeCommandResult(events, after, e.data.callId)) &&
              ts.toolTracker.allSettled() && !this._nativeHasRunningTasks()) break
          if (originalStopped) break
          await delay(25)
        }
        if (!signal.aborted && this.conn === conn) conn.notify('session/cancel', { sessionId: oldId })
      }
      // Never release a stale generation after durable surface mutation.
      if (!switched && !gateRetired && this.conn === conn) {
        const stopped = await waitForHandoff(settled, 3_000)
        if (stopped?.value?.stopReason === 'cancelled') {
          const drained = AbortSignal.timeout(3000)
          while (!gate.retire() && !drained.aborted) await delay(25)
          if (drained.aborted) conn.close?.()
        } else conn.close?.()
      }
      throw error
    } finally {
      if (gate.terminate) gate.release()
      ts.candidateWaiting = undefined
      if (!switched && candidateId && this.conn === conn) {
        await this._closeNativeSession(conn, candidateId)
      }
      ts.handoff = false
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
    ts.streamRecords.push({ type: 'chunk', time: now, chunk })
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
    ts.streamRecords.push({ type: 'chunk', time: now, chunk })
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
    if (content.length === 0 && ts.usage) {
      ts.streamRecords.push({ type: 'chunk', time: Date.now(), chunk: { type: 'usage', usage: ts.usage } })
    }
    if (content.length === 0 && !ts.streamStarted && !ts.usage) return

    if (content.length > 0) {
      const event = this.session.append('assistant/message', {
        turn: ts.turn,
        step: ts.step,
        message: {
          id: makeMessageId(),
          role: 'assistant',
          content,
          source: {
            kind: 'model',
            provider: ts.selectedModel.provider,
            model: ts.selectedModel.model,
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
    } else if (ts.streamStarted || ts.usage) {
      const event = this.session.append('assistant/attempt', {
        turn: ts.turn,
        step: ts.step,
        stream: ts.streamRecords,
      })
      if (ts.streamStarted) this._emitAssistantStream?.({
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

  async _appendToolResult(ts, toolEvent) {
    if (/agent|task/i.test(toolEvent.meta?.agy?.name ?? toolEvent.name)) ts.needsSourceRefs = true
    const isError = toolEvent.isError === true
    const text = toolEvent.text || (isError ? 'Tool ' + toolEvent.name + ' ' + (toolEvent.errorCode || 'failed') : 'OK')
    const parts = toolEvent.parts?.length ? toolEvent.parts : [{ type: 'text', text }]
    const { content, unresolved } = await projectToolImages(parts, this, ts, isError)
    // Preview MCP jobs live in the workspace-specific stdio server, outside
    // AGY's own tasks directory. Keep that worker until its output is read.
    if (!isError && this.policy.presetId === 'agy-optimized-preview') {
      const name = toolEvent.meta?.agy?.name ?? toolEvent.name
      const tool = /^mcp_e2_(?:[a-f0-9]+_)?(bash|pwsh|job_output)$/.exec(name)?.[1]
      if (tool) for (const part of content) {
        if (part.type !== 'text') continue
        let job
        try { job = JSON.parse(part.text) } catch { continue }
        if (tool === 'job_output' && job?.running === false) {
          this.previewJobs.delete(job.id)
          if (this.status === 'idle') this._armIdleStop()
        }
        else if (job?.status === 'running' && job.jobId) this.previewJobs.add(job.jobId)
      }
    }
    this.session.append('tool/result', {
      turn: ts.turn,
      step: ts.step,
      message: {
        id: makeMessageId(),
        role: 'tool',
        source: { kind: 'tool', callId: toolEvent.callId },
        toolCallId: toolEvent.callId,
        toolName: toolEvent.name,
        content,
        isError,
      },
      ...(isError ? { error: { name: 'ToolError', code: toolEvent.errorCode || 'TOOL_FAILED', reason: text } } : {}),
      ...(toolEvent.meta || unresolved.length ? { meta: { ...toolEvent.meta,
        ...(this._guarded() && toolEvent.meta?.agy && this.nativeId ? { agy: { ...toolEvent.meta.agy, nativeId: this.nativeId } } : {}),
        ...(unresolved.length ? { unresolvedAcpImages: unresolved } : {}) } } : {}),
    }, { surfaceOp: 'append' })
  }

  _observeExternalUsage(turn, usage, context) {
    if (turn !== this._activeTurn || !turn.acceptingUpdates) return
    const totals = turn.external.usage ??= {}
    for (const [key, value] of Object.entries(usage)) {
      if (Number.isFinite(value)) totals[key] = (totals[key] ?? 0) + value
    }
    const { provider, model } = turn.selectedModel
    const usedTokens = usage.totalTokens ?? usage.inputTokens + (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0) + usage.outputTokens
    this.nativeStatus = { ...this.nativeStatus, provider, model, usedTokens,
      contextWindow: context?.contextWindow, updatedAt: Date.now() }
  }

  _onAcpUpdate(params) {
    const active = this._activeTurn
    if (params?.sessionId && params.sessionId === active?.candidateWaiting) {
      const update = params.update
      if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') active.candidateTool = true
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
        active.candidateText = (active.candidateText + update.content.text).slice(0, 8192)
      }
      return
    }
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
      if (this.binding.provider !== AGY_PROVIDER_ID) return
      const selected = ts?.selectedModel ?? (this.binding.model ? this.binding : this._selectedModel)
      if (selected.provider !== AGY_PROVIDER_ID || !selected.model) return
      const used = Number(update.used)
      const size = Number(update.size)
      if (Number.isSafeInteger(size) && size > 0) {
        this._lastContextWindow = { model: selected.model, size }
        this._service('agy2dsh')?.observeContextWindow?.(selected.model, size)
      }
      const effectiveWindow = this._lastContextWindow?.model === selected.model ? this._lastContextWindow.size : undefined
      if (Number.isFinite(used) && used >= 0 && effectiveWindow) {
        this.nativeStatus = { ...this.nativeStatus, provider: selected.provider, model: selected.model,
          usedTokens: Math.round(used), contextWindow: effectiveWindow, updatedAt: Date.now() }
        const route = { provider: selected.provider, model: selected.model, contextWindow: effectiveWindow }
        const key = JSON.stringify(route)
        if (this._contextRouteKey !== key) {
          this.session.append('request/context', route)
          this._contextRouteKey = key
        }
      }
      return
    }

    if (update.sessionUpdate === 'config_option_update') {
      if (this.binding.provider !== AGY_PROVIDER_ID) return
      this.configOptions = normalizeConfigOptions(update.configOptions)
      return
    }
    if (update.sessionUpdate === 'compaction_update' || update.sessionUpdate === 'compaction_summary_chunk') {
      if (!this.policy.compactor.enabled || !ts?.acceptingUpdates) return
      ts.nativeCompacted = true
      this.nativeContextDirty = true
      this.nativeStatus = { ...this.nativeStatus, nativeCompactionObservedAt: Date.now() }
      // AGY summaries are never admitted as replacement DSH messages.
      try { this._persistState() } catch (error) { ts.error ??= error }
      return
    }
    if (['plan', 'session_info_update', 'available_commands_update'].includes(update.sessionUpdate)) {
      this.nativeStatus = { ...this.nativeStatus, [update.sessionUpdate]: update, updatedAt: Date.now() }
      return
    }

    // session/load may replay history. Only newly admitted prompt updates enter DSH.
    if (!ts?.acceptingUpdates) return
    ts.updateTail = ts.updateTail.then(() => this._applyAcpUpdate(ts, update)).catch((error) => {
      ts.error ??= error
      this.historyIncomplete = true
      try { this._persistState() } catch (failure) { ts.error = failure }
    })
  }

  _flushText(ts) {
    if (ts.pendingWarning) {
      this._emitTextDelta(ts, ts.quotaFilter.push(ts.pendingWarning))
      ts.pendingWarning = ''
    }
    this._emitTextDelta(ts, ts.quotaFilter.flush())
  }

  async _applyAcpUpdate(ts, update) {
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      const text = ts.pendingWarning + update.content.text
      const index = this.policy.experimental ? text.length : trailingWarningIndex(text, ts.text)
      ts.pendingWarning = text.slice(index)
      const filtered = ts.quotaFilter.push(text.slice(0, index))
      if (filtered) this._emitTextDelta(ts, filtered)
      return
    }

    if (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
      if (ts.pendingWarning) this._flushText(ts)
      this._emitReasoningDelta(ts, update.content.text)
      return
    }

    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      if (update.sessionUpdate === 'tool_call' && ts.pendingWarning) this._flushText(ts)
      if (update.sessionUpdate === 'tool_call' && (ts.text || ts.reasoning)) {
        // ACP does not expose a reliable inner inference-step boundary.
        // Commit text in order without inventing unmatched DSH step boundaries.
        this._finalizeStep(ts)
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
        const args = typeof emitCall.arguments === 'string' ? emitCall.arguments : JSON.stringify(emitCall.arguments ?? {})
        // AGY owns execution. The mirrored assistant block keeps the DSH
        // surface's tool-call/result pairing valid for stock compaction.
        this.session.append('assistant/message', {
          turn: ts.turn,
          step: ts.step,
          message: {
            id: makeMessageId(),
            role: 'assistant',
            source: { kind: 'model', provider: ts.selectedModel.provider, model: ts.selectedModel.model },
            content: [{ type: 'tool-call', id: emitCall.callId, name: emitCall.name, arguments: args }],
          },
          stream: [],
        }, { surfaceOp: 'append' })
        this.session.append('tool/call', {
          turn: ts.turn,
          step: ts.step,
          callId: emitCall.callId,
          name: emitCall.name,
          arguments: args,
        })
      }
      if (emitResult) {
        await this._appendToolResult(ts, emitResult)
      }
      return
    }
  }

  _onAcpRequest(msg) {
    if (!msg || typeof msg.method !== 'string') return false
    if (msg.params?.sessionId && msg.params.sessionId === this._activeTurn?.candidateWaiting) {
      if (msg.method === 'session/request_permission') { this.conn?.respond(msg.id, CANCEL_OUTCOME); return true }
      if (msg.method === 'elicitation/create') { this.conn?.respond(msg.id, CANCEL_ELICITATION); return true }
    }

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
    const turn = this._activeTurn
    if (turn?.toolTracker) turn.toolTracker.recordPermission(params.toolCall)
    const reason = params.toolCall?.title || `Allow ${toolName}?`
    const allowOnce = options.find((o) => o.kind === 'allow_once')
    const rejectOnce = options.find((o) => o.kind === 'reject_once')
    const selected = (o) => o && typeof o.optionId === 'string'
      ? { outcome: { outcome: 'selected', optionId: o.optionId } } : CANCEL_OUTCOME
    const isCurrent = () => this.conn === conn && this._activeTurn === turn && turn && !this.disposed &&
      (!params.sessionId || params.sessionId === this.nativeId)
    const approval = this._service('approval')
    if (!approval?.request || !isCurrent()) {
      try { conn.respond(msg.id, selected(rejectOnce)) } catch { /* disconnected */ }
      return
    }

    const reqAbort = new AbortController()
    const key = String(msg.id)
    this.pendingPermissions.set(key, { abort: () => reqAbort.abort() })
    try {
      const outcome = await approval.request({ agent: this, toolName, callId, reason, signal: reqAbort.signal })
      const result = reqAbort.signal.aborted || !isCurrent()
        ? CANCEL_OUTCOME
        : outcome === 'allowed-once' ? selected(allowOnce)
          : outcome === 'rejected' ? selected(rejectOnce) : CANCEL_OUTCOME
      if (result.outcome.optionId === rejectOnce?.optionId && rejectOnce) {
        turn.toolTracker?.markPermissionOutcome(callId, true)
      }
      conn.respond(msg.id, result)
    } catch {
      try { conn.respond(msg.id, CANCEL_OUTCOME) } catch { /* disconnected */ }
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

  _recordRequestHeader() {
    const current = this.session.requestHeader?.()
    const external = this._activeTurn?.external
    const selected = external?.resolved ?? this._activeTurn?.selectedModel ?? this._selectedModel
    const config = {
      provider: selected.provider,
      model: selected.model,
      ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}),
    }
    const defaultEffort = external?.adapterDefaults?.reasoningEffort === true
    if (current?.config?.provider !== config.provider || current.config.model !== config.model ||
        current.config.reasoningEffort !== config.reasoningEffort || Boolean(current.adapterDefaults?.reasoningEffort) !== defaultEffort) {
      this.session.append('request/header', {
        header: { config, ...(defaultEffort ? { adapterDefaults: { reasoningEffort: true } } : {}) },
        reason: current ? 'change' : 'initial',
      })
    }
    if (external?.contextWindow) {
      const route = { provider: config.provider, model: config.model, contextWindow: external.contextWindow }
      const key = JSON.stringify(route)
      if (this._contextRouteKey !== key) this.session.append('request/context', route)
      this._contextRouteKey = key
    }
  }

  _imageResolver(signal) {
    return async (ref) => {
      const store = this._service('attachments')
      if (!store?.readImage) throw new Error('DSH attachment store unavailable')
      const stored = await store.readImage(ref, signal)
      return { data: Buffer.from(stored.data).toString('base64'), mimeType: stored.ref?.mediaType ?? ref.mediaType }
    }
  }

  async _rebindCompactedSession(conn, signal, projection, pendingUser) {
    const promptParts = projection?.promptParts
    if (!this.policy.compactor.enabled) return
    const checkpoint = latestNativeCheckpoint(this.session)
    // Adopt an unconsumed legacy replay after an upgrade, even when the
    // compaction itself was committed by a previous plugin version.
    const migrate = this.canImport && this.nativeReplayPending && !this.nativeImport
    if (!promptParts && !migrate && !this.nativeContextDirty && (!checkpoint || checkpoint.id === this.appliedCompactionId)) return
    const engine = this._compactionEngine()
    if (this.historyIncomplete) throw await compactionFailure(new Error('AGY history mirror is incomplete'), engine, this)
    const assertDrained = () => {
      if (this._nativeHasRunningTasks()) throw new Error('AGY still has running or unreadable background tasks; keep the old session and retry after drain')
    }
    if (typeof this.session.deriveMessages !== 'function') throw await compactionFailure(new Error('DSH history unavailable'), engine, this)

    const oldId = this.nativeId
    const oldGeneration = this.generation
    const oldCompactionId = this.appliedCompactionId
    const oldPrevious = this.previousNativeIds
      const oldOptions = this.configOptions
      const oldCheckpoint = this.nativeCheckpoint
      const oldAcceptedCheckpoint = this.acceptedNativeCheckpoint
      const oldImport = this.nativeImport
    const oldPending = this.nativeReplayPending
    const oldDirty = this.nativeContextDirty
    let candidateId
    try {
      signal.throwIfAborted()
      assertDrained()
      // Validate the full retained surface and attachments before committing a binding.
      const surface = this.session.deriveMessages()
      const retainedDigest = transcriptDigest(surface)
      const retainedVersion = this._surfaceVersion()
      if (pendingUser && surface.at(-1)?.id !== pendingUser.id) throw retentionFailure()
      const retained = pendingUser ? surface.slice(0, -1) : surface
      const project = this.canImport && (retained.length > 0 || Boolean(promptParts))
      if (!project) await nativeReplayPrompt(retained, null, this._imageResolver(signal))
      const cwd = this.launchPolicy.cwd
      const overlay = this._buildOverlay(this.launchPolicy)
      const params = this._sessionParams(cwd, overlay)
      const fresh = !project && beforeSessionCreation(this._nativeProfile())
      const candidate = project ? await this._loadHistory(conn, params, retained, signal, 30_000, projection)
        : await conn.request('session/new', params, 30_000)
      if (typeof candidate?.sessionId !== 'string' || !candidate.sessionId || candidate.sessionId === oldId) {
        throw new Error('AGY did not return a distinct rebind candidate')
      }
      candidateId = candidate.sessionId
      if (fresh) this._trackNative(candidateId, conn, fresh(candidateId))
      signal.throwIfAborted()
      const options = normalizeConfigOptions(candidate.configOptions, candidate.modes)
      await this._syncModelToLiveAcp(conn, candidateId, options, { strict: true })
      signal.throwIfAborted()
      if (this.conn !== conn || this.disposed) throw new Error('AGY disconnected during rebind')
      assertDrained()
      this._assertSurface(retainedDigest, retainedVersion)

      this.nativeId = candidateId
      this.generation = oldGeneration + 1
      this.appliedCompactionId = checkpoint?.id ?? null
      this.nativeCheckpoint = null
      this.acceptedNativeCheckpoint = null
      this.nativeImport = candidate.receipt ?? null
      this.nativeReplayPending = !project
      this.nativeContextDirty = false
      this.previousNativeIds = [...oldPrevious, { nativeId: oldId, generation: oldGeneration, binding: this.binding, compactionId: checkpoint?.id ?? null }]
      this.configOptions = this.binding.provider === AGY_PROVIDER_ID ? options : []
      this._persistState()
      // Closing the old ACP handle does not delete its persisted conversation.
      await this._closeNativeSession(conn, oldId)
    } catch (error) {
      this.nativeId = oldId
      this.generation = oldGeneration
      this.appliedCompactionId = oldCompactionId
      this.previousNativeIds = oldPrevious
      this.configOptions = oldOptions
      this.nativeCheckpoint = oldCheckpoint
      this.acceptedNativeCheckpoint = oldAcceptedCheckpoint
      this.nativeImport = oldImport
      this.nativeReplayPending = oldPending
      this.nativeContextDirty = oldDirty
      if (candidateId) await this._closeNativeSession(conn, candidateId)
      if (promptParts || error.code === 'AGY_STEP_TOO_LARGE' || error.code === 'AGY_STATE_CONFLICT') throw error
      throw await compactionFailure(error, engine, this, 'Compacted history could not be restored')
    }
  }

  _nativeHasRunningTasks() {
    if (this.previewJobs.size) return true
    try {
      return inspectNativeBackgroundTasks(this.nativeId, { geminiDir: this.config.acp.geminiDir, appDataDir: this._appDataDir(), strict: true })
        .some((task) => ['running', 'stopping'].includes(task.status))
    } catch { return true }
  }

  _compactionEngine() {
    return this._service('agentPresets')?.serviceFor?.(this, 'compaction') ?? this._service('compaction')
  }

  async _planAdmission(ts, input, signal) {
    const engine = this._compactionEngine()
    let plan = await retentionPlan(this, ts, signal, { input })
    if (plan.boundary?.classification === 'checkpoint' &&
        !this._matchesAcceptedCheckpoint(this.nativeId, plan.boundary)) {
      const decision = await this._decideNativeCheckpoint(plan.boundary, signal)
      signal.throwIfAborted()
      if (decision === 'keep-agy') {
        const currentDigest = typeof this.session.deriveMessages === 'function'
          ? transcriptDigest(splitSystemAndConversation({ messages: this.session.deriveMessages() }).messages)
          : undefined
        this.acceptedNativeCheckpoint = makeAcceptedCheckpoint(this.nativeId, plan.boundary, currentDigest)
        this.nativeContextDirty = false
        this._persistState()
        plan = await retentionPlan(this, ts, signal, { input })
      } else {
        this._assertSettled()
        this.nativeContextDirty = true
        this.nativeCheckpoint = null
        this.acceptedNativeCheckpoint = null
        this._persistState()
        await this._compactPlanned(ts, { ...plan, unsafe: true, needsSummary: true }, signal)
        return
      }
    }
    ts.retainRequest = plan.unsafe || plan.needsSummary
    if (plan.unsafe && engine?.config?.auto === false) throw retentionFailure()
    if (plan.rebuild) {
      this._assertSettled()
      this.nativeContextDirty = true
      return
    }
    if (plan.needsSummary || plan.unsafe) {
      const changed = await this._compactPlanned(ts, plan, signal)
      if (changed) {
        const updated = await retentionPlan(this, ts, signal, { input })
        if (updated.fresh >= updated.local || updated.fresh + updated.output >= updated.provider) throw retentionFailure()
        return
      }
      if (plan.unsafe || plan.fresh >= plan.local || plan.fresh + plan.output >= plan.provider) throw retentionFailure()
    }
    if (plan.boundary?.classification === 'checkpoint' && this._matchesAcceptedCheckpoint(this.nativeId, plan.boundary)) {
      return
    }
    if (this.session.requestHeader?.()) await this._considerDshCompaction(signal, { beforeTurn: true })
  }

  async _compactPlanned(ts, plan, signal, receipts) {
    const engine = this._compactionEngine()
    if (!engine || engine.config?.auto === false) return false
    this._assertSettled()
    signal.throwIfAborted()
    const before = this.session.surface?.replaceGeneration
    try {
      if (typeof engine.compactRegion === 'function' && this.session.eventAt) {
        const span = compactableSpan(this.session, plan, receipts && ts.userMessage.id, receipts?.map(r => r.id))
        if (!span) return false
        await engine.compactRegion(span.start, span.end, this, signal)
      } else if (receipts && this.session.eventAt) {
        // Without an API to delimit the range, a whole-session compactor
        // could replace the active user. The caller may still rebuild intact.
        return false
      } else if (typeof engine.compactIfNeeded === 'function') {
        await engine.compactIfNeeded(this, plan.unsafe || plan.needsSummary ? 'context-overflow' : 'pressure', signal)
      }
      signal.throwIfAborted()
      if (receipts && !this.session.deriveMessages().some(m => m.id === ts.userMessage.id && transcriptDigest([m]) === transcriptDigest([ts.userMessage]))) {
        throw new Error('Compactor omitted the active user request. Refusing to continue.')
      }
      return this.session.surface?.replaceGeneration !== before
    } catch (error) {
      signal.throwIfAborted()
      throw await compactionFailure(error, engine, this)
    } finally {
      if (before !== this.session.surface?.replaceGeneration) {
        this.nativeContextDirty = true
        this.nativeCheckpoint = null
        await this._service('sessions').flush(this.session)
        this._persistState()
      }
    }
  }

  async _considerDshCompaction(signal, { beforeTurn = false, trigger = 'pressure' } = {}) {
    if (!this.policy.compactor.enabled || signal.aborted || this.historyIncomplete ||
        this.pendingPermissions.size !== 0 || this.pendingQuestions.size !== 0) return
    const engine = this._compactionEngine()
    if (!engine || typeof engine.compactIfNeeded !== 'function' || engine.config?.auto === false || this._nativeHasRunningTasks()) return
    const before = this.session.surface?.replaceGeneration
    try {
      const header = this.session.requestHeader?.()
      const selected = this._activeTurn?.selectedModel ?? this._selectedModel
      if (beforeTurn && header && typeof engine.compactPressure === 'function' &&
          (header.config.provider !== selected.provider || header.config.model !== selected.model)) {
        const config = { provider: selected.provider, model: selected.model,
          ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}) }
        await engine.compactPressure(this, { ...header, config }, signal, true)
      } else {
        await engine.compactIfNeeded(this, trigger, signal)
      }
    } catch (error) {
      signal.throwIfAborted()
      throw await compactionFailure(error, engine, this)
    } finally {
      // Basic may land tool pruning without a summary, or before a summary
      // fails. The native store still contains the unpruned content.
      if (typeof before === 'number' && this.session.surface.replaceGeneration !== before) {
        this.nativeContextDirty = true
        this.nativeCheckpoint = null
        this._persistState()
      }
    }
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this._cancelIdleStop()
    this.cancel({ kind: 'disposed' }, { keepInbox: true })
    try {
      await this._closeAcp()
    } finally {
      // Closing turns and maintenance can still write to the Session until idle.
      await this.whenIdle()
      await Promise.all(this._workerCleanup)
    }
  }
}
