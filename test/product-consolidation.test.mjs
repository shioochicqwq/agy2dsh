import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withAgyIdentity, stripStockCodingPersona, ANTIGRAVITY_IDENTITY, antigravityIdentityFor } from '../src/dsh-native/agy-identity.mjs'
import { splitSystemAndConversation } from '../src/acp/reconcile.mjs'
import { readNativeArtifacts } from '../src/acp/native-artifacts.mjs'
import { presentNativeArtifact } from '../src/dsh-plugin/artifact-present.mjs'
import { reviewNativePlan } from '../src/dsh-plugin/plan-review.mjs'
import { buildPatch } from '../scripts/generate-presets.mjs'
import { shouldUseNativeAgyAgent } from '../src/dsh-plugin/agent-factory.mjs'
import { materializeAgentBundle, resolveHarnessAcpOverlay } from '../src/dsh-native/agent-bundle.mjs'

const route = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
const stock = 'You are a coding agent powered by the gemini-4-neon model.'
const opener = 'You are an AI agent powered by DeepSeek Harness.'
const nativeId = 'a4d26831-02b1-411a-be11-234005b12072'
const appDataDir = 'antigravity-cli'

test('Antigravity identity is exact, provider-local and idempotent; does not rewrite user payloads', () => {
  const system = `${opener}\n\n${stock}\n\nKeep project instructions.`
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'Implement the feature.' }] }]
  const split = splitSystemAndConversation({ system, messages })
  const converted = withAgyIdentity(split.system, route)
  assert.equal(converted, ANTIGRAVITY_IDENTITY + '\n\nKeep project instructions.')
  assert.match(converted, /You are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team\./)
  assert.doesNotMatch(converted, /<artifacts>|request_feedback|<\/PLAN>/i)
  assert.equal(withAgyIdentity(converted, route), converted)
  assert.equal(withAgyIdentity(system, { ...route, provider: 'deepseek' }), system)
  for (const model of ['claude-sonnet-5-5', 'claude-sonnet-5-5-medium', 'claude-opus-5-5', 'future-model']) {
    const selected = { ...route, model }
    const original = `${opener}\n\nYou are a coding agent powered by the ${model} model.\n\nKeep project instructions.`
    assert.equal(antigravityIdentityFor(selected), ANTIGRAVITY_IDENTITY)
    assert.equal(withAgyIdentity(original, selected), ANTIGRAVITY_IDENTITY + '\n\nKeep project instructions.')
    assert.equal(withAgyIdentity(original, { ...selected, provider: 'cpa' }), original)
    assert.equal(withAgyIdentity('Summarize the conversation.', selected), 'Summarize the conversation.')
  }
  assert.equal(withAgyIdentity(system, { ...route, enabled: false }), system)
  assert.equal(withAgyIdentity(`${opener}\n\nYou are my custom persona.`, route),
    `${opener}\n\nYou are my custom persona.`)
  const creator = 'You help the user customize DeepSeek Harness itself.'
  assert.equal(withAgyIdentity(`${stock} ${creator}\n\nMore instructions.`, route),
    ANTIGRAVITY_IDENTITY + '\n\n' + creator + '\n\nMore instructions.')
  assert.equal(withAgyIdentity('You are a helpful software engineer assistant.', route), ANTIGRAVITY_IDENTITY)
  assert.deepEqual(split.messages, messages)
  assert.doesNotMatch(split.messages[0].content[0].text, /USER_REQUEST/)
})

test('AGY Native omits only the stock DSH coding-agent persona and keeps custom persona text', () => {
  assert.equal(stripStockCodingPersona(stock, route.model), '')
  assert.equal(stripStockCodingPersona(`${stock}\n\nUse project conventions.`, route.model), 'Use project conventions.')
  assert.equal(stripStockCodingPersona('You are my custom persona.', route.model), 'You are my custom persona.')
  assert.equal(stripStockCodingPersona(`${stock}\n\nYou are my custom persona.`, route.model), 'You are my custom persona.')
  assert.equal(stripStockCodingPersona(stock, 'other-model'), stock)
  assert.equal(stripStockCodingPersona(stock, ''), stock)
})

test('the installed upstream preset sources regenerate the checked-in patch exactly', (t) => {
  const root = process.env.AGY2DSH_DSH_DIR
  const web = root && [root, join(root, 'node_modules/@deepseek-ai/dsh')]
    .map(dir => join(dir, 'node_modules/@deepseek-ai/dsh-web-app')).find(dir => existsSync(dir))
  if (!web) return t.skip('stage DSH 0.3.0-rc.2 to verify exact roster parity')
  const yml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.equal(buildPatch(yml, web), yml)
  assert.doesNotMatch(yml, /id: preset-(?:agy-dsh-)?chat\b/)
  for (const mode of ['standard','ptc','cordis']) {
    const start = yml.indexOf(`\n- id: preset-${mode}\n`)
    assert.ok(start >= 0, mode)
    const canonical = yml.slice(start + 1).split('\n- ')[0]
    assert.match(canonical, /id: planning\b/)
    assert.match(canonical, /id: delegation\b/)
    assert.match(canonical, /id: skill-filesystem\b/)
    assert.match(canonical, /id: tool-schedule\b/)
    assert.doesNotMatch(canonical, /applyPatch: false/)
    assert.equal((canonical.match(/agy2dsh\/profile-fs/g) ?? []).length, 1)
  }
  // Minimal shares the compact command presentation, while retaining its
  // entire upstream tool roster and preset-scoped compaction engine.
  const minimal = yml.slice(yml.indexOf('\n- id: preset-minimal\n') + 1).split('\n- ')[0]
  const upstream = readFileSync(join(web, 'presets/minimal.patch.yml'), 'utf8').replaceAll('\r\n', '\n')
    .split('- insert:\n')[1].replace(/^ {4}/gm, '').trimEnd()
  assert.match(minimal, /name: '@deepseek-ai\/dsh-compaction-basic'/)
  assert.match(minimal, /name: 'agy2dsh\/compact-command'/)
  assert.equal(minimal.replace("name: 'agy2dsh/compact-command'", "name: '@deepseek-ai/dsh-command-compact'"), upstream)
  assert.match(yml, /State is persistent across command calls/)
  assert.equal(shouldUseNativeAgyAgent({ presetId: 'third-party', savedState: { presetId: 'agy-native' } }), false)
})

test('optimized preview is a controlled prompt experiment; native and E2 overlays are intact', () => {
  assert.equal(resolveHarnessAcpOverlay('agy-native', { cwd: '/project' }), null)
  const e2 = resolveHarnessAcpOverlay('agy-optimized-e2', { cwd: '/project' })
  const preview = resolveHarnessAcpOverlay('agy-optimized-preview', { cwd: '/project' })
  assert.notEqual(preview.agentName, e2.agentName)
  // The host's mounted shell dialect selects the preview shell surface; the
  // frozen E2 arm keeps its bash roster either way.
  const pwshPreview = resolveHarnessAcpOverlay('agy-optimized-preview', {
    cwd: '/project', shell: { dialect: 'pwsh', executable: 'C:\\Tools\\pwsh.exe', source: 'host' },
  })
  const bashPreview = resolveHarnessAcpOverlay('agy-optimized-preview', {
    cwd: '/project', shell: { dialect: 'bash', executable: 'bash', source: 'host' },
  })
  assert.deepEqual(pwshPreview.mcpTools, e2.mcpTools.map(t => (t === 'bash' ? 'pwsh' : t)))
  assert.deepEqual(bashPreview.mcpTools, e2.mcpTools)
  assert.equal(pwshPreview.acpMcpServers[0].args[2], 'optimized')
  assert.equal(bashPreview.acpMcpServers[0].args[2], 'optimized')
  assert.equal(e2.acpMcpServers[0].args[2], 'e2')
  assert.equal(pwshPreview.acpMcpServers[0].env.find(e => e.name === 'AGY2DSH_SHELL_DIALECT').value, 'pwsh')
  assert.equal(pwshPreview.acpMcpServers[0].env.find(e => e.name === 'AGY2DSH_SHELL_EXECUTABLE').value, 'C:\\Tools\\pwsh.exe')
  assert.equal(pwshPreview.acpMcpServers[0].env.find(e => e.name === 'DSH_PERMISSION_MODE').value, 'workspace-write')
  assert.equal(e2.acpMcpServers[0].env.some(e => e.name === 'AGY2DSH_HOST_ENTRY'), false)
  assert.match(e2.agentMarkdown, /Frozen Placeholder/)
  assert.match(preview.agentMarkdown, /## Verify the intended behavior/)
  assert.match(pwshPreview.agentMarkdown, /MCP pwsh tool for discovery/)
  assert.match(bashPreview.agentMarkdown, /MCP bash tool for discovery/)
  assert.match(preview.agentMarkdown, /## Work from evidence/)
  assert.ok(preview.agentMarkdown.length > e2.agentMarkdown.length)
  assert.ok(preview.agentMarkdown.length < 2400, 'candidate prompt budget, not a token/performance claim')
  assert.ok(shouldUseNativeAgyAgent({ presetId: 'agy-optimized-preview' }))
})

test('AGY agent materialization preserves an existing MCP configuration', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-mcp-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const overlay = resolveHarnessAcpOverlay('agy-optimized-preview', { cwd: dir, dshHome: dir })
  writeFileSync(join(dir, 'mcp_config.json'), '\uFEFF' + JSON.stringify({
    mcpServers: { user_server: { command: 'user-command', args: ['keep'] } },
    unrelated: true,
  }))
  materializeAgentBundle(overlay, { baseDir: dir })
  const saved = JSON.parse(readFileSync(join(dir, 'mcp_config.json'), 'utf8'))
  assert.deepEqual(saved.mcpServers.user_server, { command: 'user-command', args: ['keep'] })
  assert.equal(saved.unrelated, true)
  assert.ok(saved.mcpServers[overlay.mcpServerName])
  writeFileSync(join(dir, 'mcp_config.json'), '{broken')
  assert.throws(() => materializeAgentBundle(overlay, { baseDir: dir }), /refusing to overwrite/)
  assert.equal(readFileSync(join(dir, 'mcp_config.json'), 'utf8'), '{broken')
})

test('artifact reader ignores malformed, private, oversized and linked files, scanning only a native session', async (t) => {
  const geminiDir = mkdtempSync(join(tmpdir(), 'agy-artifacts-'))
  t.after(() => rmSync(geminiDir, { recursive: true, force: true }))
  const path = join(geminiDir, appDataDir, 'brain', nativeId)
  mkdirSync(path, { recursive: true })
  const create = (name, markdown, meta) => {
    writeFileSync(join(path, name), markdown)
    if (meta !== undefined) writeFileSync(join(path, name + '.metadata.json'), JSON.stringify(meta))
  }
  create('plan.md', '# Detailed plan', { userFacing: true, requestFeedback: true, summary: 'Plan' })
  create('internal.md', 'private', { userFacing: false })
  create('unfinished.md', 'no metadata')
  create('big.md', 'A'.repeat(262145), { userFacing: true })
  create('html.html', '<script>0</script>', { userFacing: true })
  symlinkSync(join(path, 'internal.md'), join(path, 'link.md'))
  writeFileSync(join(path, 'link.md.metadata.json'), '{"userFacing":true}')
  const files = await readNativeArtifacts({ geminiDir, appDataDir, nativeId })
  assert.deepEqual(files.map(({ name, requestFeedback, markdown }) => ({ name, requestFeedback, markdown })), [
    { name: 'plan.md', requestFeedback: true, markdown: '# Detailed plan' },
  ])
  assert.deepEqual(await readNativeArtifacts({ geminiDir, appDataDir, nativeId: '../../' }), [])
  const linked = 'a4d26831-02b1-411a-be11-234005b12073'
  symlinkSync(path, join(geminiDir, appDataDir, 'brain', linked), 'dir')
  assert.deepEqual(await readNativeArtifacts({ geminiDir, appDataDir, nativeId: linked }), [])
})

test('native presentation snapshots Markdown via DSH attachment service, dedupes, and checks turn lifetime', async () => {
  const file = { name: 'plan.md', markdown: '# Nice plan', summary: 'Plan', revision: 'r1' }
  const events = []
  const session = { snapshotEvents: () => events, append(type, data) { events.push({ type, data }) } }
  let saveCount = 0
  const ctx = { get: () => ({
    async saveFile(input) {
      saveCount++
      assert.equal(input.name, 'plan.md')
      assert.equal(input.data.toString(), '# Nice plan')
      return { name: input.name }
    },
    fileHostPath: (ref) => '/host/snapshots/' + ref.name,
  }) }
  assert.equal(await presentNativeArtifact(ctx, session, 3, nativeId, file, () => true), true)
  assert.equal(await presentNativeArtifact(ctx, session, 3, nativeId, file, () => true), true)
  assert.equal(saveCount, 1)
  assert.deepEqual(events.map((e) => [e.type, e.data.turn, e.data.files]), [
    ['deliverables/presented', 3, [{ path: '/host/snapshots/plan.md', description: 'Plan' }]],
  ])
  assert.equal(await presentNativeArtifact(ctx, session, 4, nativeId, { ...file, revision: 'r2' }, () => false), false)
  assert.equal(events.length, 1)
})

test('real plan-review response requires a live request, a unique exact plan and explicit approval', async () => {
  const opt = [
    { kind: 'allow_once', optionId: 'yes' },
    { kind: 'allow_always', optionId: 'always' },
    { kind: 'reject_once', optionId: 'no' },
  ]
  const review = { name: 'plan.md', requestFeedback: true, markdown: '# Plan A', revision: 'A', modifiedAt: 11 }
  const opts = {
    params: { options: opt, toolCall: { name: 'exit_plan_mode', toolCallId: 'upstream-id', rawInput: { plan: '# Plan A' } } },
    artifacts: [review],
    signal: new AbortController().signal,
    isCurrent: () => true,
    readAgain: async () => [review],
    startedAt: 10,
  }
  const approve = async ({ questions }) => {
    assert.deepEqual(questions[0].intent, { kind: 'plan-review', approve: 'Approve', callId: 'upstream-id' })
    assert.equal(questions[0].detail, '# Plan A')
    return { answers: [{ id: questions[0].id, selected: ['Approve'] }] }
  }
  const op = (result) => result.outcome.optionId
  assert.equal(op(await reviewNativePlan({ ...opts, ask: approve })), 'yes')
  assert.equal(op(await reviewNativePlan(opts)), 'no')
  assert.equal(op(await reviewNativePlan({ ...opts, ask: approve, isCurrent: () => false })), 'no')
  assert.equal(op(await reviewNativePlan({ ...opts, ask: approve, artifacts: [review, { ...review, name: 'also.md' }] })), 'no')
  assert.equal(op(await reviewNativePlan({ ...opts, ask: approve, readAgain: async () => [{ ...review, revision: 'B' }] })), 'no')
  assert.equal(op(await reviewNativePlan({ ...opts, ask: async ({ questions }) => ({ answers: [{ id: questions[0].id, selected: ['Keep planning'], custom: 'Revise' }] }) })), 'no')
})
