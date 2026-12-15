/**
 * Maps DSH 0.3.0-rc.2 conversation messages onto a stateful AGY ACP session.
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
 *   - >8 KiB text & multimodal image splitting for MCP tool results
 *   - Late tool result prompts after a 165s MCP hold-limit detach
 *   - Lightweight JSON-schema argument validation + diagnostic formatting
 */
import { createHash } from 'node:crypto'

/** agy 1.5.25 truncates replay around 152,227 chars; guard under that bound. */
export const REPLAY_TEXT_LIMIT = 150_000
/** agy offloads MCP tool text over 10 KiB to files that the bridge agent cannot read. */
export const MCP_INLINE_TEXT_BYTES = 8 * 1024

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
 *   - `resume`: prefix matches live ledger; send only new toolResult + input tail.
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
    const first = tail[0]
    const toolResult =
      ledger.pendingToolCallId !== undefined &&
      first?.role === 'tool' &&
      String(first.toolCallId ?? first.source?.callId ?? '') === ledger.pendingToolCallId
        ? first
        : undefined
    const input = toolResult ? tail.slice(1) : tail
    if ((ledger.pendingToolCallId === undefined || toolResult) && input.every(isInputMessage)) {
      return { kind: 'resume', toolResult, input }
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

/**
 * OMP-style handoff: an independent side request forks a recorded turn-end
 * checkpoint, then sends the summary instruction as new input.
 *
 * Basic DSH compaction normally sends only a selected prefix. Prefer its exact
 * prefix checkpoint. If the cut is inside a turn, use the verified live tail
 * checkpoint instead, but only for the recognizable stock summary instruction
 * and a genuine prefix of the current surface. Unknown third-party prompts
 * keep their original input semantics.
 *
 * The host must fall back to the original request, never replay the expanded
 * history, if the fork cannot be verified or loaded.
 */
export function planCompactionHandoff(options, session, nativeState) {
  if (options.purpose !== 'compaction' || !session?.deriveMessages) return undefined
  const { messages: requested } = splitSystemAndConversation(options)
  const instruction = requested.at(-1)
  if (instruction?.role !== 'user' || requested.length < 2) return undefined
  const exact = planTurn(requested, undefined)
  if (exact.kind === 'restore' && exact.replay.length === 1) {
    return { plan: exact, kind: 'exact-prefix' }
  }
  const { messages: live } = splitSystemAndConversation({ messages: session.deriveMessages() })
  const region = requested.slice(0, -1)
  if (region.length > live.length || transcriptDigest(region) !== transcriptDigest(live.slice(0, region.length))) return undefined
  const fullDigest = transcriptDigest(live)
  let checkpoint
  // Native ACP agents record the same WAL-safe checkpoint at a settled turn.
  const native = nativeState?.nativeCheckpoint
  if (native && !nativeState.nativeContextDirty && !nativeState.nativeReplayPending && !nativeState.historyIncomplete &&
      native.conversationId === nativeState.nativeId && native.digest === fullDigest) {
    checkpoint = native
  } else {
    const full = planTurn([...live, instruction], undefined)
    if (full.kind === 'restore' && full.replay.length === 1 && full.digest === fullDigest) checkpoint = full
  }
  if (!checkpoint) return undefined
  const fullRegion = region.length === live.length
  if (!fullRegion && !extractMessageText(instruction).startsWith('You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE')) {
    return undefined
  }
  const prompt = fullRegion ? instruction : {
    ...instruction,
    content: [{ type: 'text', text: extractMessageText(instruction) +
      '\n\nHandoff note: this isolated fork also holds recent context that will remain verbatim after the checkpoint. Prioritize durable facts, decisions, constraints, file changes and unresolved work from the earlier conversation; use the recent context to keep the handoff current. Do not repeat recent tool output or perform any action.' }],
  }
  return {
    kind: fullRegion ? 'exact-prefix' : 'live-handoff',
    plan: { kind: 'restore', conversationId: checkpoint.conversationId, digest: checkpoint.digest,
      checkpoint: checkpoint.checkpoint, replay: [prompt] },
  }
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
        out.push({ type: 'text', text: `[Omitted image attachment ${block.attachment?.attachmentId ?? ''}]` })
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
 * oversized text (>8 KiB) and multimodal images are never offloaded by AGY into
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
  const whole = textBytes > MCP_INLINE_TEXT_BYTES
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
