/**
 * Unified single/batch atomic file editing tool (`edit`) for DSH Pareto Mode.
 *
 * Replaces `@deepseek-ai/dsh-tool-fs`'s native single-point `edit` (disabled via
 * `config.edit: false` in `cordis.patch.yml`) with a single Pi-style `edit` tool:
 * - Pi schema: `{ path, edits: [{ oldText, newText }, ...] }`
 * - Legacy aliases are accepted by direct runtime callers only.
 *
 * DSH tool registration contract:
 * - Declares `inject = ['tools', 'fs', 'workingDirectory']`.
 * - Does NOT export `Config` (Cordis treats a `Config` export as a Standard Schema).
 * - Registers raw JSON Schema `parameters` + `output { schema, render }` via `ctx.tools.register()`.
 * - Resolves targets via `ctx.fs.resolve(resolved, { cwd, signal })` before read/write.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import {
  atomicWriteText,
  countLiteralOccurrences,
  createSafeConfigValidator,
  splitBom,
  withFileMutationQueue,
} from './utils.mjs'

import { applyEditsToNormalizedContent, applyReplacementsToOriginal, normalizeToLF } from '../vendor/pi/edit-matching.mjs'

export const name = 'agy2dsh-pi-edit'

// DSH services must be declared before use.
export const inject = ['tools', 'fs', 'workingDirectory']

export const DEFAULT_CONFIG = {
  maxBatchSize: 32,
}

// Not exported as `Config`: Cordis treats that export as a Standard Schema.
const resolveConfig = createSafeConfigValidator(DEFAULT_CONFIG)

// Adapted from Pi edit.ts prepareEditArguments; canonical schema is deliberately small.
export function normalizeEditArgs(args = {}) {
  let edits = args.edits
  if (typeof edits === 'string') {
    try { edits = JSON.parse(edits) } catch {}
  }
  if (edits && typeof edits === 'object' && !Array.isArray(edits)) edits = [edits]
  const oldText = args.oldText ?? args.old_string
  const newText = args.newText ?? args.new_string
  const hasSingle = oldText !== undefined || newText !== undefined || args.replace_all !== undefined
  if (hasSingle && edits !== undefined) {
    const err = new Error('edit accepts edits[] or a legacy single replacement, not both.')
    err.code = 'EDIT_ARGS_CONFLICT'
    throw err
  }
  const isBatch = edits !== undefined
  if (!isBatch && hasSingle) edits = [{ oldText, newText, replace_all: args.replace_all }]
  if (!Array.isArray(edits) || edits.length === 0) {
    const err = new Error('Edit tool input is invalid. edits must contain at least one replacement.')
    err.code = 'EDIT_ARGS_EMPTY'
    throw err
  }
  return { edits: edits.map(op => ({
    oldText: op?.oldText ?? op?.old_string,
    newText: op?.newText ?? op?.new_string,
    ...(op?.replace_all === true ? { replace_all: true } : {}),
  })), isBatch }
}

export function applyAtomicEdits(originalText, edits, maxBatchSize = 32, filePath = 'file') {
  const normalized = normalizeEditArgs({ edits }).edits
  if (normalized.length > maxBatchSize) {
    const err = new Error(`edit supports at most ${maxBatchSize} edits per call (received ${normalized.length}).`)
    err.code = 'EDIT_BATCH_LIMIT_EXCEEDED'
    throw err
  }
  for (const [i, op] of normalized.entries()) {
    if (typeof op.oldText !== 'string' || typeof op.newText !== 'string') {
      throw new Error(`Invalid edits[${i}]: oldText and newText must be strings.`)
    }
  }
  // Keep old replace_all semantics only for a single explicit legacy replacement.
  // It is intentionally not part of the model-facing Pi schema.
  if (normalized.some(op => op.replace_all)) {
    if (normalized.length !== 1) throw new Error('Legacy replace_all is only supported for a single replacement.')
    return applyLegacyReplaceAll(originalText, normalized.map(op => ({
      old_string: op.oldText, new_string: op.newText, replace_all: op.replace_all,
    })), maxBatchSize)
  }
  const { bom, body } = splitBom(originalText)
  const normalizedContent = normalizeToLF(body)
  const { newContent, replacements } = applyEditsToNormalizedContent(normalizedContent, normalized, filePath)
  return {
    content: bom + (body === normalizedContent ? newContent : applyReplacementsToOriginal(body, replacements)),
    operationsApplied: normalized.length,
    totalReplacements: normalized.length,
  }
}

function applyLegacyReplaceAll(originalText, edits, maxBatchSize = 32) {
  if (!Array.isArray(edits) || edits.length === 0) {
    const err = new Error('edit requires a non-empty edits[] array.')
    err.code = 'EDIT_ARGS_EMPTY'
    throw err
  }
  if (edits.length > maxBatchSize) {
    const err = new Error(`edit supports at most ${maxBatchSize} edits per call (received ${edits.length}).`)
    err.code = 'EDIT_BATCH_LIMIT_EXCEEDED'
    throw err
  }

  const { bom, body } = splitBom(originalText)
  let current = body
  let totalReplacements = 0

  for (let i = 0; i < edits.length; i++) {
    const op = edits[i]
    if (!op || typeof op !== 'object') {
      const err = new Error(`Edit #${i + 1} must be an object with old_string and new_string.`)
      err.code = 'INVALID_EDIT_ITEM'
      err.opIndex = i
      throw err
    }
    const { old_string: oldStr, new_string: newStr, replace_all: replaceAll = false } = op
    if (typeof oldStr !== 'string' || oldStr.length === 0) {
      const err = new Error(`Edit #${i + 1} has an empty or non-string old_string.`)
      err.code = 'INVALID_OLD_STRING'
      err.opIndex = i
      throw err
    }
    if (typeof newStr !== 'string') {
      const err = new Error(`Edit #${i + 1} has a non-string new_string.`)
      err.code = 'INVALID_NEW_STRING'
      err.opIndex = i
      throw err
    }
    if (oldStr === newStr) {
      const err = new Error(`Edit #${i + 1} is a no-op (old_string equals new_string).`)
      err.code = 'NOOP_EDIT'
      err.opIndex = i
      throw err
    }

    const matches = countLiteralOccurrences(current, oldStr)
    if (matches === 0) {
      const err = new Error(
        `Edit #${i + 1} failed: old_string not found in file (after ${i} prior edit(s)). Nothing was written.`,
      )
      err.code = 'EDIT_OP_NOT_FOUND'
      err.opIndex = i
      throw err
    }
    if (matches > 1 && !replaceAll) {
      const err = new Error(
        `Edit #${i + 1} failed: old_string matched ${matches} times. Provide more surrounding context or set replace_all: true. Nothing was written.`,
      )
      err.code = 'EDIT_OP_AMBIGUOUS'
      err.opIndex = i
      throw err
    }

    if (replaceAll) {
      current = current.split(oldStr).join(newStr)
      totalReplacements += matches
    } else {
      const idx = current.indexOf(oldStr)
      current = current.slice(0, idx) + newStr + current.slice(idx + oldStr.length)
      totalReplacements += 1
    }
  }

  return {
    content: bom + current,
    operationsApplied: edits.length,
    totalReplacements,
  }
}

export async function executeEditFile({
  filePath,
  old_string,
  new_string,
  oldText,
  newText,
  replace_all,
  edits,
  maxBatchSize = 32,
  legacyExact = false,
  cwd,
  dshFs,
  execCtx,
}) {
  const { edits: normalizedEdits, isBatch } = normalizeEditArgs({
    old_string,
    new_string,
    oldText,
    newText,
    replace_all,
    edits,
  })
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd ?? process.cwd(), filePath)

  return withFileMutationQueue(resolved, async () => {
    const signal = execCtx?.signal
    signal?.throwIfAborted()
    const resolveTarget = () =>
      typeof dshFs?.resolve === 'function' ? dshFs.resolve(resolved, { cwd, signal }) : undefined

    if (dshFs && ['resolve', 'readText', 'writeText'].some(key => typeof dshFs[key] !== 'function')) {
      throw new Error('DSH filesystem service is incomplete; refusing raw filesystem fallback.')
    }
    let lastTarget = null
    const readText = async () => {
      if (dshFs) {
        lastTarget = await resolveTarget()
        const res = await dshFs.readText(lastTarget, signal)
        if (typeof res === 'string') return res
        if (typeof res?.content === 'string') return res.content
        throw new Error('DSH filesystem returned no text content.')
      }
      return fs.readFile(resolved, 'utf8')
    }

    const writeText = async (nextContent) => {
      if (dshFs) {
        const target = lastTarget ?? (await resolveTarget())
        await dshFs.writeText(target, nextContent, undefined, signal)
        return
      }
      await atomicWriteText(resolved, nextContent)
    }

    const original = await readText()
    signal?.throwIfAborted()
    const result = legacyExact
      ? applyLegacyReplaceAll(original, normalizedEdits.map(op => ({old_string: op.oldText, new_string: op.newText, replace_all: op.replace_all})), maxBatchSize)
      : applyAtomicEdits(original, normalizedEdits, maxBatchSize, filePath)
    signal?.throwIfAborted()
    await writeText(result.content)
    return {
      path: lastTarget?.displayPath ?? resolved,
      operations_applied: result.operationsApplied,
      total_replacements: result.totalReplacements,
      is_batch: isBatch,
    }
  })
}

// Backwards-compatible alias for existing callers and tests.
export async function executeBatchEditFile(params) {
  return executeEditFile(params)
}

export function buildEditToolDefinition(ctx, cfg = DEFAULT_CONFIG) {
  const maxBatchSize = cfg?.maxBatchSize ?? DEFAULT_CONFIG.maxBatchSize
  return {
    name: 'edit',
    description:
      'Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.',
    isConcurrencySafe: () => false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'edits'],
      properties: {
        path: { type: 'string', description: 'Path to the file to edit (relative or absolute)' },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: maxBatchSize,
          description: 'One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['oldText', 'newText'],
            properties: {
              oldText: { type: 'string', description: 'Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.' },
              newText: { type: 'string', description: 'Replacement text for this targeted edit.' },
            },
          },
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    async execute(args, execCtx) {
      const wd = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : ctx?.workingDirectory
      const dshFs = typeof ctx?.get === 'function' ? ctx.get('fs') : ctx?.fs
      const cwd = execCtx?.cwd ?? execCtx?.agent?.session?.header?.cwd ?? wd?.current?.() ?? process.cwd()
      const res = await executeEditFile({
        filePath: args.path ?? args.file_path,
        oldText: args.oldText,
        newText: args.newText,
        old_string: args.old_string,
        new_string: args.new_string,
        replace_all: args.replace_all,
        edits: args.edits,
        maxBatchSize,
        cwd,
        dshFs,
        execCtx,
      })
      return `Successfully replaced ${res.operations_applied} block(s) in ${args.path ?? args.file_path}.`
    },
  }
}

// Backwards-compatible alias for existing callers.
export const buildBatchEditToolDefinition = buildEditToolDefinition

export function apply(ctx, rawConfig = {}) {
  const cfg = resolveConfig.validate(rawConfig)
  const toolDef = buildEditToolDefinition(ctx, cfg)
  const dispose = ctx.tools.register(toolDef)
  if (typeof ctx.effect === 'function' && typeof dispose === 'function') {
    ctx.effect(() => dispose)
  }
}
