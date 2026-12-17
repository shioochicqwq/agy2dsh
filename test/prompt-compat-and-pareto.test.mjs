import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  DSH_HARNESS_IDENTITY_OPENER,
  stripDshHarnessIdentity,
  stripDshHarnessIdentityBlocks,
  stripHarnessDevContext,
  stripHarnessDevContextFromBlocks,
  stripHarnessDevContextFromText,
} from '../src/dsh-native/prompt-compat.mjs'

test('bundle keeps harness-dev-context enabled for non-AGY sessions while stripping it at the AGY boundary', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(patch, /- id: harness-dev-context\n  disabled: true\n/)
})

test('stripDshHarnessIdentity removes ONLY exact leading DeepSeek Harness opener with no replacement', () => {
  const original = `${DSH_HARNESS_IDENTITY_OPENER}\n\nYou are a coding agent powered by the gemini-4-neon model.\nKeep every other line verbatim.`
  const res = stripDshHarnessIdentity(original)
  assert.equal(res.removed, true)
  assert.equal(
    res.text,
    'You are a coding agent powered by the gemini-4-neon model.\nKeep every other line verbatim.',
  )
  assert.ok(!res.text.includes('DeepSeek Harness'))

  // Mid-prompt occurrence or different text is untouched
  const other = 'Intro line.\nYou are an AI agent powered by DeepSeek Harness.\nTail.'
  const untouched = stripDshHarnessIdentity(other)
  assert.equal(untouched.removed, false)
  assert.equal(untouched.text, other)

  // Block array helper drops empty opener block without injecting replacement
  const blocks = stripDshHarnessIdentityBlocks([
    { type: 'text', text: DSH_HARNESS_IDENTITY_OPENER },
    { type: 'text', text: 'Second section stays verbatim.' },
  ])
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, 'Second section stays verbatim.')
})

test('stripHarnessDevContext strips Web dev-context paragraphs and <system-reminder> lines while preserving user prose', () => {
  const system = [
    'You are a coding agent.',
    'The runtime context names the DeepSeek Harness implementation checkout. The checkout location and current working directory are separate values and may differ; never infer the working directory from the checkout path. Use pwd to determine the current working directory. Use this checkout only to inspect or extend DSH itself.',
    'Keep project rules intact.',
  ].join('\n\n')
  const cleanedSystem = stripHarnessDevContext(system)
  assert.equal(cleanedSystem, 'You are a coding agent.\n\nKeep project rules intact.')

  const reminder = '<system-reminder>\nCurrent DeepSeek Harness implementation checkout: "/opt/dsh".\nCurrent DeepSeek Harness Web GUI URL: "http://127.0.0.1:3090".\nKeep this line.\n</system-reminder>\nUser prose remains untouched.'
  const cleanedReminder = stripHarnessDevContextFromText(reminder)
  assert.ok(!cleanedReminder.includes('Current DeepSeek Harness'))
  assert.ok(cleanedReminder.includes('Keep this line.'))
  assert.ok(cleanedReminder.includes('User prose remains untouched.'))

  const onlyDevReminder = '<system-reminder>\nCurrent DeepSeek Harness Web GUI URL: "http://127.0.0.1:3090".\n</system-reminder>'
  const blocks = stripHarnessDevContextFromBlocks([
    { type: 'text', text: onlyDevReminder },
    { type: 'text', text: 'Real user prompt' },
  ])
  assert.deepEqual(blocks, [{ type: 'text', text: 'Real user prompt' }])
})
