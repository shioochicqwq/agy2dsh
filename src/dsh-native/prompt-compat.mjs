/**
 * AGY compatibility prompt filters enforced strictly at the `antigravity-acp` boundary.
 *
 * 1. `stripDshHarnessIdentity`: removes ONLY the exact leading sentence
 *    'You are an AI agent powered by DeepSeek Harness.' when present.
 * 2. `stripHarnessDevContext` / `stripHarnessDevContextFromBlocks`:
 *    unconditionally strips the exact Web-only `@deepseek-ai/dsh-harness-dev-context`
 *    system prompt paragraphs and `<system-reminder>` runtime context lines on
 *    outbound `antigravity-acp` requests (observed to trigger repeated HTTP 429
 *    or >100s stalls upstream) while keeping `harness-dev-context` enabled for
 *    all non-AGY providers in the same DSH profile.
 *
 * Rules:
 *   - Never alter arbitrary user prose outside the exact known DSH sections /
 *     `<system-reminder>` runtime-context lines.
 *   - Never implements quota or rate-limit bypasses.
 */
import { withAgyIdentity } from './agy-identity.mjs'

export const DSH_HARNESS_IDENTITY_OPENER = 'You are an AI agent powered by DeepSeek Harness.'

const HARNESS_SOURCE_PROMPT =
  'The runtime context names the DeepSeek Harness implementation checkout. ' +
  'The checkout location and current working directory are separate values and may differ; ' +
  'never infer the working directory from the checkout path. Use pwd to determine the current working directory. ' +
  'Use this checkout only to inspect or extend DSH itself.'

const WEB_SURFACE_PROMPT =
  'You are interacting with the user through the DeepSeek Harness Web GUI whose URL the runtime context names. ' +
  'When the user refers to "this page", "this GUI", or "this app" without naming another target, they mean this GUI. ' +
  'The browser provides no implicit DOM, route, or screenshot context. ' +
  'The client-plugin HMR receiver is active, but client-plugin changes reload without a refresh only while ' +
  '`pnpm run dev:web` is also running from this same checkout to rebuild their bundles; verify that watcher before promising automatic updates. ' +
  'Every other change — the apps/web shell and plain packages — requires rebuilding the affected Web artifacts and verifying this existing URL after a page refresh. ' +
  'Starting another server does not update this GUI. ' +
  'The apps/web Vite entry builds the shell but is not a standalone application because only dsh web injects window.__DSH_BOOT__. ' +
  'Do not start a replacement server unless the user asks; if one is needed, use a managed background job and verify its exact URL.'

const HARNESS_RETIREMENTS = [
  'The harness-development instructions no longer apply.',
  'The Web-client development instructions no longer apply.',
]

const LEGACY_SOURCE_RE =
  /The DeepSeek Harness implementation checkout is at [^\n]*?\. The checkout location and current working directory are separate values and may differ; never infer the working directory from this path\. Use pwd to determine the current working directory\. Use this checkout only to inspect or extend DSH itself\./g

const LEGACY_WEB_SURFACE_RE =
  /You are interacting with the user through the DeepSeek Harness Web GUI at [^\n]*?\. When the user refers to "this page", "this GUI", or "this app" without naming another target, they mean this GUI\. The browser provides no implicit DOM, route, or screenshot context\. The client-plugin HMR receiver is active, but client-plugin changes reload without a refresh only while `pnpm run dev:web` is also running from this same checkout to rebuild their bundles; verify that watcher before promising automatic updates\. Every other change — the apps\/web shell and plain packages — requires rebuilding the affected Web artifacts and verifying this existing URL after a page refresh\. Starting another server does not update this GUI\. The apps\/web Vite entry builds the shell but is not a standalone application because only dsh web injects window\.__DSH_BOOT__\. Do not start a replacement server unless the user asks; if one is needed, use a managed background job and verify its exact URL\./g

const RUNTIME_CONTEXT_LINE_RE =
  /^Current DeepSeek Harness (?:implementation checkout|Web GUI URL): "(?:\\.|[^"\\\r\n])*"\.\r?\n?/gm

const SYSTEM_REMINDER_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/g

const HARNESS_DEV_CONTEXT_FINGERPRINT_RE =
  /DeepSeek Harness (?:implementation checkout|Web GUI)|Current DeepSeek Harness (?:implementation checkout|Web GUI URL)|window\.__DSH_BOOT__|apps\/web Vite entry/i

function emitStripWarning(onWarn, message) {
  try {
    if (typeof onWarn === 'function') onWarn(message)
    else console.warn(message)
  } catch {
    /* diagnostics must never break outbound prompt filtering */
  }
}

// Basic reuses the original DSH system head. Project it only at the AGY
// boundary, identically for generation, summaries and their budget checks.
export function projectAgySystem(system, { provider, model, agyIdentity }, onWarn) {
  return withAgyIdentity(stripHarnessDevContext(system, { onWarn }), {
    provider, model, enabled: agyIdentity === true,
  })
}

/**
 * Strip ONLY exact `@deepseek-ai/dsh-harness-dev-context` system prompt sections
 * (current, legacy, retirement, and standalone runtime-context lines).
 * Emits a warning if Web/harness dev-context fingerprints still remain after stripping.
 */
export function stripHarnessDevContext(text, { onWarn } = {}) {
  if (typeof text !== 'string' || text.length === 0) return ''
  let out = text
  for (const literal of [HARNESS_SOURCE_PROMPT, WEB_SURFACE_PROMPT, ...HARNESS_RETIREMENTS]) {
    if (out.includes(literal)) out = out.split(literal).join('')
  }
  out = out.replace(LEGACY_SOURCE_RE, '').replace(LEGACY_WEB_SURFACE_RE, '')
  out = out.replace(RUNTIME_CONTEXT_LINE_RE, '')
  const result = out === text ? text : out.replace(/\n{3,}/g, '\n\n').trim()
  if (HARNESS_DEV_CONTEXT_FINGERPRINT_RE.test(result)) {
    emitStripWarning(
      onWarn,
      '[agy2dsh] harness-dev-context fingerprint remained in outbound AGY system prompt after stripping; upstream DSH wording may have changed.',
    )
  }
  return result
}

/**
 * Strip `@deepseek-ai/dsh-harness-dev-context` runtime context lines inside
 * `<system-reminder>` blocks (or system-role messages) before sending to AGY,
 * leaving all user prose outside `<system-reminder>` verbatim.
 */
export function stripHarnessDevContextFromText(text, { role, onWarn } = {}) {
  if (typeof text !== 'string' || text.length === 0) return text
  if (role === 'system') return stripHarnessDevContext(text, { onWarn })
  if (!text.includes('<system-reminder>') || !text.includes('Current DeepSeek Harness ')) return text
  let unmatched = false
  const next = text.replace(SYSTEM_REMINDER_RE, (whole, body) => {
    const cleaned = body.replace(RUNTIME_CONTEXT_LINE_RE, '')
    if (/Current DeepSeek Harness /i.test(cleaned)) unmatched = true
    if (cleaned === body) return whole
    if (!cleaned.trim()) return ''
    return `<system-reminder>${cleaned.replace(/\n{3,}/g, '\n\n')}</system-reminder>`
  })
  if (unmatched) {
    emitStripWarning(
      onWarn,
      '[agy2dsh] harness-dev-context runtime line remained inside <system-reminder> after stripping; upstream DSH format may have changed.',
    )
  }
  return next === text ? text : next.replace(/\n{3,}/g, '\n\n')
}

/**
 * Filter outbound ACP ContentBlock[] so `harness-dev-context` lines never reach
 * the `antigravity-acp` upstream route. Drops a text block only if stripping
 * reduces it to whitespace.
 */
export function stripHarnessDevContextFromBlocks(blocks, { role, onWarn } = {}) {
  if (!Array.isArray(blocks) || blocks.length === 0) return blocks
  let changed = false
  const out = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const cleaned = stripHarnessDevContextFromText(block.text, { role, onWarn })
      if (cleaned !== block.text) {
        changed = true
        if (cleaned.trim().length > 0) out.push({ ...block, text: cleaned })
        continue
      }
    }
    out.push(block)
  }
  return changed ? out : blocks
}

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
 * Build a minimal Cordis plugin note / assertion helper for DSH 0.3.0-rc.2/rc.3/rc.4
 * where `system-prompt.config.includeHarnessIdentity: false` is set declaratively.
 */
export const name = 'agy2dsh-prompt-compat'
export const inject = []

export function apply(ctx) {
  // Declarative `includeHarnessIdentity: false` in cordis.patch.yml suppresses
  // the order -1000 opener natively inside @deepseek-ai/dsh-system-prompt 0.3.0-rc.2/rc.3/rc.4.
  // No replacement identity section is ever registered here.
  if (ctx?.logger?.debug) {
    ctx.logger.debug('agy2dsh-prompt-compat active (includeHarnessIdentity=false; no replacement identity)')
  }
}
