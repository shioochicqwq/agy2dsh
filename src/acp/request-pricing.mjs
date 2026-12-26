// Only public RC exports. Resolve once, from the host installation (including
// nested CLI installs), before the synchronous, I/O-free meter starts folding.
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'

function hostPricing(...anchors) {
  for (const anchor of anchors) {
    if (!anchor || (!isAbsolute(anchor) && anchor !== import.meta.url)) continue
    const require = createRequire(anchor)
    try {
      require.resolve('@deepseek-ai/dsh-token-meter/estimate')
      require.resolve('@deepseek-ai/dsh-llm')
      require.resolve('@deepseek-ai/dsh-attachment')
    } catch (error) {
      if (error.code === 'MODULE_NOT_FOUND') continue
      throw error
    }
    return {
      meter: require('@deepseek-ai/dsh-token-meter/estimate'),
      llm: require('@deepseek-ai/dsh-llm'),
      geometry: require('@deepseek-ai/dsh-attachment'),
    }
  }
  // The standalone bridge and CLI can run without a DSH installation.
  return {}
}
const dir = process.env.DSH_INSTALL_DIR
let { meter, llm, geometry } = hostPricing(process.argv[1], dir && join(dir, 'package.json'), import.meta.url)

// Embedded hosts can have a different entrypoint from the DSH installation.
// Use their public profile anchor during registration, never in priceImages.
export function bindHostPricing(installAnchor) {
  if (!meter && installAnchor) ({ meter, llm, geometry } = hostPricing(installAnchor))
}

// Keep geometry local to the projected block. No extra ACP fields, payload
// decoding, filesystem lookups, or cache keyed by the contents of an image.
const dimensions = new WeakMap()

export function acpImage(block, version = block) {
  const image = { type: 'image', data: version.data, mimeType: version.mimeType || version.mediaType || 'image/png' }
  const ref = version.width && version.height ? version : block.attachment ?? block
  dimensions.set(image, { width: ref.width, height: ref.height })
  return image
}

export function omittedImageText(ref, textOnly = false) {
  if (!llm || !ref) return `[Omitted image attachment ${ref?.attachmentId ?? ''}]`
  return textOnly ? llm.textOnlyImageText(ref) : llm.offloadedImageText(ref)
}

// AGY 1.6.1 local SQLite chatTokens, Gemini Hydrogen / Neon, no explicit
// mediaResolution: ~1120 for small images, ~1 token per 750 pixels above
// that floor. An admission estimate, never billable usage. See compatibility.md.
function visualTokens(model, ref, live) {
  let { width, height } = ref
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) return 1120
  // session/prompt scales long edges, whereas SQLite history and tool
  // results preserve the entire request image. Price durable nodes for reuse.
  if (live && geometry) ({ width, height } = geometry.longEdgeDimensions(width, height, 2000))
  if (/^claude[-.]/i.test(model)) {
    const version = /^claude-(?:[a-z]+-)?(\d+)(?:[-.](\d{1,2})(?=[-.]|$))?/i.exec(model)
    const high = version && (+version[1] >= 5 || (+version[1] === 4 && +version[2] >= 7))
    const cap = high ? 4784 : 1568
    const edge = high ? 2576 : 1568
    if (geometry) ({ width, height } = geometry.requestImageDimensions(width, height, cap * 28 * 28, edge, edge))
    return Math.min(cap, Math.ceil(width / 28) * Math.ceil(height / 28))
  }
  if (/^gemini-[12](?:[-.]|$)/i.test(model)) return 258 * Math.ceil(width / 768) * Math.ceil(height / 768)
  return Math.max(1120, Math.ceil(width * height / 750))
}

export function imagePrice(model, block, { textOnly = false, live = false } = {}) {
  if (textOnly || block.offloaded === true) {
    return { visualTokens: 0, text: omittedImageText(block.attachment, textOnly) }
  }
  // ACP sends a bare image. There is no DSH image-handle paragraph.
  return { visualTokens: visualTokens(model, dimensions.get(block) ?? block.attachment ?? block, live), text: '' }
}

const text = value => ({ type: 'text', text: value })

// Estimate only the caller's projection (selection or serialized rows).
// The full-session baseline, retained tail and break-even check belong to DSH.
export function priceMessage(message, model, { live = false, native = false } = {}) {
  const parts = typeof message.content === 'string' ? [text(message.content)] : message.content ?? []
  const content = []
  let visual = 0, textBytes = 0
  for (let part of parts) {
    if (part.type === 'reasoning') continue
    if (part.type === 'image') {
      const price = imagePrice(model, part, { live })
      visual += price.visualTokens
      part = text(price.text)
    }
    if (part.type === 'text') textBytes += Buffer.byteLength(part.text)
    if (part.type === 'tool-call') {
      // A partial tool receipt may carry only the call id.
      if (part.name == null || part.arguments == null) part = { ...part, name: part.name ?? '', arguments: part.arguments ?? '' }
      textBytes += Buffer.byteLength(part.id ?? '') + Buffer.byteLength(part.name ?? '') + Buffer.byteLength(part.arguments ?? '')
    }
    content.push(part)
  }
  // Preserve the serializer's historical UTF-8 safety floor on actual AGY
  // text (including wrapped rows and MCP call IDs). Never apply it to media.
  const floor = native || !meter ? Math.ceil(textBytes / 4) : 0
  const estimate = message.role ? meter?.estimateMessage({ role: message.role, content }) : meter?.estimateContent(content)
  return { tokens: visual + Math.max(floor, estimate ?? 0), textBytes }
}

export function pricePrefix(system, tools, nativeToolsKey) {
  const prompt = priceMessage({ role: 'system', content: system }, undefined, { native: nativeToolsKey !== undefined })
  const toolTokens = meter?.estimateToolsTokens({ tools }) ?? 0
  const key = nativeToolsKey ?? (!meter && tools?.length ? JSON.stringify(tools) : '')
  return prompt.tokens + Math.max(toolTokens, Math.ceil(Buffer.byteLength(key) / 4))
}
