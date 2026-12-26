import { priceMessage } from './request-pricing.mjs'

// Charge the actual ACP delta or SQLite rows, including continuation markers
// and prefixed function names. A result row does not resend its call arguments.
export function admissionTokens(blocks = [], history, model) {
  let total = blocks.length
    ? priceMessage({ role: 'user', content: blocks }, model, { live: true, native: true }).tokens
    : 0
  for (const row of history?.steps ?? []) {
    const content = [
      ...(row.text ? [{ type: 'text', text: row.text }] : []),
      ...(row.images ?? []),
      ...(row.calls ?? []).map(call => ({ type: 'tool-call', id: call.id, name: call.name, arguments: call.json })),
    ]
    total += priceMessage({ role: row.role, content }, model, { native: true }).tokens
  }
  return total
}
