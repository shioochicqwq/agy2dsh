// The AGY store has opaque extensions. Only descend through explicit field
// numbers. In particular, strings that happen to parse as protobuf are data.
function varint(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid protobuf integer')
  const bytes = []
  while (value >= 128) {
    bytes.push(128 | (value & 127))
    value = Math.floor(value / 128)
  }
  return Buffer.from([...bytes, value])
}

export function proto(...fields) {
  const parts = []
  for (const [number, value] of fields) {
    if (value === undefined) continue
    if (typeof value === 'number') parts.push(varint(number * 8), varint(value))
    else {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value)
      parts.push(varint(number * 8 + 2), varint(bytes.length), bytes)
    }
  }
  return Buffer.concat(parts)
}

export function fields(bytes) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 0
  const integer = () => {
    let value = 0n
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      const byte = data[pos++]
      if (byte === undefined || (shift === 63n && byte > 1)) break
      value |= BigInt(byte & 127) << shift
      if (byte < 128) return value <= Number.MAX_SAFE_INTEGER ? Number(value) : value
    }
    throw new Error('Invalid AGY protobuf varint')
  }
  const out = []
  while (pos < data.length) {
    const start = pos
    const key = integer()
    if (key < 8 || key > 0xffffffff) throw new Error('Invalid AGY protobuf field')
    const number = key >>> 3
    const wire = key & 7
    let value
    if (!wire) value = integer()
    else {
      const length = wire === 2 ? integer() : wire === 1 ? 8 : wire === 5 ? 4 : -1
      if (length < 0 || length > data.length - pos) throw new Error('Unsupported or truncated AGY protobuf field')
      value = data.subarray(pos, pos + length)
      pos += length
    }
    out.push({ number, wire, value, raw: data.subarray(start, pos) })
  }
  return out
}

export function one(bytes, number, wire = 2, fallback) {
  const matches = fields(bytes).filter(f => f.number === number)
  if (!matches.length && fallback !== undefined) return fallback
  if (matches.length !== 1 || matches[0].wire !== wire) throw new Error(`Invalid AGY protobuf field ${number}`)
  return matches[0].value
}

// Re-encode just the ancestors of a known singular bytes field. Siblings,
// including unknown fixed-width and repeated fields, retain their exact bytes.
export function replace(bytes, [number, ...path], value) {
  const original = one(bytes, number)
  const updated = path.length ? replace(original, path, value) : value
  return Buffer.concat(fields(bytes).map(f => f.number === number ? proto([number, updated]) : f.raw))
}
