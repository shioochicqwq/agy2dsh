import { planStepParts, stepByteLimit } from './step-chunks.mjs'
import { checkImageBlock, wrapInput } from './native-history.mjs'

export function promptText(blocks) {
  return blocks.map(block => block.type === 'text' ? block.text : '').join('')
}

// Only the last physical part is a live prompt. The preceding parts are
// loaded via session/load on an ungenerated SQLite candidate. Keep images
// on that single live request, including when it has a private routing tag.
export function projectPrompt(blocks, messageId, reserveBytes = 0, role = 'user') {
  // Refuse an invalid current attachment before it can poison later imports.
  for (const block of blocks) if (block.type === 'image') checkImageBlock(block)
  const text = promptText(blocks)
  const maxBytes = stepByteLimit(role) - reserveBytes - Buffer.byteLength(wrapInput(role, ''))
  const short = Buffer.byteLength(text) <= maxBytes
  if (short && role === 'user') return { prompt: blocks }
  const promptParts = short ? undefined : planStepParts(role, text, { messageId, maxBytes })
  return {
    promptParts,
    prompt: [{ type: 'text', text: wrapInput(role, promptParts?.at(-1).text ?? text) }, ...blocks.filter(block => block.type === 'image')],
  }
}
