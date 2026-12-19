// Price the logical content actually entering AGY, not storage/protobuf bytes.
// Keep the byte heuristic (including encoded bytes for a real image); there
// is no reliable image tokenizer at this boundary.
const byteLength = value => Buffer.byteLength(value ?? '', 'utf8')

export function admissionTokens(blocks = [], history) {
  let total = 0
  for (const block of blocks) total += byteLength(block.type === 'image' ? block.data : block.text)
  for (const row of history?.steps ?? []) {
    total += byteLength(row.text)
    for (const image of row.images ?? []) total += byteLength(image.data)
    for (const call of row.calls ?? []) {
      total += byteLength(call.id) + byteLength(call.name) + byteLength(call.json)
    }
  }
  return Math.ceil(total / 4)
}
