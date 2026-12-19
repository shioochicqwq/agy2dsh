import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { withAgyIdentity, stripStockCodingPersona, ANTIGRAVITY_IDENTITY, antigravityIdentityFor } from '../src/dsh-native/agy-identity.mjs'
import { splitSystemAndConversation } from '../src/acp/reconcile.mjs'

const route = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
const stock = 'You are a coding agent powered by the gemini-4-neon model.'
const opener = 'You are an AI agent powered by DeepSeek Harness.'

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
  const stale = `${opener}\n\nYou are a coding agent powered by the deepseek-flash model.\n\nKeep project instructions.`
  assert.equal(withAgyIdentity(stale, route), ANTIGRAVITY_IDENTITY + '\n\nKeep project instructions.')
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

test('stripStockCodingPersona omits only the stock DSH coding-agent persona and keeps custom persona text', () => {
  assert.equal(stripStockCodingPersona(stock, route.model), '')
  assert.equal(stripStockCodingPersona(`${stock}\n\nUse project conventions.`, route.model), 'Use project conventions.')
  assert.equal(stripStockCodingPersona('You are my custom persona.', route.model), 'You are my custom persona.')
  assert.equal(stripStockCodingPersona(`${stock}\n\nYou are my custom persona.`, route.model), 'You are my custom persona.')
  assert.equal(stripStockCodingPersona(stock, 'other-model'), stock)
  assert.equal(stripStockCodingPersona(stock, ''), stock)
})

test('cordis.patch.yml is a pure Provider patch with zero presets and zero agent-loop hijacking', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /id:\s*agy2dsh\b/)
  assert.match(patch, /id:\s*agy2dsh-llm-provider\b/)
  assert.doesNotMatch(patch, /id:\s*agent-loop\b/)
  assert.doesNotMatch(patch, /agy2dsh-agent-factory/)
  assert.doesNotMatch(patch, /dsh-agent-preset/)
  assert.doesNotMatch(patch, /preset-agy-native|preset-agy-optimized|preset-standard|preset-ptc|preset-minimal|preset-cordis/)
  assert.doesNotMatch(patch, /profile-fs|pi-edit|progressive-tools|agy2dsh\/compaction|agy2dsh\/compact-command/)
})
