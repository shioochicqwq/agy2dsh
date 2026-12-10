import assert from 'node:assert/strict'
import { isAbsolute, join } from 'node:path'
import { existsSync, realpathSync } from 'node:fs'
import { userInfo } from 'node:os'
import { randomUUID } from 'node:crypto'

export const PRODUCT_MODES = Object.freeze([
  'agy-native', 'standard', 'ptc', 'minimal', 'cordis', 'agy-optimized-preview',
])

/**
 * Opt-in only. The wrapper must provide the isolated auth/fixture context; the
 * test never finds, reads, copies or links a host OAuth file. A configured live
 * run and a local binary + mock run are deliberately separate.
 */
export function requestedProductProbe(env = process.env) {
  const kind = env.AGY2DSH_PRODUCT_PROBE
  if (!kind) return null
  if (!['mock', 'sonnet'].includes(kind)) throw new Error('unknown product probe')
  const wrapper = env.AGY2DSH_PRODUCT_AGY_WRAPPER
  if (!wrapper || !isAbsolute(wrapper) || wrapper === env.AGY_BIN ||
      env.AGY2DSH_PRODUCT_ISOLATION_CONFIRMED !== '1') {
    throw new Error('explicit separate isolated AGY wrapper + confirmation required')
  }
  const configuredHome = env.AGY2DSH_PRODUCT_TEST_HOME
  if (!configuredHome || !isAbsolute(configuredHome)) throw new Error('explicit disposable HOME required')
  const home = realpathSync(configuredHome)
  const normalHome = realpathSync(userInfo().homedir)
  if (home === normalHome || !existsSync(join(home, '.agy2dsh-disposable-profile'))) {
    throw new Error('refusing to write product overlay without a marked independent test HOME')
  }
  const modes = env.AGY2DSH_PRODUCT_MODES?.split(',') ?? ['agy-native']
  if (modes.length === 0 || new Set(modes).size !== modes.length ||
      modes.some((name) => !PRODUCT_MODES.includes(name))) {
    throw new Error('invalid product probe mode list')
  }
  return {
    kind, wrapper, home, modes,
    model: kind === 'sonnet' ? 'claude-sonnet-5-5' : 'gemini-4-neon',
    marker: kind === 'sonnet' ? 'ACP_PRODUCT_OK' : 'MOCK_AGY_BYOK_OK',
  }
}

/** Run via the same authenticated DSH HTTP RPCs used by the Web UI. */
export async function runProductModelProbe(rpc, { config, sessions }) {
  const call = async (endpoint, args) => {
    const reply = await rpc(endpoint, args)
    if (reply.status !== 200 || reply.result?.ok !== true) {
      const code = reply.result?.error?.code
      const tag = typeof code === 'string' && /^[a-z/-]{1,64}$/.test(code) ? code : 'unknown'
      throw new Error(`product probe API ${endpoint} failed (HTTP ${reply.status}; ${tag})`)
    }
    return reply.result.value
  }
  const summaries = []
  for (const mode of config.modes) {
    const sessionId = sessions.get(mode)
    assert.ok(sessionId, 'local session created')
    const { selected } = await call('session/selectModel', {
      request: { sessionId, provider: 'antigravity-acp', model: config.model },
    })
    assert.equal(selected.provider, 'antigravity-acp')
    assert.equal(selected.model, config.model)
    const initial = await call('session/state', { request: { sessionId } })
    let reason = 'rpc-error'
    let markerMatched = false
    try {
      const { accepted } = await call('session/prompt', {
        request: { sessionId, requestId: randomUUID(), mode: 'queue',
          content: [{ type: 'text', text: `Reply exactly ${config.marker}. Do not use tools.` }] },
      })
      assert.equal(accepted, true)
      const wait = await call('session/wait', {
        request: { sessionId, timeoutMs: 30_000, afterSeq: initial.cursor, maxMessages: 12 },
      })
      reason = ['idle', 'input-required', 'timeout'].includes(wait.reason) ? wait.reason : 'invalid-wait'
      const content = (wait.output?.records ?? [])
        .filter((row) => row?.type === 'event' && row.event?.type === 'assistant/message')
        .reverse().flatMap((row) => row.event.data?.message?.content ?? [])
        .filter((x) => x.type === 'text').map((x) => x.text).join('').trim()
      markerMatched = wait.output?.truncated === false && content === config.marker
    } catch { /* Do not print wire responses, prompts, auth errors or output text. */ }
    const entry = { mode, kind: config.kind, model: config.model, reason, markerMatched }
    summaries.push(entry)
    console.log('DSH product model probe ' + JSON.stringify(entry))
    if (reason !== 'idle' || !markerMatched) {
      await call('session/cancel', { request: { sessionId } }).catch(() => {})
      throw new Error(`mode ${mode}: stop=${reason}, exact output not verified; no further prompts sent`)
    }
  }
  return summaries
}
