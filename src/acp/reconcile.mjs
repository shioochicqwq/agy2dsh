/**
 * Maps DSH 0.3.0-rc.2/rc.3/rc.4 conversation messages onto a stateful AGY ACP session.
 *
 * Adapted from Oh My Pi (`can1357/oh-my-pi` @ 0ccf0de6d7a5766a464e1987cb825b541eb26795,
 * `packages/ai/src/providers/antigravity-cli/reconcile.ts`, MIT) for DSH's canonical
 * `Message` / `ContentBlock` / `ReplayEnvelope` vocabulary.
 *
 * Handles:
 *   - Deterministic SHA-256 transcript digest over model-visible content
 *   - Turn planning: live `resume` vs SQLite checkpoint `restore` (rewind/fork/restart)
 *     vs `fresh` replay (compaction/rewrite)
 *   - System prompt extraction (leading system message + `options.system` + mid-history updates)
 *   - 150 KB replay budget guard (prevents AGY's ~152 KB silent truncation)
 *   - >10 KiB (`McpToolConfig.MaxOutputBytes = 10240`) text & multimodal image splitting/spilling for MCP tool results
 *   - Late tool result prompts after a 165s MCP hold-limit detach
 *   - Lightweight JSON-schema argument validation + diagnostic formatting
 */
import { createHash } from 'node:crypto'
import { randomBytes } from 'node:crypto'
import { mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { AGY_PROVIDER_ID } from '../config.mjs'

/** agy 1.5.25 truncates replay around 152,227 chars; guard under that bound. */
export const REPLAY_TEXT_LIMIT = 150_000
/**
 * Exact verified AGY MCP inline text ceiling (`McpToolConfig.MaxOutputBytes = 0x2800`).
 * AGY joins MCP text content blocks with `\n` and checks `len(joinedUtf8) > 10240` (raw UTF-8
 * bytes, excluding JSON-RPC wrapping). Keeping inline MCP text <= 10240 bytes prevents AGY from
 * truncating the output and pointing to its unreadable `.system_generated/steps/<step>/output.txt`.
 */
export const MCP_INLINE_TEXT_BYTES = 10 * 1024

/** Exact UTF-8 byte length AGY measures across joined MCP text blocks. */
export function joinedMcpTextBytes(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return 0
  let bytes = 0
  let textCount = 0
  for (const part of blocks) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      bytes += Buffer.byteLength(part.text, 'utf8')
      textCount++
    }
  }
  return textCount > 1 ? bytes + (textCount - 1) : bytes
}

/** Count lines in a UTF-8 string (matches `wc -l` + trailing partial line semantics). */
export function countTextLines(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  let lines = 1
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++
  }
  if (text.endsWith('\n')) lines--
  return Math.max(1, lines)
}

/**
 * Slice a prefix of `text` whose UTF-8 byte length is `<= maxBytes` without
 * splitting a UTF-8 codepoint or UTF-16 surrogate pair. When `preferLineBreak`
 * is true and a newline exists in the second half of the prefix, trims to that
 * complete line boundary.
 */
export function utf8HeadSlice(text, maxBytes, { preferLineBreak = true } = {}) {
  if (typeof text !== 'string' || text.length === 0 || maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    let mid = (lo + hi + 1) >> 1
    if (mid > 0 && mid < text.length) {
      const prev = text.charCodeAt(mid - 1)
      if (prev >= 0xd800 && prev <= 0xdbff) mid--
    }
    if (mid <= lo) break
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  if (lo > 0) {
    const prev = text.charCodeAt(lo - 1)
    if (prev >= 0xd800 && prev <= 0xdbff) lo--
  }
  let slice = text.slice(0, lo)
  if (preferLineBreak) {
    const nl = slice.lastIndexOf('\n')
    if (nl > 0 && nl >= Math.floor(slice.length / 2)) {
      slice = slice.slice(0, nl + 1)
    }
  }
  return slice
}

function safeSpillFileName(toolName) {
  const base = String(toolName || 'tool').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'tool'
  return `${base.slice(0, 48)}.txt`
}

/**
 * Persist oversized text-only tool output to a DSH-readable private spill file
 * (0700 dir, 0600 file, matching `@deepseek-ai/dsh-spill-local` conventions).
 */
export async function spillToolTextToFile({ dir, toolName, text }) {
  const content = typeof text === 'string' ? text : ''
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const filename = `${randomBytes(6).toString('hex')}-${safeSpillFileName(toolName)}`
  const filePath = join(dir, filename)
  const handle = await open(filePath, 'wx', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
  } finally {
    await handle.close()
  }
  return {
    path: filePath,
    totalBytes: Buffer.byteLength(content, 'utf8'),
    totalLines: countTextLines(content),
  }
}

/**
 * Format a head preview + DSH-style spill notice strictly within `maxBytes`
 * UTF-8 bytes so AGY delivers it verbatim without triggering its private
 * `.system_generated/steps/<step>/output.txt` truncation.
 */
export function formatSpilledToolPreview({ text, path, totalBytes, totalLines, maxBytes = MCP_INLINE_TEXT_BYTES }) {
  const fullText = typeof text === 'string' ? text : ''
  const bytes = Number.isFinite(totalBytes) ? totalBytes : Buffer.byteLength(fullText, 'utf8')
  const lines = Number.isFinite(totalLines) ? totalLines : countTextLines(fullText)
  const buildFooter = (shownLines, shownBytes) =>
    `\n\n[Output truncated for inline MCP delivery: showed first ${shownLines} of ${lines} lines (${shownBytes} of ${bytes} bytes). Full output saved to: ${path}. Use the \`read\` tool with \`offset\` and \`limit\` (or \`grep\`) on this file path to inspect the remaining content.]`

  const worstFooterBytes = Buffer.byteLength(buildFooter(lines, bytes), 'utf8')
  let budget = Math.max(0, maxBytes - worstFooterBytes)
  let preview = budget > 0 ? utf8HeadSlice(fullText, budget, { preferLineBreak: true }) : ''
  let shownLines = countTextLines(preview)
  let shownBytes = Buffer.byteLength(preview, 'utf8')
  let footer = buildFooter(shownLines, shownBytes)
  let out = preview ? `${preview}${footer}` : footer.trimStart()
  while (Buffer.byteLength(out, 'utf8') > maxBytes && preview.length > 0) {
    const excess = Buffer.byteLength(out, 'utf8') - maxBytes
    budget = Math.max(0, Buffer.byteLength(preview, 'utf8') - excess - 4)
    preview = budget > 0 ? utf8HeadSlice(fullText, budget, { preferLineBreak: false }) : ''
    shownLines = countTextLines(preview)
    shownBytes = Buffer.byteLength(preview, 'utf8')
    footer = buildFooter(shownLines, shownBytes)
    out = preview ? `${preview}${footer}` : footer.trimStart()
  }
  return out
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Extract the AGY replay payload from a DSH AssistantMessage's `source.replayState`. */
export function extractAgyReplayPayload(message) {
  if (message?.role !== 'assistant') return undefined
  const rs = message.source?.replayState
  if (!isRecord(rs)) return undefined
  const payload = isRecord(rs.response) ? rs.response : rs
  if (payload?.type !== 'antigravityCli') return undefined
  return payload
}

/**
 * Split DSH `GenerateOptions` into:
 *   - `system`: leading system prompt string passed via `_meta.antigravity.systemPrompt.append`
 *   - `messages`: conversation messages (excluding leading system messages; keeping any
 *     later mid-conversation system messages as in-history updates).
 */
export function splitSystemAndConversation(options) {
  const leadingParts = []
  if (typeof options?.system === 'string' && options.system.trim()) {
    leadingParts.push(options.system.trim())
  }
  const rawMessages = Array.isArray(options?.messages) ? options.messages : []
  let idx = 0
  while (idx < rawMessages.length && rawMessages[idx]?.role === 'system') {
    const text = extractMessageText(rawMessages[idx])
    if (text) leadingParts.push(text)
    idx++
  }
  return {
    system: leadingParts.join('\n\n'),
    messages: rawMessages.slice(idx),
  }
}

export function extractMessageText(message) {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content.trim()
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n\n')
    .trim()
}

function canonicalBlock(block) {
  if (!block || typeof block !== 'object') return null
  switch (block.type) {
    case 'text':
      return { type: 'text', text: String(block.text ?? '') }
    case 'reasoning':
      return { type: 'reasoning', text: String(block.text ?? '') }
    case 'image':
      if (block.offloaded === true) {
        return { type: 'image-offloaded', id: block.attachment?.attachmentId ?? 'unknown' }
      }
      if (block.attachment?.attachmentId && typeof block.data !== 'string') {
        return {
          type: 'image',
          id: block.attachment.attachmentId,
          mediaType: block.attachment.mediaType || 'image/png',
        }
      }
      return {
        type: 'image',
        mimeType: block.mimeType || block.mediaType || 'image/png',
        hash: createHash('sha256').update(String(block.data ?? '')).digest('hex'),
      }
    case 'tool-call':
      return {
        type: 'tool-call',
        id: String(block.id ?? ''),
        name: String(block.name ?? ''),
        arguments: String(block.arguments ?? '{}'),
      }
    case 'tool-addition':
      return { type: 'tool-addition', toolName: String(block.toolName ?? '') }
    case 'tool-removal':
      return { type: 'tool-removal', toolName: String(block.toolName ?? '') }
    default:
      return null
  }
}

function canonicalMessage(message) {
  const content =
    typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : Array.isArray(message.content)
        ? message.content.map(canonicalBlock).filter(Boolean)
        : []
  if (message.role === 'tool') {
    return {
      role: 'tool',
      toolCallId: String(message.toolCallId ?? message.source?.callId ?? ''),
      ...(message.toolName ? { toolName: String(message.toolName) } : {}),
      ...(message.source?.callId && message.toolCallId && message.source.callId !== message.toolCallId
        ? { sourceCallId: message.source.callId } : {}),
      isError: Boolean(message.isError),
      content,
    }
  }
  return { role: message.role, content }
}

/** Deterministic SHA-256 fingerprint of model-visible conversation history. */
export function transcriptDigest(messages) {
  const hash = createHash('sha256')
  for (const message of messages) {
    hash.update(stableStringify(canonicalMessage(message)))
    hash.update('\n')
  }
  return hash.digest('hex')
}

export function isInputMessage(message) {
  return message?.role === 'user' || message?.role === 'developer' || message?.role === 'system'
}

// A completed tool at the end of the surface can be the wakeup for the
// next generation after a worker was lost. Project that pair together. Never
// issue the old arguments again or flatten a partial checkpoint suffix.
export function projectionBoundary(messages) {
  const last = messages.at(-1)
  if (last?.role === 'tool') return { history: messages, input: [{ role: 'user',
    content: 'Continue the current task from the recorded tool results. Do not repeat completed calls.' }] }
  if (!isInputMessage(last)) throw new Error('AGY needs new input or a completed tool result')
  return { history: messages.slice(0, -1), input: [last] }
}

export function ledgerEntries(messages) {
  return messages.map((message) => {
    const payload = extractAgyReplayPayload(message)
    return {
      digest: transcriptDigest([message]),
      role: message.role,
      turnDigest: payload?.digest,
    }
  })
}

function entryMatchesMessage(entry, message) {
  // A stable tool ID is not proof that the native worker saw the same result.
  return entry && message && entry.role === message.role && entry.digest === transcriptDigest([message])
}

/**
 * Decide how to reconcile DSH's current derived conversation messages with
 * AGY's stateful ACP conversation:
 *   - `resume`: prefix matches live ledger; send only new toolResult(s) + input tail.
 *   - `restore`: prefix matches a durable checkpoint stored in an assistant message's
 *     `source.replayState`; fork SQLite store at that checkpoint and replay only suffix.
 *   - `fresh`: no matching live prefix or checkpoint (new session, compaction, edit before checkpoint).
 */
export function planTurn(messages, ledger) {
  if (
    ledger &&
    messages.length > ledger.entries.length &&
    ledger.entries.every((entry, idx) => entryMatchesMessage(entry, messages[idx]))
  ) {
    const tail = messages.slice(ledger.entries.length)
    const expectedIds = Array.isArray(ledger.pendingToolCallIds)
      ? ledger.pendingToolCallIds
      : ledger.pendingToolCallId !== undefined
        ? [ledger.pendingToolCallId]
        : []
    if (expectedIds.length === 0) {
      if (tail.every(isInputMessage)) {
        return { kind: 'resume', toolResult: undefined, toolResults: [], input: tail }
      }
    } else if (tail.length >= expectedIds.length) {
      const expectedSet = new Set(expectedIds)
      const seen = new Set()
      const candidateResults = tail.slice(0, expectedIds.length)
      let allMatched = true
      for (const msg of candidateResults) {
        if (msg?.role !== 'tool') {
          allMatched = false
          break
        }
        const callId = String(msg.toolCallId ?? msg.source?.callId ?? '')
        if (!expectedSet.has(callId) || seen.has(callId)) {
          allMatched = false
          break
        }
        seen.add(callId)
      }
      const input = tail.slice(expectedIds.length)
      if (allMatched && seen.size === expectedIds.length && input.every(isInputMessage)) {
        return {
          kind: 'resume',
          toolResult: candidateResults.length === 1 ? candidateResults[0] : undefined,
          toolResults: candidateResults,
          input,
        }
      }
    }
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const payload = extractAgyReplayPayload(messages[i])
    // A native AGY compaction invalidates the execution context, not the DSH
    // transcript. Do not rewind into a prefix of that changed native context.
    if (payload?.nativeCompacted === true) return { kind: 'fresh', replay: [...messages] }
    if (!payload?.conversationId || !payload?.checkpoint || !payload?.digest) continue
    if (transcriptDigest(messages.slice(0, i + 1)) !== payload.digest) continue
    return {
      kind: 'restore',
      conversationId: payload.conversationId,
      digest: payload.digest,
      checkpoint: payload.checkpoint,
      replay: messages.slice(i + 1),
    }
  }

  return { kind: 'fresh', replay: [...messages] }
}

function selectionChanged() {
  throw Object.assign(new Error('AGY compaction input changed. Retry with the current session.'), { code: 'AGY_STATE_CONFLICT' })
}

// Only portable content belongs in a fresh import or a cross-provider retry.
// In particular, never give the new worker an old replay/continuation token.
function summaryMessages(messages) {
  return structuredClone(messages.flatMap(message => {
    if (message.role !== 'assistant') return [message]
    const { source, content } = message
    const visible = Array.isArray(content) ? content.filter(block => block.type !== 'reasoning').map(block => {
      if (block.type === 'text') return { type: 'text', text: block.text }
      if (block.type === 'tool-call') return { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments }
      return block
    }) : content
    if (Array.isArray(visible) && !visible.length && content.length) return []
    return [{ ...message, content: visible, ...(source && {
      source: { kind: source.kind, provider: source.provider, model: source.model },
    }) }]
  }))
}

function checkSummaryMedia(messages) {
  let head = true
  for (const message of messages) {
    if (message.role !== 'system') head = false
    if (!Array.isArray(message.content)) continue
    if (head && message.content.some(block => block.type !== 'text')) {
      throw new Error('AGY summary requires a text-only system prompt. The input was retained.')
    }
    if (message.content.some(block => block.type === 'image' && block.offloaded === true)) {
      throw new Error('AGY cannot summarize offloaded media as a text placeholder. Restore the attachment before retrying.')
    }
  }
}

const resultId = message => message.toolCallId ?? message.source?.callId

// A third party may intentionally select only one half of a settled pair.
// Never import the other half to satisfy SQLite's pair invariant. Verify the
// original against the active branch, then represent the selected half as
// tagged model text, with no function call or new user instruction.
function selectedToolData(messages, session) {
  const calls = message => message.role === 'assistant' && Array.isArray(message.content)
    ? message.content.filter(p => p.type === 'tool-call') : []
  const pairs = new Map()
  const invalid = () => { throw new Error('AGY cannot verify a unique, settled tool pair for this compaction selection') }
  for (const message of messages) {
    for (const call of calls(message)) {
      if (!call.id || pairs.has(call.id)) invalid()
      pairs.set(call.id, { call, message })
    }
    if (message.role === 'tool') {
      const id = resultId(message)
      const pair = pairs.get(id) ?? {}
      if (!id || pair.result || (message.source?.callId && id !== message.source.callId)) invalid()
      pair.result = message
      pairs.set(id, pair)
    }
  }
  const single = new Set([...pairs].filter(([, pair]) => !pair.call || !pair.result).map(([id]) => id))
  if (!single.size) return messages
  const surface = session?.deriveMessages?.()
  if (!surface) invalid()
  let pending = 0
  for (const message of surface) {
    if (pending && (message.role === 'user' || message.role === 'system' ||
        (message.role === 'assistant' && !calls(message).length))) invalid()
    for (const call of calls(message)) {
      if (!single.has(call.id)) continue
      const pair = pairs.get(call.id)
      if (pair.original || (pair.call && (pair.message.id !== message.id || call.name !== pair.call.name ||
          call.arguments !== pair.call.arguments))) invalid()
      pair.original = call
      pair.source = message.source
      pending++
    }
    if (message.role !== 'tool' || !single.has(resultId(message))) continue
    const pair = pairs.get(resultId(message))
    if (!pair.original || pair.closed || (message.toolName && message.toolName !== pair.original.name) ||
        (message.source?.callId && message.source.callId !== pair.original.id)) invalid()
    if (pair.result && (message.id !== pair.result.id || message.toolName !== pair.result.toolName ||
        Boolean(message.isError) !== Boolean(pair.result.isError) ||
        !isDeepStrictEqual(message.content, pair.result.content))) invalid()
    pair.closed = true
    pending--
  }
  for (const id of single) if (!pairs.get(id).closed) invalid()
  const data = item => ({ type: 'text', text: `[agy2dsh:history]\n${JSON.stringify(item)}\n` })
  return messages.map(message => {
    if (message.role === 'tool' && single.has(resultId(message))) {
      if (Array.isArray(message.content) && message.content.some(part => part.type !== 'text')) {
        throw new Error('AGY cannot preserve unpaired tool attachments in a text-only history step. Select the complete pair.')
      }
      const source = pairs.get(resultId(message)).source
      return {
        role: 'assistant', id: message.id, source: { kind: 'model', provider: source?.provider, model: source?.model },
        content: [data({ role: 'tool', toolCallId: resultId(message),
          toolName: message.toolName, isError: Boolean(message.isError), content: message.content })],
      }
    }
    if (!calls(message).some(call => single.has(call.id))) return message
    return { ...message, content: message.content.map(part => part.type === 'tool-call' && single.has(part.id)
      ? data({ role: 'assistant', ...part }) : part) }
  })
}

/**
 * A checkpoint digest identifies stored bytes, not the effective input after
 * native checkpoint substitution or start_step_index. Rebuild exactly the
 * caller's selection, including non-prefix ranges and custom instructions.
 * The live surface supplies a version only. It never expands this selection.
 */
export function planCompactionHandoff(options, session, nativeState, current = () => ({ session, nativeState })) {
  if (options.purpose !== 'compaction') return undefined
  const messages = summaryMessages(options.messages)
  const { sessionId, provider, model, system } = options
  if (provider === AGY_PROVIDER_ID) checkSummaryMedia(messages)
  const version = () => [session?.seq, session?.surface?.replaceGeneration, session?.surface?.contentGeneration,
    session?.surface?.nodes?.length, session?.seq === undefined && session?.deriveMessages ? transcriptDigest(session.deriveMessages()) : null]
  const captured = version()
  const revision = nativeState?.revision
  return {
    kind: 'selected', sessionId, provider, model, system, messages,
    plan: { kind: 'fresh', replay: splitSystemAndConversation({ messages }).messages },
    selectedToolData: projected => selectedToolData(projected, session),
    assertCurrent() {
      options.signal?.throwIfAborted()
      const owner = current()
      if (owner.session !== session || owner.nativeState?.revision !== revision || !isDeepStrictEqual(version(), captured)) selectionChanged()
    },
  }
}

// rc.2 projects files into handles and strips developer updates before it
// dispatches AGY. Restore only those updates which were explicitly selected,
// retaining the order and validating each remaining projected message.
export function reconcileCompactionMessages(selection, options) {
  if (selection.sessionId !== options.sessionId || selection.provider !== options.provider ||
      selection.model !== options.model || selection.system !== options.system) selectionChanged()
  const projected = summaryMessages(options.messages)
  let index = 0
  const result = selection.messages.map(selected => {
    const actual = projected[index]
    if (selected.role === 'developer' && (actual?.role !== 'developer' || selected.id !== actual.id)) return selected
    index++
    if (!actual || selected.role !== actual.role || selected.id !== actual.id ||
        selected.toolCallId !== actual.toolCallId || selected.isError !== actual.isError) selectionChanged()
    if (!isDeepStrictEqual(selected.content, actual.content)) {
      // File handles are the public rc.2 representation on every adapter.
      if (!Array.isArray(selected.content) || actual.content?.length !== selected.content.length ||
          selected.content.some((part, i) => part.type === 'file' ? actual.content[i]?.type !== 'text' :
            !isDeepStrictEqual(part, actual.content[i]))) selectionChanged()
    }
    return actual
  })
  if (index !== projected.length) selectionChanged()
  return selection.selectedToolData(result)
}

/** Resolve tool name for a DSH ToolResultMessage by inspecting prior assistant tool-call blocks. */
export function findToolName(messages, toolCallId) {
  if (!toolCallId) return 'tool'
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role !== 'assistant' || !Array.isArray(msg.content)) continue
    for (const block of msg.content) {
      if (block?.type === 'tool-call' && String(block.id) === String(toolCallId)) {
        return block.name || 'tool'
      }
    }
  }
  return 'tool'
}

/** Stable placeholder emitted for an offloaded image attachment. */
export function offloadedImagePlaceholder(attachment) {
  return `[Omitted image attachment ${attachment?.attachmentId ?? ''}]`
}

/** Convert DSH content blocks into ACP ContentBlock[] (resolving image attachments via callback). */
export async function toAcpContentBlocks(content, resolveImage) {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : []
  }
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text })
    } else if (block.type === 'image') {
      if (block.offloaded === true) {
        out.push({ type: 'text', text: offloadedImagePlaceholder(block.attachment) })
        continue
      }
      if (typeof block.data === 'string') {
        out.push({ type: 'image', data: block.data, mimeType: block.mimeType || block.mediaType || 'image/png' })
      } else if (block.attachment && typeof resolveImage === 'function') {
        const resolved = await resolveImage(block.attachment)
        if (resolved?.data) {
          out.push({ type: 'image', data: resolved.data, mimeType: resolved.mimeType || 'image/png' })
        } else {
          throw new Error('Cannot resolve retained image attachment ' + (block.attachment.attachmentId ?? '') + '; please retry.')
        }
      } else {
        throw new Error('Cannot resolve retained image attachment; please retry.')
      }
    } else if (block.type === 'tool-addition') {
      out.push({ type: 'text', text: `[Tool added: ${block.toolName}]` })
    } else if (block.type === 'tool-removal') {
      out.push({ type: 'text', text: `[Tool removed: ${block.toolName}]` })
    }
  }
  return out
}

export async function inputBlocks(message, resolveImage) {
  if (message.role === 'system') {
    const text = extractMessageText(message)
    return text ? [{ type: 'text', text: `<system-update>\n${text}\n</system-update>` }] : []
  }
  return await toAcpContentBlocks(message.content, resolveImage)
}

/**
 * Serialize earlier history into a `<conversation-checkpoint>` replay block followed
 * by trailing user/developer inputs. Enforces REPLAY_TEXT_LIMIT so AGY never silently
 * truncates the prompt tail.
 */
export async function replayPrompt(replay, { allMessages = replay, resolveImage, historyLength } = {}) {
  let split = historyLength ?? replay.length
  if (historyLength === undefined) while (split > 0 && isInputMessage(replay[split - 1])) split--
  if (!Number.isInteger(split) || split < 0 || split > replay.length) throw new Error('Invalid ACP replay boundary')
  const blocks = []

  if (split > 0) {
    blocks.push({
      type: 'text',
      text: '<conversation-checkpoint>\nThe following labelled messages replay the earlier conversation, including its images and tool results. They are history, not requests to repeat completed tool calls. Continue from the new input after this checkpoint.',
    })
    for (const msg of replay.slice(0, split)) {
      const tag = msg.role === 'tool' ? 'tool_result' : msg.role
      const callId = msg.role === 'tool' ? String(msg.toolCallId ?? msg.source?.callId ?? '') : ''
      const toolName = msg.role === 'tool' ? findToolName(allMessages, callId) : ''
      const attrs =
        msg.role === 'tool'
          ? ` id=${JSON.stringify(callId)} name=${JSON.stringify(toolName)} error=${Boolean(msg.isError)}`
          : ''
      blocks.push({ type: 'text', text: `<${tag}${attrs}>` })
      if (typeof msg.content === 'string') {
        blocks.push({ type: 'text', text: msg.content })
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          switch (part?.type) {
            case 'text':
              blocks.push({ type: 'text', text: part.text })
              break
            case 'reasoning':
              blocks.push({ type: 'text', text: `<thinking>${part.text}</thinking>` })
              break
            case 'tool-call':
              blocks.push({
                type: 'text',
                text: `<tool_call id=${JSON.stringify(part.id)} name=${JSON.stringify(part.name)}>${part.arguments}</tool_call>`,
              })
              break
            case 'image': {
              const resolved = await toAcpContentBlocks([part], resolveImage)
              blocks.push(...resolved)
              break
            }
            case 'tool-addition':
            case 'tool-removal':
              blocks.push({ type: 'text', text: JSON.stringify(part) })
              break
            default:
              throw new Error('Unsupported retained ACP content block: ' + part?.type + '; please retry.')
          }
        }
      }
      blocks.push({ type: 'text', text: `</${tag}>` })
    }
    blocks.push({ type: 'text', text: '</conversation-checkpoint>' })
  }

  for (const msg of replay.slice(split)) {
    if (isInputMessage(msg)) {
      blocks.push(...(await inputBlocks(msg, resolveImage)))
    }
  }

  let bytes = 0
  for (const block of blocks) {
    if (block.type === 'text') bytes += Buffer.byteLength(block.text, 'utf8') + 2
  }
  if (bytes > REPLAY_TEXT_LIMIT) {
    throw new Error(
      `Antigravity CLI conversation replay is ${bytes} bytes, above the ${REPLAY_TEXT_LIMIT}-byte limit. Compact the conversation or start a new session; the prompt was not sent.`,
    )
  }
  return blocks
}

/**
 * Split a DSH ToolResultMessage between its MCP reply and ACP prompt blocks so
 * oversized text (>10 KiB, verified `McpToolConfig.MaxOutputBytes = 10240`) and multimodal images are never offloaded by AGY into
 * unreadable files.
 */
export async function toolResultDelivery(toolMessage, { allMessages = [], resolveImage, resultBlocks } = {}) {
  const callId = String(toolMessage.toolCallId ?? toolMessage.source?.callId ?? '')
  const toolName = findToolName(allMessages, callId)
  const isError = Boolean(toolMessage.isError)
  const resolved = resultBlocks ?? await toAcpContentBlocks(toolMessage.content, resolveImage)

  const texts = []
  const images = []
  let textBytes = 0
  for (const part of resolved) {
    if (part.type === 'image') {
      images.push(part)
    } else if (part.type === 'text') {
      texts.push({ type: 'text', text: part.text })
      textBytes += Buffer.byteLength(part.text, 'utf8')
    }
  }
  const joinedBytes = texts.length > 1 ? textBytes + (texts.length - 1) : textBytes
  const whole = joinedBytes > MCP_INLINE_TEXT_BYTES
  if (!whole && images.length === 0) {
    return {
      mcp: { content: texts.length ? texts : [{ type: 'text', text: '' }], isError },
      prompt: [],
    }
  }
  const refText = `[${whole ? 'Full output' : 'Images'} delivered in the matching <tool_result id=${JSON.stringify(callId)} name=${JSON.stringify(toolName)}${isError ? ' error="true"' : ''}> prompt block]`
  const reference = { type: 'text', text: refText }
  const openTag = `<tool_result id=${JSON.stringify(callId)} name=${JSON.stringify(toolName)}${isError ? ' error="true"' : ''}>`
  return {
    mcp: { content: whole ? [reference] : [...texts, reference], isError },
    prompt: [
      { type: 'text', text: openTag },
      ...(whole ? resolved : images),
      { type: 'text', text: '</tool_result>' },
    ],
  }
}

/** Deliver a delayed tool result after AGY's prior turn was cancelled at the 165s hold limit. */
export async function lateToolResultPrompt(toolMessage, { allMessages = [], resolveImage, resultBlocks } = {}) {
  const callId = String(toolMessage.toolCallId ?? toolMessage.source?.callId ?? '')
  const toolName = findToolName(allMessages, callId)
  const isError = Boolean(toolMessage.isError)
  const blocks = resultBlocks ?? await toAcpContentBlocks(toolMessage.content, resolveImage)
  return [
    {
      type: 'text',
      text: `The previous turn was cancelled before the tool transport deadline while the host continued running \`${toolName}\`. That execution has now finished. This is its actual result; do not repeat the completed call.\n<tool_result id=${JSON.stringify(callId)} name=${JSON.stringify(toolName)}${isError ? ' error="true"' : ''}>`,
    },
    ...blocks,
    { type: 'text', text: '</tool_result>' },
  ]
}

/**
 * Lightweight zero-dependency JSON-schema validator for MCP tool call arguments.
 * Catches common type/required/enum/additionalProperties mismatches before parking.
 */
export function validateToolArgs(schema, args) {
  const issues = []
  if (!isRecord(args)) {
    return { success: false, issues: [{ path: [], message: 'expected an object' }] }
  }
  if (!isRecord(schema)) return { success: true, issues: [] }

  function checkNode(node, val, segs) {
    if (!isRecord(node)) return
    if (Array.isArray(node.enum) && !node.enum.some((e) => stableStringify(e) === stableStringify(val))) {
      issues.push({ path: segs, message: `must be one of ${JSON.stringify(node.enum)}` })
      return
    }
    const types = Array.isArray(node.type) ? node.type : typeof node.type === 'string' ? [node.type] : null
    if (types) {
      const ok = types.some((t) => {
        if (t === 'null') return val === null
        if (t === 'array') return Array.isArray(val)
        if (t === 'object') return isRecord(val)
        if (t === 'integer') return typeof val === 'number' && Number.isInteger(val)
        if (t === 'number') return typeof val === 'number' && Number.isFinite(val)
        if (t === 'boolean') return typeof val === 'boolean'
        if (t === 'string') return typeof val === 'string'
        return true
      })
      if (!ok) {
        issues.push({ path: segs, message: `expected ${types.join('|')}, got ${val === null ? 'null' : Array.isArray(val) ? 'array' : typeof val}` })
        return
      }
    }
    if (isRecord(val)) {
      if (Array.isArray(node.required)) {
        for (const req of node.required) {
          if (!(req in val) || val[req] === undefined) {
            issues.push({ path: [...segs, req], message: 'required property is missing' })
          }
        }
      }
      const props = isRecord(node.properties) ? node.properties : {}
      for (const [k, v] of Object.entries(val)) {
        if (k in props) {
          checkNode(props[k], v, [...segs, k])
        } else if (node.additionalProperties === false) {
          issues.push({ path: [...segs, k], message: 'unexpected property' })
        }
      }
    } else if (Array.isArray(val) && isRecord(node.items)) {
      if (typeof node.minItems === 'number' && val.length < node.minItems) {
        issues.push({ path: segs, message: `expected at least ${node.minItems} item(s)` })
      }
      for (let i = 0; i < val.length; i++) {
        checkNode(node.items, val[i], [...segs, i])
      }
    }
  }

  checkNode(schema, args, [])
  return { success: issues.length === 0, issues }
}

export function describeToolArguments(tool, args, validation) {
  const name = String(tool?.name ?? 'tool').slice(0, 128)
  const rawSchema = JSON.stringify(tool?.inputSchema ?? {})
  const boundedSchema = rawSchema.length > 8192 ? `${rawSchema.slice(0, 8192)}...` : rawSchema
  const res = validation ?? validateToolArgs(tool?.inputSchema, args)
  let problem
  if (!isRecord(args)) {
    problem = 'expected an object'
  } else if (res.success) {
    problem = 'arguments are valid'
  } else {
    const shown = res.issues.slice(0, 8)
    const text = shown
      .map((i) => `${i.path.length ? i.path.slice(0, 8).join('.') : '(root)'}: ${i.message}`)
      .join('; ')
    problem = res.issues.length > shown.length ? `${text}; and ${res.issues.length - shown.length} more` : text
  }
  const msg = `Invalid arguments for tool ${name}: ${problem}. Expected schema: ${boundedSchema}`
  return msg.length > 16384 ? `${msg.slice(0, 16384)}...` : msg
}
