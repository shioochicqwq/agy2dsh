/** Pinned generic identity supplied by the user; verified against AGY CLI 1.5.26. */
export const ANTIGRAVITY_IDENTITY = [
  '<identity>',
  'You are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team.',
  'You are working with a USER to solve their task.',
  'The USER will send you requests, which you must always prioritize addressing.',
  'User requests are enclosed within <USER_REQUEST> tags.',
  '</identity>',
].join('\n')

const DSH_OPENER = 'You are an AI agent powered by DeepSeek Harness.'
const CREATOR_ADDENDUM = 'You help the user customize DeepSeek Harness itself.'
const CODING_PERSONA = model => `You are a coding agent powered by the ${model} model.`
// A mid-session model switch leaves the leading system message's stock persona
// frozen at the model that rendered it. Match any stock coding persona so the
// DSH harness identity is still replaced with the AGY identity.
const STOCK_CODING_PERSONA_RE = /^You are a coding agent powered by the [^\n]+? model\.(?=\n|$)/

export function antigravityIdentityFor({ provider, enabled = true } = {}) {
  return enabled && provider === 'antigravity-acp'
    ? ANTIGRAVITY_IDENTITY : undefined
}

// AGY Native already has its own Antigravity identity. Do not append DSH's
// stock coding-agent persona; keep custom deployment/scoped persona text.
export function stripStockCodingPersona(text, model) {
  if (typeof text !== 'string' || typeof model !== 'string' || !model) return text
  const prefix = CODING_PERSONA(model)
  if (text === prefix) return ''
  if (text.startsWith(`${prefix}\n\n`)) return text.slice(prefix.length + 2)
  if (text.startsWith(`${prefix}\n`)) return text.slice(prefix.length + 1)
  return text
}

/** Replace exactly a stock persona; never infer persona from the selected preset. */
export function withAgyIdentity(system, { provider, model, enabled = true } = {}) {
  if (!antigravityIdentityFor({ provider, model, enabled })) return system
  if (typeof system !== 'string' || !system || /<identity\b/i.test(system)) return system

  const head = system.startsWith(`${DSH_OPENER}\n\n`)
    ? `${DSH_OPENER}\n\n` : ''
  const text = system.slice(head.length)
  let persona
  for (const name of new Set([model, '{{model}}'])) {
    const prefix = CODING_PERSONA(name)
    if (text === prefix || text.startsWith(`${prefix}\n\n`)) { persona = prefix; break }
    // Creator's exact extra instruction remains active after replacing its identity.
    if (text === `${prefix} ${CREATOR_ADDENDUM}` || text.startsWith(`${prefix} ${CREATOR_ADDENDUM}\n\n`)) {
      return `${ANTIGRAVITY_IDENTITY}\n\n${text.slice(prefix.length + 1)}`
    }
  }
  if (!persona) {
    const match = STOCK_CODING_PERSONA_RE.exec(text)
    if (match) {
      persona = match[0]
      if (text.startsWith(`${persona} ${CREATOR_ADDENDUM}`)) {
        return `${ANTIGRAVITY_IDENTITY}\n\n${text.slice(persona.length + 1)}`
      }
    }
  }
  const minimal = 'You are a helpful software engineer assistant.'
  if (text === minimal || text.startsWith(`${minimal}\n\n`)) persona = minimal
  if (!persona) return system
  return ANTIGRAVITY_IDENTITY + text.slice(persona.length)
}
