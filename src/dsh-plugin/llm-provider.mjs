/**
 * First-class DSH 0.3.0-rc.2 `LlmAdapter` for `antigravity-acp` (`ctx.llm`).
 *
 * Powers:
 *   - All 4 DSH Native presets (`agy-dsh-standard`, `agy-dsh-ptc`, `agy-dsh-minimal`, `agy-dsh-cordis`)
 *   - All stock DSH presets (`standard`, `ptc`, `minimal`, `cordis`) when selecting an AGY model
 *   - ANY third-party DSH preset/harness, third-party tool, and third-party compactor
 *     running on stock `@deepseek-ai/dsh-agent-loop` (`ReactLoopAgent`)!
 *
 * Also handles dynamic model & thinking-level discovery from real `agy acp`,
 * registers `antigravity-acp` in DSH's configurable-provider & model-discovery
 * directories, and bridges DSH `AttachmentStore` images + `replayState` checkpoints.
 */
import { defaultStandardDeferred } from '../dsh-native/standard-tool-origins.mjs'
import { getPresetDescriptor } from '../harness-groups.mjs'
import { tmpdir } from 'node:os'
import { openAgyAcp } from '../acp/agy-acp.mjs'
import { defaultGeminiDir, resolveAgyBinary } from '../acp/agy-binary.mjs'
import { beforeSessionCreation } from '../acp/conversation-store.mjs'
import { collectConversations } from '../acp/conversation-lifetime.mjs'
import { AgyBridgeHost } from '../acp/agy-bridge-host.mjs'
import { hasNativeGaps } from '../acp/native-sources.mjs'
import { prepareRuntime } from '../acp/compatible-runtime.mjs'
import {
  REPLAY_TEXT_LIMIT,
  countTextLines,
  findToolName,
  planCompactionHandoff,
  reconcileCompactionMessages,
  utf8HeadSlice,
} from '../acp/reconcile.mjs'
import {
  buildSessionCatalogView,
  isCompatibleAgyAgent,
  normalizeConfigOptions,
} from '../acp/agy-protocol-adapter.mjs'
import {
  applyProgressiveDisclosure,
  clearStandardActivatedTools,
  getStandardActivatedTools,
} from '../dsh-native/progressive-tools.mjs'
import { AGY_PROVIDER_ID, nativeCheckpointBinary, resolveSharedConfig } from '../config.mjs'
import { collectFallbackSummary, currentCompactionSelection, trackCompactionRoute } from './compaction-route.mjs'
export { getCompactionFallbackRoute } from './compaction-route.mjs'
import { AGY2DSH_VERSION } from '../version.mjs'
import { createModelCatalog, modelFailure } from './model-catalog.mjs'
import { resolveNativeCheckpointDecision } from './native-checkpoint-policy.mjs'

export const name = 'agy2dsh-llm-provider'
export const inject = ['llm', 'agy2dsh']

const COMPACTION_SAFE_TOKENS_RATIO = 0.85
const COMPACTION_SAFE_REPLAY_RATIO = 0.85
const MIN_SHRINKABLE_TOOL_BYTES = 512
const TOOL_OMISSION_HEAD_BYTES = 180

function estimateMessageBytes(msg) {
  let bytes = 32
  if (typeof msg?.content === 'string') {
    bytes += Buffer.byteLength(msg.content, 'utf8')
  } else if (Array.isArray(msg?.content)) {
    for (const part of msg.content) {
      if (part?.type === 'text' && typeof part.text === 'string') bytes += Buffer.byteLength(part.text, 'utf8')
      else if (part?.type === 'tool-call') bytes += Buffer.byteLength(String(part.arguments ?? ''), 'utf8') + 64
      else if (part?.type === 'image') bytes += Number(part.attachment?.bytes) || Buffer.byteLength(String(part.data ?? ''), 'utf8')
    }
  }
  return bytes
}

function estimateCompactionTokens(options) {
  const systemBytes = typeof options?.system === 'string' ? Buffer.byteLength(options.system, 'utf8') : 0
  const messages = Array.isArray(options?.messages) ? options.messages : []
  let totalBytes = systemBytes
  for (const msg of messages) totalBytes += estimateMessageBytes(msg)
  return { totalBytes, estimatedTokens: Math.ceil(totalBytes / 4) }
}

function extractToolText(msg) {
  if (typeof msg?.content === 'string') {
    return { kind: 'string', text: msg.content, bytes: Buffer.byteLength(msg.content, 'utf8'), nonTextBlocks: [] }
  }
  if (!Array.isArray(msg?.content)) return null
  const textParts = []
  const nonTextBlocks = []
  for (const part of msg.content) {
    if (part?.type === 'text' && typeof part.text === 'string') textParts.push(part.text)
    else nonTextBlocks.push(part)
  }
  if (textParts.length === 0) return null
  const text = textParts.join('\n')
  return { kind: 'blocks', text, bytes: Buffer.byteLength(text, 'utf8'), nonTextBlocks }
}

function buildOmittedToolPlaceholder({ toolName, isError, totalBytes, totalLines, text }) {
  const head = utf8HeadSlice(text, TOOL_OMISSION_HEAD_BYTES, { preferLineBreak: false })
    .replace(/\s+/g, ' ')
    .trim()
  const status = isError ? 'error' : 'ok'
  const header = `[Tool output omitted during compaction to fit AGY context window: tool=${toolName}, status=${status}, original=${totalBytes} bytes (${totalLines} lines).]`
  return head ? `${header}\nHead excerpt: ${head}...` : header
}

/**
 * Codex-style compaction budget trimming: replace the largest plain-text `tool`
 * outputs (from largest to smallest) with compact metadata + short head excerpt
 * placeholders while preserving every legal tool-call / tool-result pair, until
 * the estimated request fits within `targetTokens` / `targetBytes`.
 */
export function shrinkCompactionToolOutputs(options, { targetTokens = Infinity, targetBytes = Infinity, shrinkAll = false } = {}) {
  const messages = Array.isArray(options?.messages) ? options.messages : []
  const initial = estimateCompactionTokens(options)
  const overBudget = initial.estimatedTokens > targetTokens || initial.totalBytes > targetBytes
  if (!shrinkAll && !overBudget) {
    return {
      messages,
      shrunkCount: 0,
      remainingShrinkable: 0,
      bytesSaved: 0,
      estimatedTokens: initial.estimatedTokens,
      totalBytes: initial.totalBytes,
    }
  }

  const candidates = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg?.role !== 'tool') continue
    const extracted = extractToolText(msg)
    if (!extracted || extracted.bytes < MIN_SHRINKABLE_TOOL_BYTES) continue
    const callId = msg.toolCallId ?? msg.source?.callId
    const toolName = msg.toolName || findToolName(messages, callId)
    const placeholder = buildOmittedToolPlaceholder({
      toolName,
      isError: Boolean(msg.isError),
      totalBytes: extracted.bytes,
      totalLines: countTextLines(extracted.text),
      text: extracted.text,
    })
    const placeholderBytes = Buffer.byteLength(placeholder, 'utf8')
    const saved = extracted.bytes - placeholderBytes
    if (saved <= 0) continue
    candidates.push({ index: i, msg, extracted, placeholder, saved })
  }

  candidates.sort((a, b) => b.saved - a.saved)

  let currentBytes = initial.totalBytes
  let shrunkCount = 0
  let bytesSaved = 0
  const nextMessages = messages.slice()

  for (const item of candidates) {
    if (!shrinkAll && Math.ceil(currentBytes / 4) <= targetTokens && currentBytes <= targetBytes) break
    const replacementContent = item.extracted.kind === 'string'
      ? item.placeholder
      : [{ type: 'text', text: item.placeholder }, ...item.extracted.nonTextBlocks]
    nextMessages[item.index] = { ...item.msg, content: replacementContent }
    currentBytes -= item.saved
    bytesSaved += item.saved
    shrunkCount++
  }

  return {
    messages: shrunkCount > 0 ? nextMessages : messages,
    shrunkCount,
    remainingShrinkable: candidates.length - shrunkCount,
    bytesSaved,
    estimatedTokens: Math.ceil(currentBytes / 4),
    totalBytes: currentBytes,
  }
}

function normalizePrimaryChunk(chunk) {
  if (chunk?.type === 'finish' && chunk.reason?.kind === 'error' && chunk.reason.failure?.code === 'AGY_PREFIX_TRIM') {
    return {
      ...chunk,
      reason: {
        ...chunk.reason,
        failure: {
          ...chunk.reason.failure,
          code: 'CONTEXT_WINDOW_EXCEEDED',
          details: { ...(chunk.reason.failure.details ?? {}), agyCode: 'AGY_PREFIX_TRIM' },
        },
      },
    }
  }
  return chunk
}

const INIT_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: { elicitation: { form: {} } },
  clientInfo: { name: 'agy2dsh', version: AGY2DSH_VERSION },
}

export const FALLBACK_AGY_MODELS = Object.freeze([
  {
    provider: AGY_PROVIDER_ID,
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    inputModalities: ['text', 'image'],
    context: { contextWindow: 1_048_576 },
    systemPromptUpdate: 'in-history',
    reasoning: {
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'Extra High' },
      ],
      defaultEffort: 'high',
    },
  },
  {
    provider: AGY_PROVIDER_ID,
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    inputModalities: ['text', 'image'],
    context: { contextWindow: 1_048_576 },
    systemPromptUpdate: 'in-history',
    reasoning: {
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ],
      defaultEffort: 'high',
    },
  },
  {
    provider: AGY_PROVIDER_ID,
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    inputModalities: ['text', 'image'],
    context: { contextWindow: 1_048_576 },
    systemPromptUpdate: 'in-history',
    reasoning: {
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ],
      defaultEffort: 'medium',
    },
  },
])

function cloneModel(m) {
  return {
    provider: m.provider,
    id: m.id,
    name: m.name,
    ...(m.description ? { description: m.description } : {}),
    ...(m.inputModalities ? { inputModalities: [...m.inputModalities] } : {}),
    ...(m.context ? { context: { contextWindow: m.context.contextWindow } } : {}),
    ...(m.systemPromptUpdate ? { systemPromptUpdate: m.systemPromptUpdate } : {}),
    ...(m.reasoning
      ? {
          reasoning: {
            efforts: m.reasoning.efforts.map((e) => ({ ...e })),
            ...(m.reasoning.defaultEffort ? { defaultEffort: m.reasoning.defaultEffort } : {}),
          },
        }
      : {}),
  }
}

function toCatalogInfo(m, fallback) {
  return {
    provider: m.provider,
    id: m.id,
    name: m.name,
    ...(m.description ? { description: m.description } : {}),
    ...(m.inputModalities ? { inputModalities: [...m.inputModalities] } : {}),
    ...(fallback ? { badge: { tone: 'warning', text: { en: 'Unverified fallback', zh: '备用 · 未验证' } } } : {}),
  }
}

function defaultContextWindowForModel(modelId) {
  if (/^claude-/i.test(modelId)) return 1_000_000
  if (/^gemini-/i.test(modelId)) return 1_048_576
}

export function toDshLlmModels(acpModels = [], observedContextWindows = new Map()) {
  const models = new Map()
  for (const m of Array.isArray(acpModels) ? acpModels : []) {
    if (typeof m?.id !== 'string' || !m.id.trim() || models.has(m.id)) continue
    const contextWindow = observedContextWindows.get(m.id) ?? defaultContextWindowForModel(m.id)
    models.set(m.id, {
      provider: AGY_PROVIDER_ID,
      id: m.id,
      name: m.name || m.id,
      ...(contextWindow ? { context: { contextWindow } } : {}),
      systemPromptUpdate: 'in-history',
      ...(m.description ? { description: m.description } : {}),
      inputModalities: m.imageSupported === true ? ['text', 'image'] : ['text'],
      ...(m.reasoning?.efforts?.length ? { reasoning: m.reasoning } : {}),
    })
  }
  return [...models.values()]
}

async function probeCatalog({
  executable,
  autoInstall = false,
  geminiDir,
  appDataDir,
  stateStore,
  cwd = tmpdir(),
  connect = openAgyAcp,
  signal,
} = {}) {
  let conn
  let sessionId
  let release
  const observedSizes = new Map()
  const cancel = () => conn?.close?.()
  try {
    const bin = executable || (await resolveAgyBinary({ autoInstall }))
    signal?.throwIfAborted()
    conn = connect({
      executable: bin,
      cwd,
      geminiDir,
      appDataDir,
      extraEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: '1' },
      permissionPreset: 'workspace-write',
      onUpdate: (params) => {
        const u = params?.update
        if (u?.sessionUpdate === 'usage_update' && Number.isSafeInteger(u.size) && u.size > 0) {
          observedSizes.set(params.sessionId, u.size)
        }
      },
    })
    signal?.addEventListener('abort', cancel, { once: true })
    const hello = await conn.request('initialize', INIT_PARAMS, 15_000)
    if (!isCompatibleAgyAgent(hello)) return { issue: 'incompatible' }
    const profile = { geminiDir: geminiDir || defaultGeminiDir(), appDataDir }
    const fresh = stateStore?.lease && beforeSessionCreation(profile)
    const created = await conn.request('session/new', { cwd, mcpServers: [] }, 20_000)
    sessionId = created?.sessionId
    if (!sessionId) return { issue: 'failed' }
    if (fresh?.(sessionId)) release = stateStore.lease({ ...profile, nativeId: sessionId, owned: true, kind: 'probe' })
    const options = normalizeConfigOptions(created?.configOptions, created?.modes)
    const view = buildSessionCatalogView({
      options,
      modelsResult: created?.models,
      promptCapabilities: hello?.agentCapabilities?.promptCapabilities ?? {},
      sessionCapabilities: hello?.agentCapabilities?.sessionCapabilities ?? {},
    })
    const observedMap = new Map()
    if (view.config?.model && observedSizes.has(sessionId)) {
      observedMap.set(view.config.model, observedSizes.get(sessionId))
    }
    const models = toDshLlmModels(view.catalog.models, observedMap)
    if (!models.length) return { issue: 'empty' }
    return {
      models,
      observed: observedMap,
      nativeModes: view.catalog.agentPresets,
      defaults: view.config,
      agentInfo: hello.agentInfo,
    }
  } catch (error) {
    return { issue: modelFailure(error) }
  } finally {
    let closed = false
    try {
      if (sessionId) {
        await conn.request('session/close', { sessionId }, 3000)
        closed = true
      }
    } catch { /* retain the lease until a confirmed process exit */ }
    signal?.removeEventListener('abort', cancel)
    try { await conn?.shutdown() } catch { /* ignore */ }
    if (release) {
      const collect = async () => {
        if (release()) await collectConversations(stateStore)
      }
      if (closed) await collect().catch(() => {})
      else if (conn.finished) void conn.finished.then(collect).catch(() => {})
    }
  }
}

export async function probeAgyModelCatalog(options) {
  const result = await probeCatalog(options)
  return result.issue ? null : result
}

export function createAgyLlmAdapter(
  rawConfig = {},
  {
    ctx,
    connect = openAgyAcp,
    enableLiveProbe = true,
    createHost,
    startTransport,
    hostOptions = {},
  } = {},
) {
  const readConfig = () => resolveSharedConfig(ctx, rawConfig)
  const sessionHosts = new Map()
  const auxiliaryHosts = new Set()
  const closing = new Set()
  const auxiliaryWaiters = []
  let activeAuxiliary = 0
  let stopped = false
  const scopedCompactionRequests = new WeakSet()

  async function acquireAuxiliarySlot(signal) {
    signal?.throwIfAborted()
    const limit = readConfig().acp.maxConcurrentAuxiliary
    if (activeAuxiliary < limit) {
      activeAuxiliary++
    } else {
      await new Promise((resolve, reject) => {
        const entry = {
          resolve: () => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          },
          reject: (err) => {
            signal?.removeEventListener('abort', onAbort)
            reject(err)
          },
        }
        const onAbort = () => {
          const idx = auxiliaryWaiters.indexOf(entry)
          if (idx >= 0) auxiliaryWaiters.splice(idx, 1)
          reject(signal.reason ?? Object.assign(new Error('Request was aborted'), { name: 'AbortError' }))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        auxiliaryWaiters.push(entry)
      })
    }
    let released = false
    return () => {
      if (released) return
      released = true
      activeAuxiliary = Math.max(0, activeAuxiliary - 1)
      const currentLimit = readConfig().acp.maxConcurrentAuxiliary
      while (activeAuxiliary < currentLimit && auxiliaryWaiters.length > 0) {
        const next = auxiliaryWaiters.shift()
        activeAuxiliary++
        next.resolve()
      }
    }
  }

  function disposeHost(host, deleteOwned) {
    const done = Promise.resolve().then(() => typeof host.dispose === 'function' ? host.dispose({ deleteOwned }) : host.close()).catch(error => {
      ctx?.get?.('logger')?.warn?.(`agy2dsh: worker disposal failed: ${error.message}`)
    })
    closing.add(done)
    void done.finally(() => closing.delete(done))
    return done
  }
  const catalog = createModelCatalog({
    enabled: enableLiveProbe,
    fallback: FALLBACK_AGY_MODELS,
    readConfig,
    shared: () => getService('agy2dsh'),
    load: loadCatalog,
    changed() {
      try { ctx?.emit?.('llm/models-updated', AGY_PROVIDER_ID) } catch { /* observers cannot veto a completed probe */ }
    },
  })

  function reportModelChunk(options, chunk) {
    if (chunk.type === 'finish') catalog.reportModelOutcome(options.model, chunk.reason)
  }

  /**
   * A missing SQLite checkpoint silently degrades every later request to a full
   * transcript replay, which is exactly where the 150 KB budget fails. Surface the
   * cause once per conversation instead of dropping it in a catch block.
   */
  function reportCheckpointError(error, info) {
    const message = `agy2dsh checkpoint unavailable for ${info?.conversationId ?? 'conversation'}: ${info?.message ?? error?.message ?? error}`
    try {
      if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message)
      else if (typeof ctx?.logger?.debug === 'function') ctx.logger.debug(message)
    } catch {
      /* diagnostics must never break a request */
    }
  }

  function reportWarning(message) {
    if (!message) return
    try {
      const logger = ctx?.logger ?? ctx?.get?.('logger')
      if (typeof logger?.warn === 'function') logger.warn(message)
    } catch {
      /* diagnostics must never break a request */
    }
  }

  async function loadCatalog(config, signal) {
    let releaseSlot
    try {
      releaseSlot = await acquireAuxiliarySlot(signal)
    } catch (error) {
      return { issue: modelFailure(error) }
    }
    try {
    const prepare = connect === openAgyAcp && getService('agy2dsh')?.prepareRuntime
    let runtime
    if (prepare) {
      try { runtime = await prepare() } catch (error) {
        return { issue: error?.code === 'AGY_MISSING' ? 'missing' : 'runtime' }
      }
      if (!runtime?.path) return { issue: 'runtime' }
    }
    return probeCatalog({
      executable: runtime?.path ?? config.acp.executable,
      autoInstall: config.acp.autoInstall,
      geminiDir: config.acp.geminiDir,
      appDataDir: config.acp.appDataDir,
      stateStore: getService('agy2dsh')?.stateStore,
      connect, signal,
    })
    } finally {
      releaseSlot?.()
    }
  }

  function resolveMetadata(provider, id, found) {
    const model = found ? { ...cloneModel(found), provider } : { provider, id, name: id }
    const observed = catalog.windowFor(id, model.context?.contextWindow)
    if (observed) model.context = { contextWindow: observed }
    return model
  }

  function getService(key) {
    if (!ctx) return undefined
    if (typeof ctx.get === 'function') return ctx.get(key)
    return ctx[key]
  }

  function captureSelection(options) {
    if (options.purpose !== 'compaction') return
    const id = options.sessionId
    const owner = () => id ? getService('sessions')?.get?.(id) : undefined
    const session = owner()
    const native = session?.header?.agentPreset === 'agy-native'
    if (!native && options.provider !== AGY_PROVIDER_ID) return
    const state = () => id ? getService('agy2dsh')?.stateStore?.get?.(id) : undefined
    const nativeState = state()
    // The Native agent repairs its authoritative surface before invoking the
    // preset. A compressor may legitimately select a partial, non-prefix span.
    if (native && (nativeState?.historyIncomplete || hasNativeGaps({ messages: options.messages, selection: true, previousReferences: nativeState?.nativeReferences }))) {
      throw new Error('AGY history is incomplete. Repair the mirror before summarizing.')
    }
    return planCompactionHandoff(options, session, nativeState, () => ({ session: owner(), nativeState: state() }))
  }

  // Two well-defined pre-output failures prove that the *whole* selection
  // cannot reach AGY. A single unsplittable argument or an arbitrary provider
  // error must never grant permission to forward history to another route.
  const COMPACTION_REPLAY_OVERFLOW = /^Antigravity CLI conversation replay is \d+ bytes, above the \d+-byte limit\b/i

  function resolveCompactionFallback(config) {
    const provider = config.compactor.fallbackProvider
    const model = config.compactor.fallbackModel
    if (provider && model) return provider === AGY_PROVIDER_ID ? undefined : { provider, model }
    // Unset means "whatever a fresh agent would start on", as long as that route
    // is not AGY itself — falling back to the same budget would change nothing.
    let selection
    try {
      selection = getService('agentDefaultModel')?.currentSelection?.()
    } catch {
      selection = undefined
    }
    const defaultProvider = selection?.provider
    const defaultModel = selection?.model
    if (typeof defaultProvider !== 'string' || typeof defaultModel !== 'string') return undefined
    if (!defaultProvider || !defaultModel || defaultProvider === AGY_PROVIDER_ID) return undefined
    return { provider: defaultProvider, model: defaultModel }
  }

  function compactionFallbackFor(chunk, options) {
    if (options.purpose !== 'compaction' || options.signal?.aborted) return undefined
    if (chunk?.type !== 'finish' || chunk.reason?.kind !== 'error') return undefined
    const { code, message } = chunk.reason.failure ?? {}
    if (code !== 'AGY_PREFIX_TRIM' && (code !== 'CONTEXT_WINDOW_EXCEEDED' || !COMPACTION_REPLAY_OVERFLOW.test(message))) return undefined
    const config = readConfig()
    if (config.compactor.fallbackEnabled === false) return undefined
    return resolveCompactionFallback(config)
  }

  function isCompactionBudgetOverflow(chunk, options) {
    if (options.purpose !== 'compaction' || options.signal?.aborted) return false
    if (chunk?.type !== 'finish' || chunk.reason?.kind !== 'error') return false
    const { code, message } = chunk.reason.failure ?? {}
    return code === 'AGY_PREFIX_TRIM' || (code === 'CONTEXT_WINDOW_EXCEEDED' && COMPACTION_REPLAY_OVERFLOW.test(message))
  }

  async function runEphemeralCompaction(reqOptions, { cwd, resolveImage, handoff }) {
    const ephemeral = buildHost()
    auxiliaryHosts.add(ephemeral)
    const chunks = []
    let text = ''
    let started = false
    let finish
    try {
      for await (const chunk of ephemeral.stream(reqOptions, { cwd, resolveImage, ...(handoff ? { handoff } : {}) })) {
        if (chunk.type === 'finish') {
          handoff?.assertCurrent()
          finish = chunk
          chunks.push(chunk)
          continue
        }
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
          started = true
        } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && !text && typeof chunk.block.text === 'string') {
          text = chunk.block.text
          started = true
        } else if (chunk.type !== 'usage') {
          started = true
        }
        chunks.push(chunk)
      }
    } finally {
      if (auxiliaryHosts.delete(ephemeral)) await disposeHost(ephemeral, true)
    }
    if (finish?.reason?.kind === 'stop' && text.trim().length > 0) {
      return { ok: true, chunks, text: text.trim() }
    }
    return {
      ok: false,
      overflow: !started && isCompactionBudgetOverflow(finish, reqOptions),
      finish,
    }
  }

  function reportCompactionFallback(route, failure) {
    const message = `agy2dsh compaction input rejected by AGY (${failure?.code}); summarizing with ${route.provider}/${route.model}`
    try {
      if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message)
      else if (typeof ctx?.logger?.debug === 'function') ctx.logger.debug(message)
    } catch {
      /* diagnostics must never break a request */
    }
  }

  function reportCompactionFallbackFailure(route, error) {
    const detail = error instanceof Error ? error.message : String(error)
    const message = `agy2dsh compaction fallback ${route.provider}/${route.model} failed: ${detail}`
    try {
      if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message)
      else if (typeof ctx?.logger?.debug === 'function') ctx.logger.debug(message)
    } catch {
      /* diagnostics must never break a request */
    }
  }

  /**
   * Re-run the same summarization request on a route that accepts the history.
   * `sessionId` is deliberately dropped: this is an auxiliary one-shot call, and
   * carrying the session id would let the fallback adapter inherit AGY session
   * state it never produced.
   */
  function delegateSummary(route, options) {
    const llm = ctx && 'llm' in ctx ? ctx.llm : getService('llm')
    if (typeof llm?.stream !== 'function') {
      throw new Error('No LLM service is available for the configured compaction fallback model')
    }
    // rc.2 removes developer messages on routes without compatible tool
    // history. Keep each selected update in its original position as labelled
    // historical data. Do not make its tools executable on the summary route.
    const messages = options.messages.map(message => {
      if (message.role !== 'developer') return message
      const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
      return { role: 'user', content: [{ type: 'text', text: '<developer-update>\n' },
        ...content.map(block => ['tool-addition', 'tool-removal'].includes(block.type)
          ? { type: 'text', text: JSON.stringify({ type: block.type, toolName: block.toolName }) } : block),
        { type: 'text', text: '\n</developer-update>' }] }
    })
    const request = {
      provider: route.provider,
      model: route.model,
      messages,
      ...(typeof options.system === 'string' && options.system ? { system: options.system } : {}),
      ...(Number.isFinite(options.maxTokens) && options.maxTokens > 0 ? { maxTokens: options.maxTokens } : {}),
      purpose: 'compaction',
      signal: options.signal,
    }
    return collectFallbackSummary(llm.stream(request), request)
  }

  function resolveSessionCwd(sessionId) {
    const sessions = getService('sessions')
    if (sessionId && typeof sessions?.get === 'function') {
      const session = sessions.get(sessionId)
      if (typeof session?.header?.cwd === 'string' && session.header.cwd) {
        return session.header.cwd
      }
    }
    const wd = getService('workingDirectory')?.current?.()
    if (typeof wd === 'string' && wd) return wd
    return process.cwd()
  }

  function resolveSessionPreset(sessionId) {
    if (!sessionId) return undefined
    const sessions = getService('sessions')
    const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
    if (!session) return undefined
    const fromRegistry = getService('agentPresets')?.presetForSession?.(session)
    return fromRegistry ?? session.header?.agentPreset ?? undefined
  }

  function resolveDeferredToolNamesFromRegistry(sessionId, standardDefaults) {
    const deferred = new Set()
    const tools = getService('tools')
    if (!tools) return deferred
    let scopeKey
    const agents = getService('agents')
    if (sessionId && typeof agents?.get === 'function') {
      const agent = agents.get(sessionId)
      scopeKey = agent?.scope ? agent : undefined
    }
    try {
      const schemas = typeof tools.getAll === 'function'
        ? tools.getAll(scopeKey)
        : (typeof tools.getSchemas === 'function' ? tools.getSchemas(scopeKey) : [])
      for (const tool of schemas ?? []) {
        if (typeof tool?.name === 'string' && (tool.deferLoading === true ||
          (standardDefaults && tool.deferLoading !== false && defaultStandardDeferred(tool)))) {
          deferred.add(tool.name)
        }
      }
    } catch {
      /* isolate registry query errors */
    }
    return deferred
  }

  function projectToolsForSession(options) {
    const config = readConfig()
    if (!Array.isArray(options?.tools) || options.tools.length === 0) return options
    // DSH 0.3.0-rc.2's `projectToolUpdates` strips `deferLoading: true` before
    // invoking adapters whose `model.toolUpdate` is undefined (so active tool lists
    // reflect removals immediately). Rehydrate any explicit `deferLoading: true`
    // declared on registered DSH / third-party tools so AGY's native lazy MCP
    // channel honors every plugin's own deferral choice across ALL presets!
    const listed = resolveSessionPreset(options.sessionId)
    const presetId = typeof listed === 'string' ? listed : listed?.id
    const customMode = config.enhancements.useStockDshMode === false
    const standard = customMode && getPresetDescriptor(presetId)?.optimizations?.progressiveToolDisclosure === true
    const registryDeferred = resolveDeferredToolNamesFromRegistry(
      options.sessionId, standard && config.acp.standardAutoDefer,
    )
    const rehydrated = registryDeferred.size > 0
      ? options.tools.map((tool) => (
          tool?.deferLoading === true || (tool && tool.deferLoading !== false && registryDeferred.has(tool.name))
            ? { ...tool, deferLoading: true }
            : tool
        ))
      : options.tools

    if (config.acp.progressiveDisclosure === 'fallback' &&
        (!standard || !rehydrated.some((tool) => tool.name === 'discover_tools'))) {
      // No discovery surface in this scope; do not hide any tool permanently.
      const eager = rehydrated.map(({ deferLoading: _deferLoading, ...tool }) => tool)
      return { ...options, tools: eager }
    }
    if (!standard) {
      return rehydrated === options.tools ? options : { ...options, tools: rehydrated }
    }
    const activated = config.acp.progressiveDisclosure === 'fallback'
      ? getStandardActivatedTools(options.sessionId)
      : new Set()
    const projected = applyProgressiveDisclosure('standard', rehydrated, activated, {
      onlyKnownBuiltins: true,
      preserveExplicitDefer: true,
      // Defaults have already been projected from known stock registrations.
      // Never infer a registration's origin from a schema name here.
      defaultDefer: false,
    })
    return { ...options, tools: projected }
  }

  function makeImageResolver(provider, model, signal) {
    const attachments = typeof ctx?.get === 'function' ? ctx.get('attachments') : undefined
    if (!attachments || typeof attachments.readImageRequest !== 'function') return undefined
    return async (ref) => {
      try {
        const target = adapter.imageRequestTarget(provider, model, ref)
        const version = await attachments.readImageRequest(ref, target, signal)
        if (!version) return undefined
        // DSH RequestImageAttachment.bytes is the encoded length, not the payload.
        const bytes = version.data
        const data = Buffer.isBuffer(bytes)
          ? bytes.toString('base64')
          : bytes instanceof Uint8Array
            ? Buffer.from(bytes).toString('base64')
            : typeof bytes === 'string'
              ? bytes
              : undefined
        if (!data) return undefined
        return { data, mimeType: version.mediaType || ref.mediaType || 'image/png' }
      } catch {
        return undefined
      }
    }
  }

  function buildHost({ primary = false, frozen = false } = {}) {
    const config = readConfig()
    if (typeof createHost === 'function') return createHost()
    const pin = primary ? nativeCheckpointBinary(config) : undefined
    return new AgyBridgeHost({
      geminiDir: config.acp.geminiDir,
      appDataDir: config.acp.appDataDir,
      executable: config.acp.executable,
      autoInstall: config.acp.autoInstall,
      idleStopMs: config.acp.idleStopMs,
      turnTimeoutMs: config.acp.turnTimeoutMs,
      nativeAutoCompactOverride: config.compactor.nativeAutoCompactOverride,
      nativeCheckpointCopy: pin,
      interceptNativeAutoCheckpoint: config.compactor.interceptNativeAutoCheckpoint,
      // Independent auxiliary imports share leases but never write bridgeImport.
      stateStore: getService('agy2dsh')?.stateStore,
      onModelContextWindow: catalog.observe,
      onLocalMaxContextTokens: catalog.observeLocalMax,
      resolveLocalMaxContextTokens: (modelId) => catalog.localMaxFor(modelId),
      onNativeCheckpoint: primary && !frozen
        ? ({ sessionId, boundary, signal }) => {
            const currentConfig = readConfig()
            const session = sessionId ? getService('sessions')?.get?.(sessionId) : undefined
            const agent = sessionId ? getService('agents')?.get?.(sessionId) : undefined
            return resolveNativeCheckpointDecision({
              policy: currentConfig.compactor.nativeCheckpointPolicy,
              ctx,
              agent,
              session,
              signal,
              boundary,
            })
          }
        : undefined,
      onCheckpointError: reportCheckpointError,
      onWarn: reportWarning,
      progressiveDisclosure: config.acp.progressiveDisclosure,
      mcpChannelMode: config.acp.mcpChannelMode,
      prepareWorker: frozen ? undefined : signal => prepareRuntime({ executable: config.acp.executable,
        intercept: config.compactor.interceptNativeAutoCheckpoint, signal }),
      ...(startTransport ? { startTransport } : {}),
      ...hostOptions,
    })
  }

  const adapter = {
    providerInfo(provider) {
      return { id: provider, name: 'Antigravity (ACP)' }
    },
    providerRetryPolicy() {
      return undefined
    },
    imageRequestPricing() {
      return undefined
    },
    imageRequestTarget(_provider, _model, image) {
      return {
        width: image.width,
        height: image.height,
        maxImageBytes: image.bytes,
        imageTargetBytes: image.bytes,
      }
    },
    async listModels() {
      const { models, issue } = await catalog.resolve()
      return models.map(model => toCatalogInfo(model, issue))
    },
    async resolveModel(provider, model, signal) {
      const { models } = await catalog.resolve({ signal })
      return resolveMetadata(provider, model, models.find(m => m.id === model))
    },
    async discoverModels(request, signal) {
      if (request?.provider !== AGY_PROVIDER_ID) throw new Error('AGY discovery requires the antigravity-acp route')
      const { models, issue } = await catalog.resolve({ refresh: true, signal })
      // rc.2 drops badges from discovery results. Only an ACP response can be
      // advertised here. The selector can still show marked offline entries.
      if (issue) throw new Error(`AGY model discovery failed (${issue})`)
      return models.map(model => {
        const { id, name, context, inputModalities } = resolveMetadata(AGY_PROVIDER_ID, model.id, model)
        return { id, name, ...(context ? { contextWindow: context.contextWindow } : {}), inputModalities }
      })
    },
    async prepareCall(provider, model, signal) {
      const resolved = await this.resolveModel(provider, model, signal)
      return {
        model: resolved,
        stream: (options) => this.stream(options),
      }
    },
    async *stream(options) {
      if (stopped) throw new Error('agy2dsh: adapter disposed')
      const config = readConfig()
      const projected = projectToolsForSession(options)
      const handoff = options.purpose === 'compaction' ? currentCompactionSelection() ?? captureSelection(options) : undefined
      handoff?.assertCurrent()
      const effectiveOptions = {
        ...projected,
        ...(handoff && { messages: reconcileCompactionMessages(handoff, projected) }),
        agyIdentity: config.prompt.identity.enabled,
      }
      const cwd = resolveSessionCwd(effectiveOptions.sessionId)
      const resolveImage = makeImageResolver(effectiveOptions.provider, effectiveOptions.model, effectiveOptions.signal)

      // Auxiliary calls (compaction summaries, title generation, etc.) or stateless
      // requests without a sessionId run in an ephemeral one-shot host so they never
      // collide with or pollute the main session's stateful native ACP conversation.
      const isAuxiliary = Boolean(effectiveOptions.purpose) || !effectiveOptions.sessionId
      if (isAuxiliary) {
        const releaseSlot = await acquireAuxiliarySlot(effectiveOptions.signal)
        try {
        const fallbackRoute = resolveCompactionFallback(config)
        const externalFallbackAllowed = Boolean(fallbackRoute) && config.compactor.fallbackEnabled !== false
        const pureAgyCompaction = effectiveOptions.purpose === 'compaction' && !externalFallbackAllowed
        // Strictly model-scoped: never inherit another model's local limit from sessionHosts.
        const localMaxTokens = catalog.localMaxFor(effectiveOptions.model)

        // Pure AGY compaction (no external fallback route, or fallbackEnabled === false):
        // Do NOT apply the 150 KB non-import replay ceiling to SQLite-backed compaction.
        // Only when the selection actually exceeds the observed local context window do
        // we shrink the largest plain-text tool outputs (Codex-style) and send ONE call.
        let dispatchOptions = effectiveOptions
        let shrunkAllToolOutputs = false
        if (pureAgyCompaction && Number.isSafeInteger(localMaxTokens) && localMaxTokens > 0) {
          const targetTokens = Math.max(1024, Math.floor(localMaxTokens * COMPACTION_SAFE_TOKENS_RATIO))
          const preShrunk = shrinkCompactionToolOutputs(effectiveOptions, { targetTokens })
          if (preShrunk.shrunkCount > 0) {
            dispatchOptions = { ...effectiveOptions, messages: preShrunk.messages }
            shrunkAllToolOutputs = preShrunk.remainingShrinkable === 0
          }
        }

        const ephemeral = buildHost()
        auxiliaryHosts.add(ephemeral)
        try {
          let started = false
          for await (const chunk of ephemeral.stream(dispatchOptions, { cwd, resolveImage, ...(handoff ? { handoff } : {}) })) {
            if (chunk.type === 'finish') handoff?.assertCurrent()
            reportModelChunk(dispatchOptions, chunk)
            // Replay rejection precedes any model output. Never splice a new
            // provider's summary onto a partial response from the first one.
            const fallback = !started && compactionFallbackFor(chunk, effectiveOptions)
            if (fallback) {
              reportCompactionFallback(fallback, chunk.reason?.failure)
              let summary
              try {
                summary = await delegateSummary(fallback, { ...effectiveOptions, messages: handoff.selectedToolData(handoff.messages) })
              } catch (error) {
                effectiveOptions.signal?.throwIfAborted()
                // A misconfigured fallback must not hide the original failure:
                // report why the detour failed, then surface the real cause.
                reportCompactionFallbackFailure(fallback, error)
                yield chunk
                return
              }
              handoff.assertCurrent()
              yield* summary
              return
            }
            // Pure AGY overflow recovery (when no external fallback will be used,
            // including fallbackEnabled === false with a configured fallback target):
            // shrink the largest tool outputs and retry ONCE on AGY. If no shrinkable
            // tool outputs remain or the single shrunk retry still overflows, fail
            // explicitly without falling back to K+1 chunked summarization.
            if (!started && pureAgyCompaction && !shrunkAllToolOutputs && isCompactionBudgetOverflow(chunk, dispatchOptions)) {
              const latestLocalMax = ephemeral.localMaxContextTokens ?? catalog.localMaxFor(effectiveOptions.model) ?? localMaxTokens
              const isReplayByteOverflow = chunk.reason?.failure?.code === 'CONTEXT_WINDOW_EXCEEDED' &&
                COMPACTION_REPLAY_OVERFLOW.test(chunk.reason?.failure?.message ?? '')
              const currentEst = estimateCompactionTokens(dispatchOptions)
              const hasTargetTokens = Number.isSafeInteger(latestLocalMax) && latestLocalMax > 0
              const targetTokens = hasTargetTokens
                ? Math.max(1024, Math.floor(latestLocalMax * COMPACTION_SAFE_TOKENS_RATIO))
                : Infinity
              const targetBytes = isReplayByteOverflow
                ? Math.max(16_000, Math.floor(REPLAY_TEXT_LIMIT * COMPACTION_SAFE_REPLAY_RATIO))
                : Infinity
              const needShrinkAll = (!hasTargetTokens && !isReplayByteOverflow) ||
                (currentEst.estimatedTokens <= targetTokens && currentEst.totalBytes <= targetBytes)
              const shrunk = shrinkCompactionToolOutputs(dispatchOptions, {
                targetTokens,
                targetBytes,
                shrinkAll: needShrinkAll,
              })
              if (shrunk.shrunkCount > 0) {
                if (auxiliaryHosts.delete(ephemeral)) await disposeHost(ephemeral, true)
                const shrunkRequest = { ...dispatchOptions, messages: shrunk.messages }
                let recovery
                try {
                  recovery = await runEphemeralCompaction(shrunkRequest, { cwd, resolveImage, handoff })
                } catch (error) {
                  if (error?.code === 'AGY_STATE_CONFLICT' || effectiveOptions.signal?.aborted) throw error
                  recovery = null
                }
                if (recovery?.ok) {
                  for (const c of recovery.chunks) {
                    reportModelChunk(shrunkRequest, c)
                    yield c
                  }
                  return
                }
                const failureChunk = recovery?.finish ?? chunk
                if (recovery?.finish) reportModelChunk(shrunkRequest, recovery.finish)
                yield failureChunk
                return
              }
              yield chunk
              return
            }
            if (chunk.type !== 'usage') started = true
            yield chunk
          }
        } finally {
          if (auxiliaryHosts.delete(ephemeral)) await disposeHost(ephemeral, true)
        }
        } finally {
          releaseSlot()
        }
        return
      }

      const key = String(effectiveOptions.sessionId)
      let host = sessionHosts.get(key)?.host
      if (!host) {
        const preset = resolveSessionPreset(key)
        const frozen = getPresetDescriptor(typeof preset === 'string' ? preset : preset?.id)?.frozenArm === 'e2'
        host = buildHost({ primary: !frozen, frozen })
        sessionHosts.set(key, { host, session: getService('sessions')?.get?.(key), agent: getService('agents')?.get?.(key) })
      }
      for await (const chunk of host.stream(effectiveOptions, { cwd, resolveImage })) {
        const normalized = normalizePrimaryChunk(chunk)
        reportModelChunk(effectiveOptions, normalized)
        yield normalized
      }
    },
    getSessionHost(sessionId) {
      return sessionHosts.get(String(sessionId))?.host
    },
    async disposeSessionHost(sessionId, { deleteOwned = false } = {}) {
      const key = String(sessionId)
      const host = sessionHosts.get(key)?.host
      if (!host) return
      sessionHosts.delete(key)
      clearStandardActivatedTools(key)
      await disposeHost(host, deleteOwned)
    },
    async disposeAll() {
      stopped = true
      for (const waiter of auxiliaryWaiters.splice(0)) {
        waiter.reject?.(new Error('agy2dsh: adapter disposed'))
      }
      catalog.invalidate()
      for (const off of listeners.splice(0)) off?.()
      for (const key of sessionHosts.keys()) void adapter.disposeSessionHost(key)
      for (const host of auxiliaryHosts) disposeHost(host, true)
      auxiliaryHosts.clear()
      await Promise.allSettled(closing)
    },
    invalidateCache: catalog.invalidate,
    catalogStatus: catalog.status,
    reportModelOutcome: catalog.reportModelOutcome,
    observeLocalMax: catalog.observeLocalMax,
    localMaxFor: catalog.localMaxFor,
    effectiveLocalMaxFor: catalog.effectiveLocalMaxFor,
    observedLocalMaxFor: catalog.observedLocalMaxFor,
  }

  function detach(session, agent) {
    const entry = sessionHosts.get(session?.id)
    if (!entry || (entry.session && session !== entry.session) || (agent && entry.agent && agent !== entry.agent)) return
    // Delete the cache entry synchronously. A same-id replacement can start
    // while the old process exits, without inheriting its cancellation.
    void adapter.disposeSessionHost(session.id)
  }
  function resolveScopedCompactionTarget(options) {
    if (options?.purpose !== 'compaction' || !options.sessionId || scopedCompactionRequests.has(options)) return undefined
    // `summarizationScope: 'all'` applies strictly to AGY sessions (including stock/third-party
    // presets running on `antigravity-acp`), never hijacking non-AGY providers.
    if (options.provider !== AGY_PROVIDER_ID) return undefined
    const config = readConfig()
    if (config.compactor.summarizationScope !== 'all') return undefined
    const { summarizationProvider, summarizationModel } = config.compactor
    if (!summarizationProvider || !summarizationModel) return undefined
    if (options.provider === summarizationProvider && options.model === summarizationModel) return undefined
    const listed = resolveSessionPreset(options.sessionId)
    const presetId = typeof listed === 'string' ? listed : listed?.id
    if (presetId === 'agy-native' || presetId === 'agy-optimized-preview') return undefined
    return { provider: summarizationProvider, model: summarizationModel }
  }
  const listeners = ctx && 'on' in ctx ? [
    ctx.on?.('llm/stream', (options, next) => {
      const scoped = resolveScopedCompactionTarget(options)
      if (scoped) {
        const crossProvider = scoped.provider !== options.provider
        if (Object.getOwnPropertyDescriptor(options, 'provider')?.writable &&
            Object.getOwnPropertyDescriptor(options, 'model')?.writable) {
          scopedCompactionRequests.add(options)
          options.provider = scoped.provider
          options.model = scoped.model
          if (crossProvider) {
            if (Object.getOwnPropertyDescriptor(options, 'reasoningEffort')?.configurable) delete options.reasoningEffort
            else if (Object.getOwnPropertyDescriptor(options, 'reasoningEffort')?.writable) options.reasoningEffort = undefined
            if (Object.getOwnPropertyDescriptor(options, 'agyIdentity')?.configurable) delete options.agyIdentity
          }
        } else {
          const llm = ctx && 'llm' in ctx ? ctx.llm : getService('llm')
          if (typeof llm?.stream === 'function') {
            const redirected = { ...options, provider: scoped.provider, model: scoped.model }
            if (crossProvider) {
              delete redirected.reasoningEffort
              delete redirected.agyIdentity
            }
            scopedCompactionRequests.add(redirected)
            return llm.stream(redirected)
          }
        }
      }
      return trackCompactionRoute(options, next, captureSelection(options))
    }),
    ctx.on?.('session/event', (session, event) => {
      if (event?.type !== 'tool/result' || !session?.id) return
      const message = event.data?.message
      if (message) sessionHosts.get(String(session.id))?.host?.observeToolResult?.(message)
    }, { global: true }),
    ctx.on?.('agent/disposed', ({ agent }) => detach(agent.session, agent), { global: true }),
    ctx.on?.('session/disposed', session => detach(session), { global: true }),
  ] : []
  return adapter
}

export function apply(ctx, rawConfig = {}) {
  if (!ctx?.llm?.registerAdapter) return
  const adapter = createAgyLlmAdapter(rawConfig, {
    ctx,
    enableLiveProbe: process.env.AGY2DSH_DISABLE_LIVE_PROBE !== '1',
  })
  const adapterHandle = ctx.llm.registerAdapter([AGY_PROVIDER_ID], adapter)
  const unbindCatalog = ctx.get?.('agy2dsh')?.bindModelCatalog?.(adapter)

  let directoryHandle
  if (typeof ctx.llm.registerConfigurableProviders === 'function') {
    try {
      directoryHandle = ctx.llm.registerConfigurableProviders([
        {
          provider: AGY_PROVIDER_ID,
          displayName: 'Antigravity (ACP)',
          settingsNs: 'agy2dsh',
          settingsPath: [],
          declared: false,
          nativeAuth: { env: [], oauth: true },
        },
      ])
    } catch {
      /* ignore if already declared */
    }
  }

  let discoveryDispose
  if (typeof ctx.llm.registerModelDiscovery === 'function') {
    try {
      discoveryDispose = ctx.llm.registerModelDiscovery('agy2dsh', adapter.discoverModels)
    } catch {
      /* ignore if already registered */
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => async () => {
      unbindCatalog?.()
      try { discoveryDispose?.() } catch { /* ignore */ }
      try { typeof directoryHandle === 'function' ? directoryHandle() : directoryHandle?.dispose?.() } catch { /* ignore */ }
      try { typeof adapterHandle === 'function' ? adapterHandle() : adapterHandle?.dispose?.() } catch { /* ignore */ }
      await adapter.disposeAll()
    })
  }
  return adapter
}
