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
import { planCompactionHandoff, reconcileCompactionMessages } from '../acp/reconcile.mjs'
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

export const name = 'agy2dsh-llm-provider'
export const inject = ['llm', 'agy2dsh']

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
  let stopped = false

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

  async function loadCatalog(config, signal) {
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
  }

  function resolveMetadata(provider, id, found) {
    const model = found ? { ...cloneModel(found), provider } : { provider, id, name: id }
    const observed = catalog.windowFor(id)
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
    const standard = getPresetDescriptor(presetId)?.optimizations?.progressiveToolDisclosure === true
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
      // Independent auxiliary imports share leases but never write bridgeImport.
      stateStore: getService('agy2dsh')?.stateStore,
      onModelContextWindow: catalog.observe,
      onCheckpointError: reportCheckpointError,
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
        const ephemeral = buildHost()
        auxiliaryHosts.add(ephemeral)
        try {
          let started = false
          for await (const chunk of ephemeral.stream(effectiveOptions, { cwd, resolveImage, ...(handoff ? { handoff } : {}) })) {
            if (chunk.type === 'finish') handoff?.assertCurrent()
            reportModelChunk(effectiveOptions, chunk)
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
            if (chunk.type !== 'usage') started = true
            yield chunk
          }
        } finally {
          if (auxiliaryHosts.delete(ephemeral)) await disposeHost(ephemeral, true)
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
        reportModelChunk(effectiveOptions, chunk)
        yield chunk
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
  }

  function detach(session, agent) {
    const entry = sessionHosts.get(session?.id)
    if (!entry || (entry.session && session !== entry.session) || (agent && entry.agent && agent !== entry.agent)) return
    // Delete the cache entry synchronously. A same-id replacement can start
    // while the old process exits, without inheriting its cancellation.
    void adapter.disposeSessionHost(session.id)
  }
  const listeners = ctx && 'on' in ctx ? [
    ctx.on?.('llm/stream', (options, next) => trackCompactionRoute(options, next, captureSelection(options))),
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
