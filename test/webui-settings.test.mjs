import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { readSettings } from '../src/webui/schema.mjs'

function walk(node, visit) {
  if (node == null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  visit(node)
  if (node.props) {
    for (const [k, v] of Object.entries(node.props)) {
      if (k !== 'children' && v && typeof v === 'object') walk(v, visit)
    }
  }
  if (node.children) walk(node.children, visit)
}

function findAll(root, pred) {
  const out = []
  walk(root, (node) => {
    if (pred(node)) out.push(node)
  })
  return out
}

function loadClient({ value = {}, base = {}, writable = true, revision = 11, catalog = { ok: true, value: { groups: [] } } } = {}) {
  let manifest, page, props, dictionaries
  let catalogEffect
  const state = []
  let index = 0
  const disposers = []
  const ops = []
  const primitives = [
    'SettingsForm', 'Switch', 'Button', 'Menu', 'Tooltip',
    'IconChevronDownOutlineRegular', 'IconWarningOutlineRegular', 'IconRefreshOutlineRegular',
  ]
  const components = Object.fromEntries(primitives.map((x) => [x, x]))
  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, p, ...children) => ({ type, props: p ?? {}, children }),
    useEffect(fn) { catalogEffect = fn },
    useId: () => 'test-id',
    useSyncExternalStore: (_sub, get) => get(),
    useState(init) {
      const i = index++
      return [i in state ? state[i] : init, (v) => { state[i] = typeof v === 'function' ? v(i in state ? state[i] : init) : v }]
    },
  }
  vm.runInNewContext(readFileSync(new URL('../src/webui/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: (m) => { manifest = m } } },
  })
  const mod = manifest.factory((id) =>
    id === 'react' ? react : id === '@deepseek-ai/dsh-client-ui-primitives/client' ? components : assert.fail(id),
  )
  const form = {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'ready', value, base, writable, revision }),
    mutate: async (...args) => { ops.push(args); return true },
  }
  const ctx = {
    locale: { register: (_ns, dicts) => { dictionaries = dicts; return () => {} } },
    remote: { models: { catalog: async () => catalog }, settings: { openSettingsDocument: async () => ({ ok: true }) }, $on: () => () => {} },
    on: () => () => {},
    configForms: { get: () => form, whileServed: (ids, fn) => { assert.equal(ids.join(), 'agy2dsh'); return fn() } },
    slots: {
      inject: (_n, fn) => fn(),
      register: (s, p) => {
        assert.equal(s.key, 'agy2dsh')
        assert.equal(s.name, 'plugins.bundle.config')
        page = p
        props = s.inject()
        return () => { page = null }
      },
    },
    effect: (fn) => disposers.push(fn()),
  }
  mod.apply(ctx)
  const render = () => { index = 0; return page({ ...props, t: (key) => key }) }
  const expand = (node) => {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') {
      const childProps = { ...node.props, children: node.children.length === 1 ? node.children[0] : node.children }
      return expand(node.type(childProps))
    }
    const nextProps = {}
    for (const [k, v] of Object.entries(node.props ?? {})) {
      nextProps[k] = (k === 'control' || k === 'action' || k === 'anchor') ? expand(v) : v
    }
    return { ...node, props: nextProps, children: (node.children ?? []).map(expand) }
  }
  return { manifest, mod, props, ops, disposers, dictionaries, render, expand, getPage: () => page, loadCatalog: () => catalogEffect() }
}

test('pure Provider settings page omits retired preset/edit/scope controls and stages version-fenced mutations', async () => {
  const value = { defaultPreset: 'agy-optimized-e2', acp: { mcpChannelMode: 'auto' } }
  const catalog = { ok: true, value: { groups: [] } }
  const env = loadClient({ value, catalog })
  assert.equal(env.manifest.id, 'agy2dsh')
  assert.ok(env.mod.inject.includes('remote.models'))
  assert.equal(await env.props.query(), catalog)

  const first = env.render()
  assert.equal(first.type, 'SettingsForm')
  const rows = findAll(first, (n) => typeof n.type === 'function' && n.type.name === 'SettingRow')
  const labels = rows.map((r) => r.props.label)
  for (const retired of ['mode', 'stockDshMode', 'piEdit', 'disclosure', 'provider', 'summaryScope']) {
    assert.ok(!labels.includes(retired), `retired control "${retired}" must not appear`)
  }
  assert.deepEqual(labels, ['channel', 'identity', 'fallbackEnabled', 'fallback', 'nativeCheckpointPolicy'])

  const pickerByLabel = (view, label) => findAll(view, (n) => typeof n.type === 'function' && n.props?.label === label && typeof n.props?.pick === 'function')[0].props
  assert.equal(pickerByLabel(first, 'nativeCheckpointPolicy').value, 'ask')
  assert.equal(pickerByLabel(first, 'nativeCheckpointPolicy').disabled, false)
  pickerByLabel(first, 'channel').pick('unified')
  assert.equal(env.ops.length, 0)
  await env.render().props.onSave()
  assert.deepEqual(
    JSON.parse(JSON.stringify(env.ops)),
    [[[
      { op: 'set', path: ['acp', 'mcpChannelMode'], value: 'unified' },
    ], 11]],
  )

  env.disposers.reverse().forEach((fn) => fn())
  assert.equal(env.getPage(), null)
})

test('compaction fallback excludes AGY and stages both keys for selection and reset', async () => {
  const catalog = { ok: true, value: { groups: [
    { id: 'antigravity-acp', name: 'Antigravity', models: [{ id: 'claude-opus-5-5', name: 'Opus 5.5' }] },
    { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] },
  ] } }
  const value = { compactor: {} }
  const env = loadClient({ catalog, value })
  const picker = (label) => findAll(env.render(), (n) => n.props?.label === label && n.props.pick)[0].props
  assert.equal(picker('fallback').valueLabel, 'fallbackAuto')
  const dispose = env.loadCatalog()
  await new Promise((resolve) => setImmediate(resolve))
  const route = JSON.stringify(['deepseek-official', 'deepseek-flash'])
  assert.deepEqual(Array.from(picker('fallback').options, (item) => item.id), ['', 'provider:deepseek-official', route])
  picker('fallback').pick(route)
  assert.equal(picker('fallback').valueLabel, 'DeepSeek / Flash')
  assert.equal(env.ops.length, 0)
  await env.render().props.onSave()
  value.compactor = { fallbackProvider: 'deepseek-official', fallbackModel: 'deepseek-flash' }
  picker('fallback').pick('')
  assert.equal(picker('fallback').valueLabel, 'fallbackAuto')
  await env.render().props.onSave()
  assert.deepEqual(JSON.parse(JSON.stringify(env.ops)), [
    [[{ op: 'set', path: ['compactor', 'fallbackProvider'], value: 'deepseek-official' },
      { op: 'set', path: ['compactor', 'fallbackModel'], value: 'deepseek-flash' }], 11],
    [[{ op: 'unset', path: ['compactor', 'fallbackProvider'] },
      { op: 'unset', path: ['compactor', 'fallbackModel'] }], 11],
  ])
  dispose()
})

test('switching compaction fallback off keeps the saved model and disables the fallback picker', async () => {
  const value = { compactor: { fallbackProvider: 'other', fallbackModel: 'digest' } }
  const env = loadClient({ value })
  const control = (label) => findAll(env.render(), n => n.props?.label === label && (n.props.pick || n.type === 'Switch'))[0].props
  assert.equal(control('fallbackEnabled').checked, true)
  control('fallbackEnabled').onChange(false)
  assert.equal(control('fallback').disabled, true)
  assert.equal(control('fallback').valueLabel, 'other / digest')
  await env.render().props.onSave()
  value.compactor.fallbackEnabled = false
  assert.equal(control('fallbackEnabled').checked, false)
  control('fallbackEnabled').onChange(true)
  assert.equal(control('fallback').disabled, false)
  assert.equal(control('fallback').valueLabel, 'other / digest')
  await env.render().props.onSave()
  assert.deepEqual(JSON.parse(JSON.stringify(env.ops)), [false, true].map(enabled => [
    [{ op: 'set', path: ['compactor', 'fallbackEnabled'], value: enabled }], 11,
  ]))
})

test('settings page keeps bilingual parity, uses tooltips instead of inline prose, and gates read-only controls', async () => {
  const env = loadClient({
    value: {
      acp: { mcpChannelMode: 'auto' },
      prompt: { identity: { enabled: true } },
      compactor: { interceptNativeAutoCheckpoint: false },
    },
    writable: false,
  })
  assert.deepEqual(Object.keys(env.dictionaries.en).sort(), Object.keys(env.dictionaries.zh).sort())
  for (const lang of ['en', 'zh']) {
    for (const [k, v] of Object.entries(env.dictionaries[lang])) {
      assert.equal(typeof v, 'string', `${lang}.${k}`)
      assert.ok(v.trim().length > 0, `${lang}.${k} non-empty`)
    }
  }

  const tree = env.render()
  assert.equal(findAll(tree, (n) => n.type === 'p').length, 0)

  const rows = findAll(tree, (n) => typeof n.type === 'function' && n.type.name === 'SettingRow')
  const rowByLabel = Object.fromEntries(rows.map((r) => [r.props.label, r.props]))
  for (const explained of ['channel', 'identity', 'fallbackEnabled', 'fallback', 'nativeCheckpointPolicy']) {
    assert.ok(typeof rowByLabel[explained].help === 'string' && rowByLabel[explained].help.length > 0, explained)
  }

  const expanded = env.expand(tree)
  const tooltips = findAll(expanded, (n) => n.type === 'Tooltip')
  assert.ok(tooltips.length >= 5)
  for (const tip of tooltips) {
    assert.equal(tip.props.portal, true)
    assert.equal(tip.props.openOnClick, true)
    assert.equal(findAll(tip, (n) => n.type === 'IconWarningOutlineRegular').length, 1)
  }

  for (const sw of findAll(tree, (n) => n.type === 'Switch')) {
    assert.equal(sw.props.disabled, true)
  }
  for (const picker of findAll(tree, (n) => typeof n.type === 'function' && n.type.name === 'Picker')) {
    assert.equal(picker.props.disabled, true)
  }
})

test('host read samples current volatile values without dropping unedited host-only config', () => {
  let mode = 'auto'
  const x = { acp: { mcpChannelMode: { get: () => mode }, executable: '/host/agy' }, extra: ['x'] }
  assert.equal(readSettings(x).acp.mcpChannelMode, 'auto')
  mode = 'unified'
  assert.deepEqual(readSettings(x), { acp: { mcpChannelMode: 'unified', executable: '/host/agy' }, extra: ['x'] })
})

test('host diagnostics keep the installed CLI, worker, cached login, listing and actual quota outcome distinct', async () => {
  const env = loadClient()
  env.props.hostAction = async () => ({ ok: true, binary: { found: true, version: '1.5.31' },
    sqlite: { state: 'verified', agyVersion: '1.5.28' }, auth: 'authenticated', mcp: { detected: 'unknown' },
    catalog: { source: 'fallback', issue: 'empty', count: 3, observed: 1, estimated: 2, lastCall: 'quota' } })
  env.expand(env.render())
  const dispose = env.loadCatalog()
  await new Promise(resolve => setImmediate(resolve))
  const values = findAll(env.expand(env.render()), n => n.type === 'dd').map(n => n.children[0])
  assert.deepEqual(values, ['1.5.31', 'sqlite.verified · 1.5.28', 'auth.authenticated', 'catalog.fallback · 3 · model.empty',
    'measured 1 · estimated 2 · model.unknown 0', 'model.quota', 'unknown'])
  dispose()
})

test('nativeCheckpointPolicy defaults to ask and saves changes without any binary hard-block toggle', async () => {
  const value = { compactor: {} }
  const env = loadClient({ value })
  const control = (label) => findAll(env.render(), n => n.props?.label === label && (n.props.pick || n.type === 'Switch'))[0].props
  assert.equal(control('nativeCheckpointPolicy').value, 'ask')
  assert.equal(control('nativeCheckpointPolicy').disabled, false)
  assert.deepEqual(
    Array.from(control('nativeCheckpointPolicy').options, (item) => item.id),
    ['ask', 'dsh-recompact', 'keep-agy'],
  )

  control('nativeCheckpointPolicy').pick('keep-agy')
  assert.equal(control('nativeCheckpointPolicy').value, 'keep-agy')
  await env.render().props.onSave()
  assert.deepEqual(JSON.parse(JSON.stringify(env.ops)), [
    [[{ op: 'set', path: ['compactor', 'nativeCheckpointPolicy'], value: 'keep-agy' }], 11],
  ])
  assert.deepEqual(findAll(env.render(), n => n.props?.label === 'nativeCheckpoint'), [])
})

test('Web Settings queries quota only after authorized button click and renders the official remaining share', async () => {
  const env = loadClient()
  const calls = []
  env.props.hostAction = async action => {
    calls.push(action)
    if (action === 'status') return { ok: true, binary: { found: true }, auth: 'authenticated', mcp: { detected: 'unified' }, actions: { quota: true } }
    assert.equal(action, 'quota')
    return { ok: true, checkedAt: '2026-12-18T10:00:00Z', groups: [
      { name: 'Claude and GPT models', buckets: [{ label: 'Weekly', fraction: .9575, amount: null, resetAt: null }] },
    ] }
  }
  const panel = () => env.expand(env.render())
  const refresh = () => findAll(panel(), n => n.type === 'Button' && n.children[0] === 'quotaRefresh')[0]
  assert.equal(refresh().props.disabled, true)
  assert.deepEqual(calls, [])
  const dispose = env.loadCatalog()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['status'])
  assert.equal(refresh().props.disabled, false)
  await refresh().props.onClick()
  assert.deepEqual(calls, ['status', 'quota'])
  const data = JSON.stringify(panel())
  assert.match(data, /Claude and GPT models/)
  assert.match(data, /95[.,]75\s*%/)
  dispose()
})
