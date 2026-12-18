import assert from 'node:assert/strict'
import test from 'node:test'
import { parseAgyQuota, probeAgyQuota } from '../src/acp/agy-quota.mjs'
import { createHostActionHandler, hostActionPolicy } from '../src/webui/host-actions.mjs'

const output = JSON.stringify({
  status: 'SUCCESS',
  response: 'private CLI banner',
  command: { name: 'usage', data: { groups: [{
    name: 'Gemini Models', detail: 'private account metadata',
    buckets: [
      { name: 'Weekly', window: 'weekly', remaining_fraction: .9575, reset_time: '2026-12-19T09:00:00Z' },
      { window: '5h', remaining_amount: 0, reset_time: '1970-01-01T00:00:00Z' },
      { name: 'Remaining examples', remaining_amount: 12 },
      { window: 'weekly', remaining_fraction: 0 },
      { window: 'daily', remaining_fraction: 100 },
    ],
  }] } },
})
const origin = 'https://dsh.example'
const request = (action, { from = origin, extra = {} } = {}) => new Request(origin + '/api/agy2dsh.host-actions', {
  method: 'POST',
  headers: { origin: from, 'content-type': 'application/json', 'x-agy2dsh-action': '1', 'sec-fetch-site': 'same-origin' },
  body: JSON.stringify({ action, ...extra }),
})

test('structured official usage preserves known zeros, counts, proportions and timestamps but never raw output', () => {
  const newer = parseAgyQuota(output, { version: '1.6.0' })
  const [weekly, rolling, measured, zero, invalid] = newer[0].buckets
  assert.deepEqual(weekly, { window: 'weekly', label: 'Weekly', fraction: .9575, amount: null, resetAt: '2026-12-19T09:00:00.000Z' })
  assert.deepEqual(rolling, { window: '5h', label: '5h', fraction: null, amount: 0, resetAt: null })
  assert.equal(measured.amount, 12)
  assert.equal(zero.fraction, 0)
  assert.equal(invalid.fraction, null)
  assert.equal(parseAgyQuota(output, { version: '1.5.26' })[0].buckets[1].amount, null)
  assert.equal(parseAgyQuota(output)[0].buckets[1].amount, null)
  assert.doesNotMatch(JSON.stringify(newer), /private/)
  assert.deepEqual(parseAgyQuota('{"status":"ERROR"}'), [])
  assert.deepEqual(parseAgyQuota('{"status":"SUCCESS","command":{"name":"unrelated","data":{"groups":[]}}}'), [])
})

test('the subprocess executes only the official usage subcommand with the configured AGY profile', async () => {
  const previous = process.env.TEST_AGY_QUOTA_PRIVATE_KEY
  process.env.TEST_AGY_QUOTA_PRIVATE_KEY = 'must-not-pass-to-cli'
  try {
    let launches = 0
    const parsed = await probeAgyQuota({
      executable: '/fixture/agy', geminiDir: '/fixture/profile', appDataDir: 'custom',
      exec: async (bin, args, options) => {
        launches++
        assert.equal(bin, '/fixture/agy')
        assert.deepEqual(args, ['--gemini-dir', '/fixture/profile', '--app-data-dir', 'custom', 'usage', '--json'])
        assert.equal(options.shell, false)
        assert.equal(options.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
        assert.equal(options.env.TEST_AGY_QUOTA_PRIVATE_KEY, undefined)
        assert.equal(options.timeout, 12_000)
        return { stdout: output, stderr: 'sensitive' }
      },
    })
    assert.equal(launches, 1)
    assert.equal(parsed[0].buckets[0].fraction, .9575)
  } finally {
    if (previous === undefined) delete process.env.TEST_AGY_QUOTA_PRIVATE_KEY
    else process.env.TEST_AGY_QUOTA_PRIVATE_KEY = previous
  }
})

test('quota host action requires explicit same-origin opt-in, keeps data private, and throttles repeat clicks', async () => {
  const settings = { acp: { geminiDir: '/configured', executable: '/fixture/agy' } }
  let launches = 0
  const opts = {
    inspectAuth: async () => ({ status: 'authenticated' }),
    inspectBinary: async ({ readVersion }) => ({ found: true, path: '/fixture/agy', version: readVersion ? '1.6.0' : null }),
    readQuota: async args => {
      launches++
      assert.equal(args.executable, '/fixture/agy')
      assert.equal(args.geminiDir, '/configured')
      assert.equal(args.version, '1.6.0')
      return parseAgyQuota(output)
    },
  }
  const closed = createHostActionHandler(() => settings, { ...opts, policy: hostActionPolicy({}) })
  assert.equal((await closed(request('quota'))).status, 403)
  const policy = hostActionPolicy({ AGY2DSH_WEB_ACTION_ORIGIN: origin, AGY2DSH_WEB_ACTIONS: 'quota' })
  const handler = createHostActionHandler(() => settings, { ...opts, policy })
  assert.equal((await handler(request('quota', { from: 'https://another.example' }))).status, 403)
  assert.equal((await handler(request('quota', { extra: { executable: '/not-allowed' } }))).status, 400)
  assert.equal(launches, 0)
  assert.equal((await (await handler(request('status'))).json()).actions.quota, true)
  const ready = await handler(request('quota'))
  assert.equal(ready.status, 200)
  assert.equal(ready.headers.get('cache-control'), 'no-store')
  assert.equal((await ready.json()).groups[0].buckets[0].fraction, .9575)
  const repeat = await handler(request('quota'))
  assert.equal(repeat.status, 429)
  assert.equal((await repeat.json()).code, 'quota-refresh-limited')
  assert.equal(launches, 1)
  const failing = createHostActionHandler(() => settings, { ...opts, policy,
    readQuota: async () => { throw Error('private token and diagnostic') } })
  assert.deepEqual(await (await failing(request('quota'))).json(), { ok: false, code: 'quota-unavailable' })
})
