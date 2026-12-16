/**
 * Thin routing AgentFactory for DSH (`agy2dsh/agent-factory`).
 *
 * Replaces the stock `agent-loop` row (disabled in `cordis.patch.yml`) ONLY to
 * route AGY Native and the independent optimized experiments onto `AgyAcpAgent`.
 *
 * ALL OTHER SESSIONS delegate verbatim to stock `@deepseek-ai/dsh-agent-loop`
 * (`ReactLoopAgent`), including:
 *   - All 4 DSH Native presets (`agy-dsh-standard`, `agy-dsh-ptc`, `agy-dsh-minimal`, `agy-dsh-cordis`)
 *   - All stock DSH presets (`standard`, `ptc`, `minimal`, `cordis`)
 *   - ANY third-party DSH preset/harness installed by the user!
 *
 * When any of those sessions uses an `antigravity-acp` model, stock `ReactLoopAgent`
 * streams through `agy2dsh/llm-provider` (`AgyBridgeHost`), so DSH's own resolved
 * system prompt, `ToolRegistry` (including third-party & custom tools), `ctx.compaction`
 * (including third-party compactors), approvals, permissions, subagents, session
 * fork/rewind/edit, and `dsh-Go` Remote work naturally with zero plugin-specific glue.
 */
import { importHostModule } from '../node-runtime.mjs'
import { AgyAcpAgent } from './acp-agent.mjs'
import { AgyStateStore } from '../acp/state-store.mjs'
import { openAgyAcp } from '../acp/agy-acp.mjs'
import { AGY_PROVIDER_ID, resolveSharedConfig } from '../config.mjs'
import { getPresetDescriptor, isRetiredAgyPresetId } from '../harness-groups.mjs'

export const name = 'agy2dsh-agent-factory'
export const inject = ['agents', 'sessions', 'sessionData', 'sessionProjections', 'agy2dsh']

const NATIVE_ACP_AGENT_GROUPS = new Set(['agy-native', 'agy-optimized'])
const nativeAgyAgents = new WeakSet()

export function isNativeAgyAgent(agent) {
  return Boolean(agent && typeof agent === 'object' && nativeAgyAgents.has(agent))
}

/**
 * AGY Native and AGY Optimized presets bypass ReactLoopAgent and run
 * directly on `AgyAcpAgent`.
 * Every DSH Native preset (`agy-dsh-*`), stock preset, and third-party preset
 * runs on stock `ReactLoopAgent` (using `AntigravityAcpLlmAdapter` via `ctx.llm`).
 */
export function shouldUseNativeAgyAgent({ presetId, savedState }) {
  const desc = presetId ? getPresetDescriptor(presetId) : undefined
  if (presetId) return Boolean(desc && NATIVE_ACP_AGENT_GROUPS.has(desc.group))
  if (savedState?.presetId) {
    const savedDesc = getPresetDescriptor(savedState.presetId)
    if (savedDesc) return NATIVE_ACP_AGENT_GROUPS.has(savedDesc.group)
  }
  return false
}

function isDshNativeAgyPreset(presetId) {
  const desc = presetId ? getPresetDescriptor(presetId) : undefined
  return desc?.group === 'dsh-native' && desc.compatibility === true
}

// Setup and storage can finish after the creating fiber is gone. A late write
// handle must be closed even if the caller has already observed cancellation.
async function abortable(operation, signal, abandoned) {
  const aborted = Promise.withResolvers()
  const onAbort = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    signal.throwIfAborted()
    return await Promise.race([operation, aborted.promise])
  } catch (error) {
    if (abandoned) void Promise.resolve(operation).then(abandoned).catch(() => {})
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** Create the thin routing factory for the host or a Cordis test context. */
export function createRoutingAgentFactory(ctx, rawConfig = {}, {
  getNativeFactory,
  nativeFactory,
  nativeReady = Promise.resolve(),
  stateStore,
  connect = openAgyAcp,
  stepBarrier,
  emitAgentEvent,
} = {}) {
  const config = resolveSharedConfig(ctx, rawConfig)
  const shared = stateStore ?? ctx.get?.('agy2dsh')?.stateStore
  const store = shared ?? new AgyStateStore(config.stateFile)
  const liveAgyAgents = new Map()
  const lifecycles = new Set()
  let stopped = false
  const resolveNative = async () => {
    await nativeReady
    const delegate = typeof getNativeFactory === 'function' ? getNativeFactory() : nativeFactory
    if (!delegate) throw new Error('agy2dsh-agent-factory: no native AgentLoop delegate available')
    return delegate
  }

  const emitEvent = emitAgentEvent ?? ((eventName, payload) => {
    try {
      if (typeof ctx?.emit === 'function') {
        ctx.emit(eventName, payload)
      }
    } catch { /* isolate observer errors */ }
  })

  // An open or fork hands over exactly one writable SessionData. Routing on
  // that handle also sees preset selections made after header creation.
  async function routeData(ownerCtx, options, data, acquire) {
    const stop = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal
    const publication = Promise.withResolvers()
    let agent
    let scope
    let detachSession
    let detachAgent
    let unfollowOwner
    let unfollowScope
    let disposing
    let published = false

    const teardown = () => {
      stop.abort(new Error('agy2dsh: agent lifecycle disposed'))
      return disposing ??= publication.promise.then(async () => {
        // Drain closing events before releasing the write claim. Every step
        // runs even when a previous disposer fails, in reverse stack order.
        await using cleanup = new AsyncDisposableStack()
        cleanup.defer(() => {
          lifecycles.delete(dispose)
          if (agent && liveAgyAgents.get(agent.id)?.agent === agent) liveAgyAgents.delete(agent.id)
          if (agent) nativeAgyAgents.delete(agent)
        })
        cleanup.defer(() => detachSession?.())
        cleanup.defer(() => detachAgent?.())
        cleanup.defer(() => data?.close())
        cleanup.defer(() => scope?.dispose())
        cleanup.defer(() => agent?.dispose())
      })
    }
    const dispose = async () => {
      try { await teardown() } finally { await Promise.all([unfollowOwner?.(), unfollowScope?.()]) }
    }
    lifecycles.add(dispose)
    try {
      if (stopped) throw new Error('agy2dsh: agent factory disposed')
      signal.throwIfAborted()
      unfollowOwner = ownerCtx.effect(() => async () => {
        try { await teardown() } finally { await unfollowScope?.() }
      }, 'agy2dsh.agentLifecycle()')
      if (acquire) data = await abortable(acquire(signal), signal, late => late.close())
      signal.throwIfAborted()
      const presetId = data.getState('agentPreset')?.value ?? data.header.agentPreset ??
        (options.mode === 'restore' ? store.get(data.header.id)?.presetId : undefined)
      if (!shouldUseNativeAgyAgent({ presetId })) {
        const delegate = await resolveNative()
        signal.throwIfAborted()
        const result = delegate.createFromData(ownerCtx, data, options)
        data = undefined // The stock factory now owns rollback and teardown.
        return await result
      }

      const [{ createScope }, { agentEvents }] = await Promise.all([
        importHostModule('@deepseek-ai/dsh-scope'), importHostModule('@deepseek-ai/dsh-agent'),
      ])
      signal.throwIfAborted()
      const session = ctx.sessions.prepare(data, { mode: options.mode })
      await data.flush()
      signal.throwIfAborted()
      agent = new AgyAcpAgent({
        ctx, agentCtx: ownerCtx, session, options: options.agentOptions ?? {},
        config: resolveSharedConfig(ctx, rawConfig), stateStore: store, presetId, connect, stepBarrier,
        emitAgentEvent: (ev, payload) => ev === 'agent/status' ? dispatch.emit(ev, { status: payload.status }) : emitEvent(ev, payload),
        emitAssistantStream: ({ frame }) => dispatch.emit('agent/assistant-stream', { frame }),
      })
      nativeAgyAgents.add(agent)
      const dispatch = agentEvents(ctx, agent)
      scope = createScope(ctx, agent)
      agent.scope = scope
      agent.ctx = scope.ctx
      unfollowScope = ctx.effect(function* () {
        yield scope.rawDispose
        yield teardown
      }, `agy2dsh.agentScope(${agent.id})`)

      await agent.runExclusive(async () => {
        signal.throwIfAborted()
        detachSession = agent.ctx.sessions.enter(session)
        agent.ctx.sessions.announce(session)
        signal.throwIfAborted()
        const commit = await abortable(options.setup?.(agent.ctx, agent), signal)
        signal.throwIfAborted()
        commit?.commit()
        signal.throwIfAborted()
        detachAgent = ctx.agents.enter(agent)
        await ctx.agents.announce(agent, options.mode === 'create' ? 'startup' : 'resume', signal)
        signal.throwIfAborted()
      })
      published = true
      liveAgyAgents.set(agent.id, { agent, dispose })
      return { agent, dispose }
    } finally {
      publication.resolve()
      if (!published) await dispose().catch(() => {})
    }
  }

  return {
    config,
    stateStore: store,
    liveAgyAgents,

    async createAgent(ownerCtx, options) {
      const presetId = options?.meta?.agentPreset
      // Mobile Remote creates directly through agents.create(). Keep independent
      // SDK research contexts, inherited children and resume/createFromData intact.
      if (isRetiredAgyPresetId(presetId) && !options.meta.parentSession && ctx.get?.('sessionController')) {
        throw new Error(`agy2dsh: preset "${presetId}" is available for existing sessions only. Choose AGY Native for a new session.`)
      }
      if (!shouldUseNativeAgyAgent({ presetId })) {
        const delegate = await resolveNative()
        // For legacy compatibility presets only, default provider to `antigravity-acp`
        // only when the caller did not explicitly choose another provider.
        // Stock and third-party presets keep their exact caller/host model selection untouched.
        let nextOptions = options
        if (isDshNativeAgyPreset(presetId) && !options?.agentOptions?.provider) {
          nextOptions = {
            ...options,
            agentOptions: {
              ...(options?.agentOptions ?? {}),
              provider: AGY_PROVIDER_ID,
              model: options?.agentOptions?.model || 'gemini-4-neon',
            },
          }
        }
        return await delegate.createAgent(ownerCtx, nextOptions)
      }

      return routeData(ownerCtx, { ...options, mode: 'create' }, undefined,
        signal => ctx.sessionData.create(options.sessionId, options.meta, { ...options, signal }))
    },

    async resume(ownerCtx, options) {
      const id = options.resumeSessionId
      const savedState = store.get(id)
      // Peek at the recorded preset without claiming a write handle. Native
      // sessions stay on the stock `resume` path, which keeps its own repair,
      // parent linking and owner-disposal cancellation.
      let presetId = savedState?.presetId
      try {
        const data = await ctx.sessionData.open(id, { mode: 'read', signal: options.signal })
        try { presetId = data.getState('agentPreset')?.value ?? data.header.agentPreset ?? presetId }
        finally { await data.close() }
      } catch { /* stock resume reports its own load failure */ }
      if (!shouldUseNativeAgyAgent({ presetId, savedState })) {
        const delegate = await resolveNative()
        return await delegate.resume(ownerCtx, options)
      }
      return routeData(ownerCtx, { ...options, mode: 'restore' }, undefined,
        signal => ctx.sessionData.open(id, { mode: 'write', signal }))
    },

    createFromData(ownerCtx, data, options) {
      return routeData(ownerCtx, options, data)
    },

    async disposeAll() {
      stopped = true
      const results = await Promise.allSettled([...lifecycles].map(dispose => dispose()))
      if (!shared) store.close()
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (failures.length) throw new AggregateError(failures, 'agy2dsh: agent disposal failed')
    },
  }
}

/**
 * Synchronous Cordis plugin entry.
 */
export function apply(ctx, rawConfig = {}) {
  let nativeFactory
  let nativeDispose
  const mountNative = async () => {
    try {
      const mod = await importHostModule('@deepseek-ai/dsh-agent-loop')
      const AgentLoopCtor = mod.AgentLoop || mod.default
      if (!AgentLoopCtor || typeof ctx.plugin !== 'function') return
      const capturedAgents = new Proxy(ctx.agents, {
        get(target, prop, receiver) {
          if (prop === 'setFactory') {
            return (factory) => {
              nativeFactory = factory
              return () => { if (nativeFactory === factory) nativeFactory = undefined }
            }
          }
          const val = Reflect.get(target, prop, receiver)
          return typeof val === 'function' ? val.bind(target) : val
        },
      })
      const shadowCtx = Object.create(ctx, {
        agents: { value: capturedAgents, enumerable: true },
      })
      const loopFiber = shadowCtx.plugin(AgentLoopCtor, {
        maxParallelToolCalls: rawConfig?.maxParallelToolCalls ?? 8,
      })
      nativeDispose = () => loopFiber?.dispose?.()
      await loopFiber
    } catch {
      /* optional outside full DSH host */
    }
  }
  const nativeReady = mountNative()

  const router = createRoutingAgentFactory(ctx, rawConfig, {
    getNativeFactory: () => nativeFactory,
    nativeReady,
  })

  const unsetFactory = ctx.agents.setFactory(router)

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => async () => {
      unsetFactory?.()
      try { await router.disposeAll() } finally { await nativeDispose?.() }
    })
  }
  return router
}
