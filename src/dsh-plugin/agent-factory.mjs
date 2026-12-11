/**
 * Thin routing AgentFactory for DSH 0.2.3-alpha.3 (`agy2dsh/agent-factory`).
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
import { createRequire } from 'node:module'
import { AgyAcpAgent } from './acp-agent.mjs'
import { AgyStateStore } from '../acp/state-store.mjs'
import { openAgyAcp } from '../acp/agy-acp.mjs'
import { AGY_PROVIDER_ID, resolveSharedConfig } from '../config.mjs'
import { getPresetDescriptor } from '../harness-groups.mjs'

export const name = 'agy2dsh-agent-factory'
export const inject = ['agents', 'sessions', 'sessionProjections', 'agy2dsh']

const NATIVE_ACP_AGENT_GROUPS = new Set(['agy-native', 'agy-optimized'])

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

async function importHostModule(specifier) {
  try {
    return await import(specifier)
  } catch {
    const hostReq = createRequire(process.argv[1] || import.meta.url)
    return await import(hostReq.resolve(specifier))
  }
}

/**
 * Create the thin routing factory (usable inside live DSH 0.2.3-alpha.3 and tests).
 */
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
  const store = stateStore ?? ctx.get?.('agy2dsh')?.stateStore ?? new AgyStateStore(config.stateFile)
  const liveAgyAgents = new Map()
  const resolveNative = async () => {
    await nativeReady
    return typeof getNativeFactory === 'function' ? getNativeFactory() : nativeFactory
  }

  const emitEvent = emitAgentEvent ?? ((eventName, payload) => {
    try {
      if (typeof ctx?.emit === 'function') {
        ctx.emit(eventName, payload)
      }
    } catch { /* isolate observer errors */ }
  })

  async function publishAgyAgent(ownerCtx, { session, stored, agentOptions, setup, source, presetId }) {
    let createScopeFn
    let agentEventsFn
    try {
      const scopeMod = await importHostModule('@deepseek-ai/dsh-scope')
      createScopeFn = scopeMod.createScope
    } catch { /* optional in standalone unit tests */ }
    try {
      const agentMod = await importHostModule('@deepseek-ai/dsh-agent')
      agentEventsFn = agentMod.agentEvents
    } catch { /* optional in standalone unit tests */ }

    const agent = new AgyAcpAgent({
      ctx,
      agentCtx: ownerCtx,
      session,
      options: agentOptions,
      config: resolveSharedConfig(ctx, rawConfig),
      stateStore: store,
      presetId,
      connect,
      stepBarrier,
      emitAgentEvent: (ev, payload) => emitEvent(ev, payload),
      emitAssistantStream: (payload) => emitEvent('agent/assistant-stream', payload),
    })

    let scope
    if (typeof createScopeFn === 'function') {
      scope = createScopeFn(ctx, agent)
      agent.scope = scope
      agent.ctx = scope.ctx
    }
    if (typeof agentEventsFn === 'function') {
      const dispatch = agentEventsFn(ctx, agent)
      agent._emitAgentEvent = (ev, payload) => {
        if (ev === 'agent/status') dispatch.emit('agent/status', { status: payload.status })
        else emitEvent(ev, payload)
      }
      agent._emitAssistantStream = (payload) => {
        dispatch.emit('agent/assistant-stream', { frame: payload.frame })
      }
    }
    const agentCtx = agent.ctx

    let detachSession
    let detachAgent
    let closed = false

    const dispose = async () => {
      if (closed) return
      closed = true
      liveAgyAgents.delete(agent.id)
      await agent.dispose().catch(() => {})
      try { await detachAgent?.() } catch { /* ignore */ }
      try { await scope?.rawDispose?.() } catch { /* ignore */ }
      try { await detachSession?.() } catch { /* ignore */ }
      try { await stored?.handle?.close?.() } catch { /* ignore */ }
    }

    if (stored?.handle) {
      const syncNewEvents = () => {
        try {
          if (typeof session.snapshotEvents !== 'function') return
          const all = session.snapshotEvents()
          if (all.length > stored.storedCount) {
            const delta = all.slice(stored.storedCount)
            stored.storedCount = all.length
            void stored.handle.append(delta).catch(() => {})
          }
        } catch { /* ignore */ }
      }
      if (typeof ctx?.on === 'function') {
        ctx.on('session/event', (ev) => {
          if (ev?.session?.id === session.id) syncNewEvents()
        })
      }
      syncNewEvents()
    }

    if (typeof ctx.sessions?.enter === 'function') {
      detachSession = ctx.sessions.enter(session)
      ctx.sessions.announce?.(session)
    }

    if (typeof setup === 'function') {
      const commit = await setup(agentCtx, agent)
      commit?.commit?.()
    }

    if (typeof ctx.agents?.enter === 'function') {
      detachAgent = ctx.agents.enter(agent)
      await ctx.agents.announce?.(agent, source)
    }

    liveAgyAgents.set(agent.id, { agent, dispose })
    return { agent, dispose }
  }

  return {
    config,
    stateStore: store,
    liveAgyAgents,

    async createAgent(ownerCtx, options) {
      const presetId = options?.meta?.agentPreset
      if (!shouldUseNativeAgyAgent({ presetId })) {
        const delegate = await resolveNative()
        if (!delegate) {
          throw new Error('agy2dsh-agent-factory: no native AgentLoop delegate available')
        }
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

      const session = ctx.sessions.prepare(options.sessionId, {
        ...(options.seed === undefined ? {} : { seed: options.seed }),
        ...(options.meta === undefined ? {} : { meta: options.meta }),
        ...(options.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount }),
      })

      let stored
      const persistence = ctx.get?.('sessionPersistence')
      if (persistence) {
        const handle = await persistence.create(session.header, {
          inheritedEventCount: session.inheritedEventCount,
        })
        stored = { handle, storedCount: 0 }
      }

      return await publishAgyAgent(ownerCtx, {
        session,
        stored,
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        source: 'startup',
        presetId,
      })
    },

    async resume(ownerCtx, options) {
      const sessionId = options?.resumeSessionId
      const persistence = ctx.get?.('sessionPersistence')
      const savedState = store.get(sessionId)

      let presetId = savedState?.presetId
      if (!presetId && persistence) {
        try {
          const observed = await ctx.get?.('sessionQuery')?.observeSession?.(sessionId)
          presetId = observed?.header?.agentPreset
          observed?.[Symbol.dispose]?.()
        } catch { /* fall through */ }
      }

      if (!shouldUseNativeAgyAgent({ presetId, savedState })) {
        const delegate = await resolveNative()
        if (!delegate) {
          throw new Error('agy2dsh-agent-factory: no native AgentLoop delegate available for resume')
        }
        return await delegate.resume(ownerCtx, options)
      }

      let session
      let stored
      if (persistence) {
        const loaded = await persistence.load(sessionId)
        session = ctx.sessions.prepare(sessionId, {
          meta: loaded.header,
          seed: loaded.events,
          inheritedEventCount: loaded.inheritedEventCount,
        })
        stored = { handle: loaded.handle, storedCount: loaded.events?.length ?? 0 }
      } else {
        session = ctx.sessions.prepare(sessionId, {
          meta: {
            ...(savedState?.cwd ? { cwd: savedState.cwd } : {}),
            ...(savedState?.presetId ? { agentPreset: savedState.presetId } : {}),
          },
        })
      }

      return await publishAgyAgent(ownerCtx, {
        session,
        stored,
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        source: 'resume',
        presetId: savedState?.presetId || session.header?.agentPreset,
      })
    },

    async disposeAll() {
      const items = [...liveAgyAgents.values()]
      await Promise.allSettled(items.map((item) => item.dispose()))
    },
  }
}

/**
 * Synchronous Cordis plugin entry mounted on DSH 0.2.3-alpha.3.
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
        agents: [],
        maxParallelToolCalls: rawConfig?.maxParallelToolCalls ?? 8,
      })
      nativeDispose = () => loopFiber?.dispose?.()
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
      await router.disposeAll()
      await nativeDispose?.()
    })
  }
  return router
}
