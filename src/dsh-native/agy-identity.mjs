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

export function antigravityIdentityFor({ provider, model, enabled = true } = {}) {
  return enabled && provider === 'antigravity-acp' && /^gemini(?:[-_.]|$)/i.test(model ?? '')
    ? ANTIGRAVITY_IDENTITY : undefined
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
    const prefix = `You are a coding agent powered by the ${name} model.`
    if (text === prefix || text.startsWith(`${prefix}\n\n`)) { persona = prefix; break }
    // Creator's exact extra instruction remains active after replacing its identity.
    if (text === `${prefix} ${CREATOR_ADDENDUM}` || text.startsWith(`${prefix} ${CREATOR_ADDENDUM}\n\n`)) {
      return `${ANTIGRAVITY_IDENTITY}\n\n${text.slice(prefix.length + 1)}`
    }
  }
  const minimal = 'You are a helpful software engineer assistant.'
  if (text === minimal || text.startsWith(`${minimal}\n\n`)) persona = minimal
  if (!persona) return system
  return ANTIGRAVITY_IDENTITY + text.slice(persona.length)
}
