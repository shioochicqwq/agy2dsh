import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

function failureError(failure, aborted = false) {
  return Object.assign(new Error(failure.message), {
    name: aborted ? 'AbortError' : 'Error', code: failure.code,
    status: failure.status ?? (aborted ? 499 : 502), failure,
  })
}

function invalid(message) {
  throw failureError({ code: 'INVALID_ARGUMENT', status: 400, message })
}

function checkAbort(signal) {
  if (signal?.aborted) throw failureError({ code: 'ABORTED', message: 'Model call aborted' }, true)
}

// Gemini Schema uses enum names (OBJECT, STRING, ...). JSON Schema may contain
// arbitrary property names, defaults and examples, including keys named "type".
function schema(input) {
  if (Array.isArray(input)) return input.map(schema)
  if (!input || typeof input !== 'object') return input
  const out = { ...input }
  if (typeof out.type === 'string') out.type = out.type.toLowerCase()
  if (Array.isArray(out.type)) out.type = out.type.map(t => t.toLowerCase())
  for (const key of ['properties', 'patternProperties', '$defs', 'definitions']) {
    if (out[key]) out[key] = Object.fromEntries(Object.entries(out[key]).map(([k, v]) => [k, schema(v)]))
  }
  for (const key of ['items', 'prefixItems', 'additionalProperties', 'anyOf', 'oneOf', 'allOf', 'not']) {
    if (key in out) out[key] = schema(out[key])
  }
  return out
}

function toolName(fn) {
  if (typeof fn.name !== 'string' || !fn.name) invalid('Missing function name')
  return fn.name
}

function declaration(fn) {
  const params = fn.parametersJsonSchema ?? fn.parameters_json_schema ?? fn.parameters
  return { name: toolName(fn), description: fn.description ?? '', parameters: schema(params ?? { type: 'object', properties: {} }) }
}

function dataBlock(part) {
  if (typeof part.text === 'string') return { type: 'text', text: part.text }
  const image = part.inlineData ?? part.inline_data
  const mediaType = image?.mimeType ?? image?.mime_type
  if (!mediaType?.startsWith('image/') || typeof image.data !== 'string') invalid('Unsupported Gemini content part')
  return { type: 'image', mediaType, data: image.data }
}

async function admit(content, attachments) {
  if (!content.some(b => b.type === 'image')) return content
  if (!attachments?.admitPromptContent) invalid('Images require DSH attachment admission')
  return attachments.admitPromptContent(content)
}

function resultBlocks(result) {
  const response = result.response ?? {}
  // Strip only a single scalar wrapper. Preserve structured results and metadata.
  const keys = Object.keys(response)
  const value = keys.length === 1 && ['output', 'result', 'content', 'error'].includes(keys[0]) ? response[keys[0]] : response
  const text = typeof value === 'string' ? value : JSON.stringify(response)
  return [{ type: 'text', text }, ...(result.parts ?? []).map(dataBlock)]
}

function assistantMessage(id, content, provider, model, replay) {
  const source = { kind: 'model', provider, model }
  const calls = content.filter(b => b.type === 'tool-call')
  const saved = calls.length && replay?.get(calls[0].id)
  // AGY can reserialize the arguments, re-chunk text, or drop thought parts.
  // Restore all original blocks together so provider signatures stay aligned.
  if (saved && saved.provider === provider && saved.model === model &&
      calls.length === saved.calls.length && calls.every((call, i) => {
        const fn = saved.calls[i]
        return replay.get(call.id) === saved && call.id === fn.id && call.name === fn.name &&
          isDeepStrictEqual(JSON.parse(call.arguments), fn.args)
      }) && content.filter(b => b.type === 'text').map(b => b.text).join('') === saved.text) {
    content = saved.content
    if (saved.replayState) source.replayState = saved.replayState
  }
  return { id, role: 'assistant', source, content }
}

/** Build rc.2 GenerateOptions input. The selected DSH route owns all sampling controls. */
export async function toDshRequest(body, { provider, model, signal, attachments, replay } = {}) {
  checkAbort(signal)
  if (!Array.isArray(body?.contents)) invalid('Missing Gemini contents')
  const instruction = body.systemInstruction ?? body.system_instruction
  const system = typeof instruction === 'string' ? instruction : (instruction?.parts ?? []).map(p => p.text ?? '').join('\n')
  const tools = (body.tools ?? []).flatMap(t => t.functionDeclarations ?? t.function_declarations ?? []).map(declaration)
  const messages = []
  const pending = new Map()
  for (const turn of body.contents) {
    const assistant = turn.role === 'model'
    let content = []
    const flush = async () => {
      if (!content.length) return
      if (assistant) messages.push(assistantMessage(`agy-${messages.length}`, content, provider, model, replay))
      else messages.push({ role: 'user', content: await admit(content, attachments) })
      content = []
    }
    for (const part of turn.parts ?? []) {
      checkAbort(signal)
      const call = part.functionCall ?? part.function_call
      const result = part.functionResponse ?? part.function_response
      // AGY 1.5.28 also sends functionResponse with role=model.
      if (result) {
        await flush()
        const callId = result.id || [...pending].find(([, name]) => result.name === name)?.[0]
        if (!pending.has(callId) || (result.name && pending.get(callId) !== result.name)) invalid('Unmatched functionResponse')
        pending.delete(callId)
        const error = result.response?.error
        messages.push({ id: `agy-${messages.length}`, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
          isError: Boolean(error || result.response?.isError), content: await admit(resultBlocks(result), attachments) })
      } else if (call) {
        if (!assistant) invalid('Expected model role for functionCall')
        const name = toolName(call)
        const id = call.id || `call_${messages.length}_${content.length}`
        if (pending.has(id)) invalid('Duplicate functionCall id')
        pending.set(id, name)
        content.push({ type: 'tool-call', name, id, arguments: JSON.stringify(call.args ?? {}) })
      } else if (!part.thought && !(part.text == null && (part.thoughtSignature || part.thought_signature))) {
        const block = dataBlock(part)
        if (assistant && block.type === 'image') invalid('Unsupported model image')
        content.push(block)
      }
    }
    await flush()
  }
  checkAbort(signal)
  return { provider, model, signal, system, messages, tools }
}

function usageMetadata(usage) {
  const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0, reasoningTokens = 0 } = usage
  // rc.2 token-meter treats cached input as separate and reasoning as part of output.
  // An exact total also covers prompt counts missing from optional cache buckets.
  const promptTokenCount = usage.totalTokens === undefined
    ? inputTokens + cacheReadTokens + cacheWriteTokens : usage.totalTokens - outputTokens
  return {
    promptTokenCount, candidatesTokenCount: outputTokens - reasoningTokens,
    ...(cacheReadTokens ? { cachedContentTokenCount: cacheReadTokens } : {}),
    ...(reasoningTokens ? { thoughtsTokenCount: reasoningTokens } : {}),
    totalTokenCount: promptTokenCount + outputTokens,
  }
}

function candidate(parts, finishReason, usage) {
  const item = { index: 0, content: { role: 'model', parts } }
  if (finishReason) item.finishReason = finishReason
  return { candidates: [item], ...(usage ? { usageMetadata: usageMetadata(usage) } : {}) }
}

function functionCall(block) {
  let args
  try { args = JSON.parse(block.arguments) } catch { /* fail without logging arguments */ }
  if (!block.name || !args || typeof args !== 'object' || Array.isArray(args)) {
    throw failureError({ code: 'INVALID_TOOL_ARGUMENTS', message: 'Invalid model function call' })
  }
  if (!block.id) block.id = `call_${randomUUID()}`
  return { id: block.id, name: block.name, args }
}

// The rc.2 runtime translates adapter failures to finish chunks, but middleware
// and transport cleanup can still throw directly from the iterator.
async function* checkedChunks(chunks) {
  try { yield* chunks } catch (error) {
    const aborted = error?.name === 'AbortError'
    throw failureError(error?.failure ?? {
      message: error?.message ?? 'DSH stream failed', code: aborted ? 'ABORTED' : error?.code ?? 'STREAM_ERROR',
      ...(error?.status ? { status: error.status } : {}),
    }, aborted)
  }
}

/** Translate a single prepared DSH stream into Gemini response objects, without SSE framing. */
export async function* toGeminiStream(chunks, { replay, onUsage, signal, provider, model } = {}) {
  checkAbort(signal)
  const blocks = new Map()
  const closed = new Set()
  let usage
  for await (const chunk of checkedChunks(chunks)) {
    checkAbort(signal)
    if (chunk.type === 'usage') {
      usage = chunk.usage
      onUsage?.(usage)
      continue
    }
    if (chunk.type === 'finish') {
      const { kind, failure } = chunk.reason
      if (kind === 'error' || kind === 'aborted') {
        throw failureError(failure ?? { code: kind.toUpperCase(), message: `Model call ${kind}` }, kind === 'aborted')
      }
      // Even closed tool blocks must be discarded for max-tokens, as in DSH BlockAssembler.
      if (kind === 'max-tokens') {
        yield candidate([], 'MAX_TOKENS', usage)
        return
      }
      const content = [...blocks.values()]
      const calls = content.filter(b => b.type === 'tool-call').map(functionCall)
      if (!['stop', 'tool-calls'].includes(kind) || (kind === 'tool-calls' && !calls.length) ||
          new Set(calls.map(c => c.id)).size !== calls.length) {
        throw failureError({ code: 'MALFORMED_RESPONSE', message: 'Invalid model finish or function calls' })
      }
      if (calls.length && replay && provider && model) {
        const text = content.filter(b => b.type === 'text').map(b => b.text).join('')
        const state = chunk.replayState
        const replayState = state?.blocks && state.blocks.length !== content.length ? undefined : state
        const saved = { provider, model, content, calls: structuredClone(calls), text, replayState }
        for (const call of calls) replay.set(call.id, saved)
      }
      yield candidate(calls.map(functionCall => ({ functionCall })), 'STOP', usage)
      return
    }
    const { index } = chunk
    if (closed.has(index)) continue
    const type = chunk.blockType ?? chunk.block?.type ?? chunk.type.replace(/-delta$/, '')
    if (!['text', 'reasoning', 'tool-call'].includes(type) || (blocks.has(index) && blocks.get(index).type !== type)) {
      throw failureError({ code: 'MALFORMED_RESPONSE', message: 'Unsupported or mismatched DSH content block' })
    }
    if (!blocks.has(index)) blocks.set(index, type === 'tool-call' ? { type, arguments: '' } : { type, text: '' })
    const block = blocks.get(index)
    if (chunk.type === 'block-start') continue
    if (chunk.type === 'tool-call-delta') {
      if (chunk.id) block.id = chunk.id
      if (chunk.name) block.name = chunk.name
      block.arguments += chunk.argumentsDelta
      continue
    }
    let delta = chunk.text
    if (chunk.type === 'block-end') {
      closed.add(index)
      delta = chunk.block.text?.startsWith(block.text) ? chunk.block.text.slice(block.text.length) : ''
      blocks.set(index, { ...chunk.block })
    } else block.text += delta
    if (delta) yield candidate([type === 'reasoning' ? { text: delta, thought: true } : { text: delta }])
  }
  checkAbort(signal)
  throw failureError({ code: 'STREAM_CLOSED', message: 'DSH stream ended before finish' })
}
