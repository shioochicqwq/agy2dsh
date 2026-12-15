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
import { resolveAgyBinary } from '../acp/agy-binary.mjs'
import { AgyBridgeHost } from '../acp/agy-bridge-host.mjs'
import { prepareRuntime } from '../acp/compatible-runtime.mjs'
import { planCompactionHandoff } from '../acp/reconcile.mjs'
import {
  buildSessionCatalogView,
  isCompatibleAgyAgent,
  normalizeConfigOptions,
} from '../acp/agy-protocol-adapter.mjs'
import {
  applyProgressiveDisclosure,
  getStandardActivatedTools,
} from '../dsh-native/progressive-tools.mjs'
import { AGY_PROVIDER_ID, nativeCheckpointBinary, resolveSharedConfig } from '../config.mjs'
import { AGY2DSH_VERSION } from '../version.mjs'

export const name = 'agy2dsh-llm-provider'
export const inject = ['llm']

const CATALOG_TTL_MS = 5 * 60_000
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

function toCatalogInfo(m) {
  return {
    provider: m.provider,
    id: m.id,
    name: m.name,
    ...(m.description ? { description: m.description } : {}),
    ...(m.inputModalities ? { inputModalities: [...m.inputModalities] } : {}),
  }
}

function defaultContextWindowForModel(modelId) {
  if (typeof modelId === 'string' && /^claude-/i.test(modelId)) return 1_000_000
  return 1_048_576
}

export function toDshLlmModels(acpModels = [], observedContextWindows = new Map()) {
  if (!Array.isArray(acpModels) || acpModels.length === 0) {
    return FALLBACK_AGY_MODELS.map(cloneModel)
  }
  return acpModels.map((m) => ({
    provider: AGY_PROVIDER_ID,
    id: m.id,
    name: m.name || m.id,
    context: {
      contextWindow: observedContextWindows.get(m.id) ?? defaultContextWindowForModel(m.id),
    },
    systemPromptUpdate: 'in-history',
    ...(m.description ? { description: m.description } : {}),
    inputModalities: m.imageSupported === false ? ['text'] : ['text', 'image'],
    ...(m.reasoning?.efforts?.length ? { reasoning: m.reasoning } : {}),
  }))
}

export async function probeAgyModelCatalog({
  executable,
  autoInstall = false,
  geminiDir,
  cwd = tmpdir(),
  connect = openAgyAcp,
} = {}) {
  let conn
  let sessionId
  const observedSizes = []
  try {
    const bin = executable || (await resolveAgyBinary({ autoInstall }))
    conn = connect({
      executable: bin,
      cwd,
      geminiDir,
      extraEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: '1' },
      permissionPreset: 'workspace-write',
      onUpdate: (params) => {
        const u = params?.update
        if (u?.sessionUpdate === 'usage_update' && Number.isInteger(u.size) && u.size > 0) {
          observedSizes.push(u.size)
        }
      },
    })
    const hello = await conn.request('initialize', INIT_PARAMS, 15_000)
    if (!isCompatibleAgyAgent(hello)) return null
    const created = await conn.request('session/new', { cwd, mcpServers: [] }, 20_000)
    sessionId = created?.sessionId
    const options = normalizeConfigOptions(created?.configOptions, created?.modes)
    const view = buildSessionCatalogView({
      options,
      modelsResult: created?.models,
      promptCapabilities: hello?.agentCapabilities?.promptCapabilities ?? {},
      sessionCapabilities: hello?.agentCapabilities?.sessionCapabilities ?? {},
    })
    const observedMap = new Map()
    if (view.config?.model && observedSizes.length > 0) {
      observedMap.set(view.config.model, observedSizes.at(-1))
    }
    return {
      models: toDshLlmModels(view.catalog.models, observedMap),
      nativeModes: view.catalog.agentPresets,
      defaults: view.config,
      agentInfo: hello.agentInfo,
    }
  } catch {
    return null
  } finally {
    try { if (sessionId) await conn.request('session/close', { sessionId }, 3000) } catch { /* ignore */ }
    try { await conn?.shutdown() } catch { /* ignore */ }
  }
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
  let cachedModels = null
  let cachedAt = 0
  const sessionHosts = new Map()
  const observedContextWindows = new Map()

  function recordObservedContextWindow(modelId, size) {
    if (!modelId || !Number.isInteger(size) || size <= 0) return
    observedContextWindows.set(modelId, size)
    ctx?.get?.('agy2dsh')?.observeContextWindow?.(modelId, size)
    if (Array.isArray(cachedModels)) {
      const hit = cachedModels.find((m) => m.id === modelId)
      if (hit) hit.context = { contextWindow: size }
    }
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

  async function resolveCatalog() {
    const config = readConfig()
    if (cachedModels && Date.now() - cachedAt < CATALOG_TTL_MS) {
      return cachedModels
    }
    if (enableLiveProbe) {
      const prepare = connect === openAgyAcp && getService('agy2dsh')?.prepareRuntime
      const runtime = prepare ? await prepare().catch(() => null) : null
      const probed = prepare && !runtime ? null : await probeAgyModelCatalog({
        executable: runtime?.path ?? config.acp.executable,
        autoInstall: config.acp.autoInstall,
        geminiDir: config.acp.geminiDir,
        connect,
      })
      if (probed?.models?.length) {
        cachedModels = probed.models
        cachedAt = Date.now()
        return cachedModels
      }
    }
    cachedModels = FALLBACK_AGY_MODELS.map(cloneModel)
    cachedAt = Date.now()
    return cachedModels
  }

  function getService(key) {
    if (!ctx) return undefined
    if (typeof ctx.get === 'function') return ctx.get(key)
    return ctx[key]
  }

  /**
   * The AGY replay budget rejects a history the CLI would silently truncate. A
   * summarization request cannot shrink below the history it must read, so the
   * summary has to come from a route that is not bound by that budget — otherwise
   * the session deadlocks: it needs compaction, and compaction needs the budget.
   */
  const COMPACTION_REPLAY_OVERFLOW = /conversation replay is \d+ bytes, above the \d+-byte limit|^AGY (?:user|tool|assistant|developer|system) step is \d+ bytes, above the safe \d+-byte limit/i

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

  function compactionFallbackFor(chunk, options, config) {
    if (options.purpose !== 'compaction') return undefined
    if (chunk?.type !== 'finish' || chunk.reason?.kind !== 'error') return undefined
    const message = chunk.reason?.failure?.message
    if (typeof message !== 'string' || !COMPACTION_REPLAY_OVERFLOW.test(message)) return undefined
    return resolveCompactionFallback(config)
  }

  function reportCompactionFallback(route, failure) {
    const message = `agy2dsh compaction replay exceeded the AGY budget; summarizing with ${route.provider}/${route.model}: ${failure?.message ?? ''}`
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
  async function* delegateSummary(route, options) {
    const llm = ctx?.llm ?? getService('llm')
    if (typeof llm?.stream !== 'function') {
      throw new Error('No LLM service is available for the configured compaction fallback model')
    }
    yield* llm.stream({
      provider: route.provider,
      model: route.model,
      messages: options.messages,
      ...(typeof options.system === 'string' && options.system ? { system: options.system } : {}),
      ...(Number.isFinite(options.maxTokens) && options.maxTokens > 0 ? { maxTokens: options.maxTokens } : {}),
      purpose: 'compaction',
      signal: options.signal,
    })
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
      stateStore: primary ? getService('agy2dsh')?.stateStore : undefined,
      onModelContextWindow: recordObservedContextWindow,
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
      const models = await resolveCatalog()
      return models.map(toCatalogInfo)
    },
    async resolveModel(provider, model) {
      const models = await resolveCatalog()
      const found = models.find((m) => m.id === model)
      const observed = ctx?.get?.('agy2dsh')?.contextWindowForModel?.(model) ?? observedContextWindows.get(model)
      if (found) {
        const cloned = { ...cloneModel(found), provider }
        if (observed) cloned.context = { contextWindow: observed }
        return cloned
      }
      return {
        provider,
        id: model,
        name: model,
        inputModalities: ['text', 'image'],
        context: { contextWindow: observed ?? defaultContextWindowForModel(model) },
        systemPromptUpdate: 'in-history',
      }
    },
    async prepareCall(provider, model) {
      const resolved = await this.resolveModel(provider, model)
      return {
        model: resolved,
        stream: (options) => this.stream(options),
      }
    },
    async *stream(options) {
      const config = readConfig()
      const projected = projectToolsForSession(options)
      const effectiveOptions = {
        ...projected,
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
        try {
          const session = effectiveOptions.sessionId && getService('sessions')?.get?.(effectiveOptions.sessionId)
          const nativeState = effectiveOptions.sessionId && getService('agy2dsh')?.stateStore?.get?.(effectiveOptions.sessionId)
          const handoff = planCompactionHandoff(effectiveOptions, session, nativeState)
          for await (const chunk of ephemeral.stream(effectiveOptions, { cwd, resolveImage, ...(handoff ? { handoff } : {}) })) {
            const fallback = compactionFallbackFor(chunk, effectiveOptions, config)
            if (fallback) {
              reportCompactionFallback(fallback, chunk.reason?.failure)
              try {
                yield* delegateSummary(fallback, effectiveOptions)
              } catch (error) {
                // A misconfigured fallback must not hide the original failure:
                // report why the detour failed, then surface the real cause.
                reportCompactionFallbackFailure(fallback, error)
                yield chunk
              }
              return
            }
            yield chunk
          }
        } finally {
          await ephemeral.dispose({ deleteOwned: true }).catch(() => {})
        }
        return
      }

      const key = String(effectiveOptions.sessionId)
      let host = sessionHosts.get(key)
      if (!host) {
        const preset = resolveSessionPreset(key)
        const frozen = getPresetDescriptor(typeof preset === 'string' ? preset : preset?.id)?.frozenArm === 'e2'
        host = buildHost({ primary: !frozen, frozen })
        sessionHosts.set(key, host)
      }
      for await (const chunk of host.stream(effectiveOptions, { cwd, resolveImage })) {
        yield chunk
      }
    },
    getSessionHost(sessionId) {
      return sessionHosts.get(String(sessionId))
    },
    async disposeSessionHost(sessionId, { deleteOwned = false } = {}) {
      const key = String(sessionId)
      const host = sessionHosts.get(key)
      if (!host) return
      sessionHosts.delete(key)
      await host.dispose({ deleteOwned }).catch(() => {})
    },
    async disposeAll() {
      const hosts = [...sessionHosts.values()]
      sessionHosts.clear()
      await Promise.allSettled(hosts.map((h) => h.dispose()))
    },
    invalidateCache() {
      cachedModels = null
      cachedAt = 0
    },
  }

  return adapter
}

export function apply(ctx, rawConfig = {}) {
  if (!ctx?.llm?.registerAdapter) return
  const adapter = createAgyLlmAdapter(rawConfig, {
    ctx,
    enableLiveProbe: process.env.AGY2DSH_DISABLE_LIVE_PROBE !== '1',
  })
  const adapterHandle = ctx.llm.registerAdapter([AGY_PROVIDER_ID], adapter)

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
      discoveryDispose = ctx.llm.registerModelDiscovery('agy2dsh', async () => {
        adapter.invalidateCache()
        const models = await adapter.listModels(AGY_PROVIDER_ID)
        return models.map((m) => ({
          id: m.id,
          name: m.name,
          contextWindow: 1_048_576,
          ...(m.inputModalities ? { inputModalities: m.inputModalities } : {}),
        }))
      })
    } catch {
      /* ignore if already registered */
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => async () => {
      try { discoveryDispose?.() } catch { /* ignore */ }
      try { typeof directoryHandle === 'function' ? directoryHandle() : directoryHandle?.dispose?.() } catch { /* ignore */ }
      try { typeof adapterHandle === 'function' ? adapterHandle() : adapterHandle?.dispose?.() } catch { /* ignore */ }
      await adapter.disposeAll()
    })
  }
  return adapter
}
