/**
 * Thin AGY compatibility prompt filter for DSH Native modes.
 *
 * Removes ONLY the exact leading sentence:
 *   'You are an AI agent powered by DeepSeek Harness.'
 * from DSH 0.2.3-alpha.3 system prompts.
 *
 * Rules:
 *   - Do NOT replace it with any other identity statement.
 *   - Do NOT modify any other content in the prompt.
 *   - Purely a compatibility change (observed correlation with Google 429;
 *     mechanism unknown). Never implements quota or rate-limit bypasses.
 */

export const DSH_HARNESS_IDENTITY_OPENER = 'You are an AI agent powered by DeepSeek Harness.'

/**
 * Strip the exact DSH harness identity opener ONLY when it appears at the
 * beginning of the system prompt. Never replaces it and never alters any
 * other part of the prompt.
 *
 * @param {string} prompt
 * @returns {{ text: string, removed: boolean }}
 */
export function stripDshHarnessIdentity(prompt) {
  if (typeof prompt !== 'string' || prompt.length === 0) {
    return { text: '', removed: false }
  }
  if (!prompt.startsWith(DSH_HARNESS_IDENTITY_OPENER)) {
    return { text: prompt, removed: false }
  }
  let rest = prompt.slice(DSH_HARNESS_IDENTITY_OPENER.length)
  // Remove only the immediate paragraph/line break directly separating the opener from the next section.
  if (rest.startsWith('\r\n\r\n')) rest = rest.slice(4)
  else if (rest.startsWith('\n\n')) rest = rest.slice(2)
  else if (rest.startsWith('\r\n')) rest = rest.slice(2)
  else if (rest.startsWith('\n')) rest = rest.slice(1)
  return { text: rest, removed: true }
}

/**
 * Normalize an array of system prompt sections/messages (e.g. DSH SystemPrompt
 * blocks) by dropping only the exact opener block or stripping the exact opener
 * prefix from the first block without inserting any replacement text.
 */
export function stripDshHarnessIdentityBlocks(blocks) {
  if (!Array.isArray(blocks)) return []
  const out = []
  let checkedFirst = false
  for (const block of blocks) {
    if (!checkedFirst && typeof block === 'string') {
      checkedFirst = true
      const { text } = stripDshHarnessIdentity(block)
      if (text.length > 0) out.push(text)
      continue
    }
    if (!checkedFirst && block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      checkedFirst = true
      const { text } = stripDshHarnessIdentity(block.text)
      if (text.length > 0) out.push({ ...block, text })
      continue
    }
    out.push(block)
  }
  return out
}

/**
 * Build a minimal Cordis plugin note / assertion helper for DSH 0.2.3-alpha.3
 * where `system-prompt.config.includeHarnessIdentity: false` is set declaratively.
 */
export const name = 'agy2dsh-prompt-compat'
export const inject = []

export function apply(ctx) {
  // Declarative `includeHarnessIdentity: false` in cordis.patch.yml suppresses
  // the order -1000 opener natively inside @deepseek-ai/dsh-system-prompt 0.2.3-alpha.3.
  // No replacement identity section is ever registered here.
  if (ctx?.logger?.debug) {
    ctx.logger.debug('agy2dsh-prompt-compat active (includeHarnessIdentity=false; no replacement identity)')
  }
}
