import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeferredInMode } from './progressive-tools.mjs'

// Only the actual 0.3.0-rc.1 plugin callback (not its display name) vouches for a
// registration. Match callbacks from the host module cache, including/inheriting
// stock sub-fibers made by ctx.inject. No name-based third-party fallback.
const SECONDARY_PACKAGES = [
  'dsh-tool-subagent', 'dsh-tool-subagent-control', 'dsh-tool-workflow',
  'dsh-tool-schedule', 'dsh-tool-goal', 'dsh-tool-todo', 'dsh-tool-web',
  'dsh-tool-cordis', 'dsh-tool-present', 'dsh-tool-document', 'dsh-tool-skill',
  'dsh-tool-ask-user', 'dsh-plan-mode', 'dsh-plugin-manager/tools', 'dsh-plugin-market/tools',
]
const defaultDeferredDefinitions = new WeakSet()

export function defaultStandardDeferred(definition) {
  return defaultDeferredDefinitions.has(definition)
}

function belongsToStock(ctx, callbacks) {
  let fiber = ctx?.fiber
  while (fiber) {
    if (callbacks.has(fiber.runtime?.callback)) return true
    const parent = fiber.parent?.fiber
    if (!parent || parent === fiber) break
    fiber = parent
  }
  return false
}

/** Observe stock registration identity using Cordis's service member accessor.
 *  Always forward unchanged to the exact original registry method and caller
 *  context; do not replace a definition or change registration/dispatch. */
export function observeStandardToolOrigins(ctx, callbacks) {
  if (!callbacks.size || typeof ctx?.accessor !== 'function') return
  if (ctx.reflect?.props?.['tools.register']) return
  return ctx.accessor('tools.register', {
    get(receiver) {
      const prototype = Object.getPrototypeOf(receiver)
      const own = Object.getOwnPropertyDescriptor(receiver, 'register')
      const register = own?.value ?? Reflect.get(prototype, 'register', receiver)
      const stock = belongsToStock(this, callbacks)
      return (definition, ...rest) => {
        // Mark before registration publishes tools/change; roll back on error.
        const mark = stock && definition?.deferLoading === undefined &&
          isDeferredInMode('standard', definition?.name, { onlyKnownBuiltins: true })
        if (mark) defaultDeferredDefinitions.add(definition)
        try {
          return Reflect.apply(register, receiver, [definition, ...rest])
        } catch (error) {
          if (mark) defaultDeferredDefinitions.delete(definition)
          throw error
        }
      }
    },
  })
}

export async function installStandardToolOrigins(ctx, entry = process.argv[1]) {
  if (typeof ctx?.accessor !== 'function') return
  const resolvers = [
    ...(typeof entry === 'string' && isAbsolute(entry) ? [createRequire(entry)] : []),
    createRequire(import.meta.url),
  ]
  const callbacks = new Set()
  await Promise.all(SECONDARY_PACKAGES.map(async (name) => {
    for (const require of resolvers) {
      try {
        const module = await import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href)
        const callback = ctx.registry.resolve(module) ?? ctx.registry.resolve(module.default)
        if (callback) callbacks.add(callback)
        break
      } catch (error) {
        if (!['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code)) throw error
      }
    }
  }))
  observeStandardToolOrigins(ctx, callbacks)
}

