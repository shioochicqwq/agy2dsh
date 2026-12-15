import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PRODUCT_MODES, requestedProductProbe, runProductModelProbe } from './fixtures/product-model-probe.mjs'

const config = {
  kind: 'sonnet', model: 'claude-sonnet-5-5', marker: 'ACP_PRODUCT_OK',
  modes: ['agy-native', 'standard'],
}
const sessions = new Map([['agy-native', 'a'], ['standard', 's']])

test('product probe requires explicit marked independent test profile and bounded mode list', () => {
  assert.equal(requestedProductProbe({}), null)
  assert.throws(() => requestedProductProbe({ AGY2DSH_PRODUCT_PROBE: 'sonnet' }), /isolated AGY wrapper/)
  const home = mkdtempSync(join(tmpdir(), 'agy2dsh-probe-unit-'))
  const env = {
    AGY2DSH_PRODUCT_PROBE: 'sonnet',
    AGY2DSH_PRODUCT_AGY_WRAPPER: '/operator/isolated/agy-wrapper',
    AGY2DSH_PRODUCT_ISOLATION_CONFIRMED: '1',
    AGY2DSH_PRODUCT_TEST_HOME: home,
  }
  try {
    assert.throws(() => requestedProductProbe(env), /marked independent test HOME/)
    writeFileSync(join(home, '.agy2dsh-disposable-profile'), '')
    assert.deepEqual(requestedProductProbe(env).modes, ['agy-native'])
    assert.deepEqual(requestedProductProbe({
      ...env, AGY2DSH_PRODUCT_MODES: PRODUCT_MODES.join(','),
    }).modes, PRODUCT_MODES)
    assert.deepEqual(PRODUCT_MODES, ['agy-native', 'standard', 'ptc', 'minimal', 'cordis'])
    assert.deepEqual(requestedProductProbe({ ...env, AGY2DSH_PRODUCT_MODES: 'agy-optimized-preview' }).modes, ['agy-optimized-preview'])
    assert.throws(() => requestedProductProbe({ ...env, AGY2DSH_PRODUCT_MODES: 'standard,standard' }), /invalid/)
    assert.throws(() => requestedProductProbe({ ...env, AGY2DSH_PRODUCT_MODES: 'agy-optimized-e2' }), /invalid/)
    const reusedLogin = { ...env, AGY2DSH_PRODUCT_EXISTING_LOGIN_NATIVE_ONLY: '1' }
    assert.equal(requestedProductProbe(reusedLogin).existingLoginNativeOnly, true)
    for (const testEnv of [
      { AGY2DSH_PRODUCT_PROBE: 'mock' }, { AGY2DSH_PRODUCT_MODES: 'standard' },
      { AGY2DSH_PRODUCT_MODES: 'agy-optimized-preview' }, { AGY2DSH_PRODUCT_MODES: 'agy-native,ptc' },
    ]) {
      assert.throws(() => requestedProductProbe({ ...reusedLogin, ...testEnv }), /existing AGY login is allowed only/)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function wireFixture({ firstText = config.marker, firstReason = 'idle', failWait = false } = {}) {
  const calls = []
  const rpc = async (endpoint, { request }) => {
    calls.push([endpoint, request.sessionId])
    const ok = (value) => ({ status: 200, result: { ok: true, value } })
    switch (endpoint) {
      case 'session/selectModel':
        assert.equal(request.provider, 'antigravity-acp')
        assert.equal(request.model, config.model)
        return ok({ selected: { provider: request.provider, model: request.model } })
      case 'session/state': return ok({ cursor: 19 })
      case 'session/prompt':
        assert.equal(request.mode, 'queue')
        assert.match(request.requestId, /^[a-f0-9-]{36}$/)
        assert.deepEqual(request.content, [{ type: 'text', text: 'Reply exactly ACP_PRODUCT_OK. Do not use tools.' }])
        return ok({ accepted: true })
      case 'session/wait':
        assert.equal(request.afterSeq, 19)
        assert.equal(request.timeoutMs, 30_000)
        if (failWait) throw new Error('network failure with untrusted details')
        return ok({
          reason: request.sessionId === 'a' ? firstReason : 'idle', output: {
            truncated: false,
            records: [{ type: 'event', event: { type: 'assistant/message', data: {
              message: { role: 'assistant', content: [{ type: 'text', text: request.sessionId === 'a' ? firstText : config.marker }] },
            }} }],
          },
        })
      case 'session/cancel': return ok({ accepted: true })
      default: assert.fail('unexpected RPC')
    }
  }
  return { calls, rpc }
}

test('product probe checks a committed assistant text match through DSH session RPCs', async () => {
  const { calls, rpc } = wireFixture()
  const rows = await runProductModelProbe(rpc, { config, sessions })
  assert.deepEqual(rows.map(({ mode, markerMatched }) => [mode, markerMatched]), [['agy-native', true], ['standard', true]])
  assert.deepEqual(calls.filter(([endpoint]) => endpoint === 'session/prompt').map(([, sess]) => sess), ['a', 's'])
})

test('product probe cancels and sends no second prompt after mismatch, approval, or wait failure', async () => {
  for (const input of [{ firstText: 'wrong' }, { firstReason: 'input-required' }, { failWait: true }]) {
    const { calls, rpc } = wireFixture(input)
    await assert.rejects(runProductModelProbe(rpc, { config, sessions }), /no further prompts sent/)
    assert.deepEqual(calls.filter(([endpoint]) => endpoint === 'session/prompt').map(([, sess]) => sess), ['a'])
    assert.deepEqual(calls.at(-1), ['session/cancel', 'a'])
  }
})
