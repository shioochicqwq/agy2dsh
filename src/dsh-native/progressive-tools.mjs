/**
 * Standard-mode-ONLY progressive tool disclosure for DSH Native (`standard`).
 *
 * Applies ONLY to DSH Native `standard` mode — NEVER to
 * `ptc`, `minimal`, `cordis`, or any third-party DSH preset.
 *
 * Design rules:
 *   - Core coding tools remain eager so edit/read/search/shell loops incur zero
 *     discovery round-trips.
 *   - Secondary built-in Standard tools are deferred (`deferLoading: true`) and
 *     activated per-session on demand through `discover_tools`.
 *   - User-installed third-party tools are kept EAGER by default so third-party
 *     plugins work seamlessly out of the box without surprise deferral (while
 *     still remaining searchable via `discover_tools` if explicitly deferred).
 */

export const STANDARD_EAGER_TOOLS = Object.freeze([
  'read',
  'edit',
  'write',
  'read_image',
  'bash',
  'pwsh',
  'job_list',
  'job_output',
  'job_kill',
  'glob',
  'grep',
  'discover_tools',
])

/** Known secondary built-in DSH Standard tools eligible for progressive disclosure. */
export const STANDARD_DEFERRED_BUILTIN_TOOLS = Object.freeze([
  'subagent',
  'subagent_fork',
  'send_message',
  'wait_agent',
  'list_agents',
  'workflow',
  'schedule_create',
  'schedule_list',
  'schedule_update',
  'schedule_delete',
  'goal_create',
  'goal_update',
  'todo_write',
  'web_search',
  'web_fetch',
  'cordis_inspect',
  'present',
  'document_read',
  'plugin_manager',
  'plugin_market',
  'skill',
  'ask_user_question',
  'exit_plan_mode',
])

const STANDARD_EAGER_SET = new Set(STANDARD_EAGER_TOOLS)
const STANDARD_DEFERRED_BUILTIN_SET = new Set(STANDARD_DEFERRED_BUILTIN_TOOLS)

/**
 * Determine whether a tool name should be deferred under progressive disclosure
 * for a given DSH Native mode.
 *
 * When `onlyKnownBuiltins` is true (live DSH runtime), ONLY known secondary
 * built-in Standard tools are deferred so user-installed third-party tools stay
 * immediately callable without requiring a discovery step first.
 */
export function isDeferredInMode(modeId, toolName, { onlyKnownBuiltins = false } = {}) {
  if (modeId !== 'standard') return false
  if (typeof toolName !== 'string' || !toolName) return false
  if (STANDARD_EAGER_SET.has(toolName)) return false
  if (onlyKnownBuiltins) return STANDARD_DEFERRED_BUILTIN_SET.has(toolName)
  return true
}

/**
 * Annotate a list of DSH 0.2.3-alpha.3 ToolSchema entries with `deferLoading: true`
 * for Standard mode progressive disclosure. Non-Standard modes pass through unchanged
 * (preserving any explicit `deferLoading: true` declared by the preset or third-party tool).
 */
export function applyProgressiveDisclosure(modeId, toolSchemas, activatedNames = new Set(), options = {}) {
  if (!Array.isArray(toolSchemas)) return []
  const preserveExplicitDefer = options.preserveExplicitDefer !== false
  if (modeId !== 'standard') {
    return toolSchemas.map((schema) => ({ ...schema }))
  }
  return toolSchemas.map((schema) => {
    const explicitDeferred = preserveExplicitDefer && schema.deferLoading === true
    const modeDeferred = options.defaultDefer !== false && isDeferredInMode(modeId, schema.name, options)
    const deferred = (explicitDeferred || modeDeferred) && !activatedNames.has(schema.name)
    if (deferred) {
      return { ...schema, deferLoading: true }
    }
    const { deferLoading: _removed, ...rest } = schema
    return rest
  })
}

/**
 * Build AGY MCP `tools: { <name>: { eager: boolean } }` map for a DSH Native mode.
 */
export function buildMcpToolEagerness(modeId, toolNames) {
  const result = {}
  for (const toolName of toolNames) {
    result[toolName] = { eager: !isDeferredInMode(modeId, toolName) }
  }
  return result
}

/**
 * Lightweight on-demand discovery catalog helper.
 */
export function createProgressiveDisclosureController(modeId, allTools = [], options = {}) {
  const activated = new Set()
  const catalog = new Map(allTools.map((t) => [t.name, t]))

  return {
    modeId,
    enabled: modeId === 'standard',
    isDeferred(toolName) {
      return isDeferredInMode(modeId, toolName, options) && !activated.has(toolName)
    },
    listDeferred() {
      if (modeId !== 'standard') return []
      return [...catalog.values()]
        .filter((t) => isDeferredInMode(modeId, t.name, options) && !activated.has(t.name))
        .map((t) => ({ name: t.name, description: (t.description || '').split('\n')[0].slice(0, 160) }))
    },
    discover(query = '') {
      const q = String(query ?? '').trim().toLowerCase()
      const matches = [...catalog.values()].filter((t) => {
        if (!isDeferredInMode(modeId, t.name, options)) return false
        if (!q) return true
        return t.name.toLowerCase().includes(q) || String(t.description || '').toLowerCase().includes(q)
      })
      for (const match of matches) activated.add(match.name)
      return matches.map((t) => ({
        name: t.name,
        description: t.description ?? '',
        parameters: t.parameters ?? { type: 'object', properties: {} },
      }))
    },
    getActivated() {
      return [...activated]
    },
    projectSchemas() {
      return applyProgressiveDisclosure(modeId, [...catalog.values()], activated, options)
    },
  }
}

export const name = 'agy2dsh-standard-progressive-tools'
export const inject = ['tools']

/** Per-session registry of deferred Standard tools activated via `discover_tools`. */
const standardActivatedBySession = new Map()

export function getStandardActivatedTools(sessionId) {
  const key = String(sessionId ?? '')
  return standardActivatedBySession.get(key) ?? new Set()
}

export function markStandardToolsActivated(sessionId, toolNames) {
  const key = String(sessionId ?? 'default')
  let set = standardActivatedBySession.get(key)
  if (!set) {
    set = new Set()
    standardActivatedBySession.set(key, set)
  }
  for (const name of toolNames) set.add(name)
  return set
}

export function clearStandardActivatedTools(sessionId) {
  if (sessionId === undefined) standardActivatedBySession.clear()
  else standardActivatedBySession.delete(String(sessionId))
}

/**
 * DSH 0.2.3-alpha.3 Cordis plugin opt-in inside `standard`.
 *
 * Modes:
 *   - `mode: 'native'` (default): delegates progressive disclosure to Antigravity's
 *     native lazy MCP channel (`dsh-deferred` + `read_resource` + `call_mcp_tool`).
 *     Does NOT register `discover_tools`, avoiding duplicate disclosure mechanisms
 *     and avoiding ACP restarts for tool discovery.
 *   - `mode: 'fallback'`: explicit fallback registering DSH `discover_tools` with
 *     valid `output.render -> ContentBlock[]` reading live scoped registrations
 *     from `ctx.tools.getAll(scope)` for environments where native lazy MCP
 *     disclosure is disabled or unavailable.
 */
export function apply(ctx, config = {}) {
  const mode = config?.mode === 'fallback' ? 'fallback' : 'native'
  if (mode !== 'fallback') return
  if (!ctx?.tools?.register) return

  const disposeTool = ctx.tools.register({
    name: 'discover_tools',
    description:
      'Search and activate deferred built-in Standard-mode tools (such as subagent, workflow, schedule, goal, web, cordis, skill, or document tools) on demand.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description:
            'Optional keyword filter (e.g., "web", "subagent", "schedule", "goal", "todo", "cordis"). Omit to list and activate all deferred Standard tools.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          tools: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                description: { type: 'string' },
              },
              required: ['name', 'description'],
            },
          },
        },
        required: ['query', 'tools'],
      },
      render: (_args, out) => {
        if (!out?.tools?.length) {
          return [{ type: 'text', text: `No deferred Standard tools matched "${out?.query ?? ''}".` }]
        }
        return [
          {
            type: 'text',
            text: out.tools.map((t) => `- ${t.name}: ${t.description}`).join('\n'),
          },
        ]
      },
    },
    async execute(args, exec) {
      const q = String(args?.query ?? '').trim().toLowerCase()
      const scope = exec?.agent?.scope?.key
      const list = typeof ctx.tools.getAll === 'function' ? ctx.tools.getAll(scope) : []
      const matchedNames = []
      const matches = list
        .filter((t) => t.deferLoading === true || isDeferredInMode('standard', t.name, { onlyKnownBuiltins: true }))
        .filter((t) => !q || t.name.toLowerCase().includes(q) || String(t.description ?? '').toLowerCase().includes(q))
        .map((t) => {
          matchedNames.push(t.name)
          return {
            name: t.name,
            description: (t.description ?? '').split('\n')[0].slice(0, 200),
          }
        })
      if (matchedNames.length > 0) {
        markStandardToolsActivated(exec?.agent?.id, matchedNames)
      }
      return { query: q, tools: matches }
    },
  })

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try { disposeTool?.() } catch { /* ignore */ }
    })
  }
}
