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

    try {
      // alpha.3 routes live events to the owning write handle. Only the
      // unpublished seed suffix (including session/end-seed) needs appending.
      if (stored) {
        const suffix = session.snapshotEvents(stored.storedCount)
        if (suffix.length) await stored.handle.append(suffix)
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
    } catch (error) {
      await dispose()
      throw error
    }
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
      if (persistence) {
        try {
          const observed = await ctx.get?.('sessionQuery')?.observeSession?.(sessionId)
          try {
            presetId = observed?.projections?.values?.agentPreset ?? observed?.header?.agentPreset ?? presetId
          } finally { observed?.[Symbol.dispose]?.() }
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
        const { interruptedTurnClosers } = await importHostModule('@deepseek-ai/dsh-session')
        const { signal } = options
        const handle = await persistence.open(sessionId, 'write', { signal })
        try {
          const { events, eventState } = await handle.read(0, undefined, { signal })
          signal?.throwIfAborted()
          session = ctx.sessions.prepare(sessionId, {
            meta: structuredClone(handle.header),
            seed: [...events, ...interruptedTurnClosers(events)],
            inheritedEventCount: handle.inheritedEventCount,
            eventState,
          })
          stored = { handle, storedCount: events.length }
        } catch (error) {
          await handle.close().catch(() => {})
          throw error
        }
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
        presetId,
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
