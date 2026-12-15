import { createInterface } from 'node:readline'
import { appendFileSync, readFileSync } from 'node:fs'

const [, , sample, marker, mode] = process.argv
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  let result = {}
  if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
  if (method === 'tools/list') result.tools = [{ name: 'large', description: 'Return synthetic text once', inputSchema: { type: 'object', properties: {} } }]
  if (method === 'tools/call' && params.name === 'large') {
    appendFileSync(marker, 'x')
    const text = readFileSync(sample, 'utf8')
    if (mode === 'error') result.isError = true
    result.content = (mode === 'blocks' ? text.match(/[\s\S]{1,3000}/gu) : [text]).map(text => ({ type: 'text', text }))
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
}
