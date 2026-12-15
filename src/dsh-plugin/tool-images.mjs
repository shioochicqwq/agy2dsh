import { join } from 'node:path'
import { importHostModule } from '../node-runtime.mjs'

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

async function refusalReason(error) {
  // Only admission errors are documented to have model-safe diagnostics. Never
  // forward a backend exception (which may include host paths or raw bytes).
  try {
    const entry = process.env.DSH_INSTALL_DIR ? join(process.env.DSH_INSTALL_DIR, 'package.json') : process.argv[1]
    const { isImageAdmissionError } = await importHostModule('@deepseek-ai/dsh-attachment', entry)
    if (isImageAdmissionError(error)) return `image admission rejected the result: ${error.message}`
  } catch { /* isolated clients may lack the host's error classifier */ }
  return 'durable image storage rejected the result'
}

/** Mirror rc.2 MCP result projection. Keep refused bytes in event metadata only.
 * ACP has already executed the tool, so projection cannot change its outcome. */
export async function projectToolImages(parts, agent, turn, isError) {
  const images = parts.filter(part => part.type === 'image')
  if (!images.length) return { content: parts, unresolved: [] }

  const issues = new Map()
  const refuse = reason => ({
    unresolved: images,
    content: parts.map(part => {
      if (part.type !== 'image') return part
      const type = typeof part.mediaType === 'string' && /^image\/[\w.+-]{1,64}$/.test(part.mediaType)
        ? part.mediaType : 'unknown media type'
      return { type: 'text', text: `[image unavailable: ${type}; ${issues.get(part) ?? reason}; raw image data remains available to programmatic callers]` }
    }),
  })
  // MCP rejects a failed call before storage. Native error steps also require text only.
  if (isError) return refuse('this result was not admitted to durable model context')

  const decoded = []
  for (const part of images) {
    if (!imageTypes.has(part.mediaType)) {
      issues.set(part, 'the declared media type is not PNG, JPEG, WebP, or GIF')
      continue
    }
    // Buffer.from alone accepts whitespace, URL-safe aliases and nonzero pad bits.
    const data = typeof part.data === 'string' && part.data && Buffer.from(part.data, 'base64')
    if (!data || data.toString('base64') !== part.data) issues.set(part, 'the image data is not canonical base64')
    else decoded.push({ data, mediaType: part.mediaType })
  }
  if (issues.size) return refuse('another image in the same result was invalid')

  const signal = agent.activeAbort?.signal
  let store
  try {
    store = agent._service('attachments')
    if (!store?.saveImages) return refuse('no attachment store is mounted')
    const route = agent.session.requestHeader?.()?.config ?? turn.external?.resolved ?? turn.selectedModel ?? agent.options
    const llm = agent._service('llm')
    if (!route?.provider || !route.model || !llm?.resolveModelInfo) return refuse('the current model route could not be resolved')
    const info = await llm.resolveModelInfo(route.provider, route.model, signal)
    if (!Array.isArray(info?.inputModalities) || !info.inputModalities.includes('image')) {
      return refuse(`model "${route.model}" does not declare image input`)
    }
  } catch {
    return refuse('the current model route could not be verified')
  }
  if (signal?.aborted) return refuse('the tool call was canceled before image storage')

  try {
    const refs = await store.saveImages(decoded)
    if (!Array.isArray(refs) || refs.length !== images.length || images.some((_, i) => !refs[i]?.attachmentId)) {
      return refuse('durable image storage rejected the result')
    }
    let next = 0
    return {
      content: parts.map(part => part.type === 'image' ? { type: 'image', attachment: refs[next++] } : part),
      unresolved: [],
    }
  } catch (error) {
    return refuse(await refusalReason(error))
  }
}
