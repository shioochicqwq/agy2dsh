/**
 * Loopback NDJSON MCP TCP server for AGY's official `--ide-mcp-port` eager bridge
 * AND ACP `session/new` / `session/load` stdio `dsh-deferred` lazy MCP bridge.
 *
 * Adapted from Oh My Pi (`can1357/oh-my-pi` @ 0ccf0de6d7a5766a464e1987cb825b541eb26795,
 * `packages/ai/src/providers/antigravity-cli/mcp-bridge.ts`, MIT) using pure Node `node:net`,
 * extended for AGY 1.5.25 native progressive disclosure & dynamic tool refresh:
 *
 *   - Advertises `capabilities.tools.listChanged = true` and supports live
 *     `updateTools(nextTools)` pushing `notifications/tools/list_changed` and
 *     awaiting AGY's `tools/list` re-fetch on the SAME ACP PID (zero restart).
 *   - Optionally exposes `resources/list` + `resources/read` (`mcp-schema://<server>/<tool>.json`)
 *     for lazy MCP servers so the model can fetch full parameter schemas on demand
 *     via AGY's native `read_resource` tool without requiring `read_file` or disk access.
 *   - Parks `tools/call` on `onCall` until the DSH host executes the tool through
 *     DSH's own `ToolRegistry` / approval / permission pipeline and returns the result.
 */
import net from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { AGY2DSH_VERSION } from '../version.mjs'
import { stableStringify } from './reconcile.mjs'

const PROTOCOL_VERSION = '2025-06-18'
const MAX_FRAME_BYTES = 32 * 1024 * 1024
const DEFAULT_REFRESH_TIMEOUT_MS = 5_000

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function buildToolCatalog(tools) {
  const list = Array.isArray(tools) ? [...tools] : []
  const byName = new Map(list.map((t) => [t.name, t]))
  if (byName.size !== list.length) {
    throw new Error('Duplicate Antigravity CLI bridge tool name')
  }
  return { list, byName }
}

export function mcpSchemaResourceUri(serverName, toolName) {
  return `mcp-schema://${serverName}/${encodeURIComponent(toolName)}.json`
}

export class McpBridge {
  #server
  #sockets = new Set()
  #closed = false
  #port = 0
  #tools = []
  #byName = new Map()
  #serverName
  #exposeResources
  #allowMultipleConnections
  #listCalls = 0
  #listWaiters = new Set()

  /**
   * Create a loopback MCP TCP server. Call `await bridge.listen()` before reading `bridge.port`.
   * @param {Array<{name: string, description: string, inputSchema: Record<string, unknown>}>} tools
   * @param {(name: string, args: unknown, conversationId: string | undefined) => Promise<{content: Array<any>, isError?: boolean}>} onCall
   * @param {() => void} [onDisconnect]
   * @param {{ serverName?: string, exposeResources?: boolean, allowMultipleConnections?: boolean }} [options]
   */
  constructor(tools, onCall, onDisconnect, options = {}) {
    const catalog = buildToolCatalog(tools)
    this.#tools = catalog.list
    this.#byName = catalog.byName
    this.#serverName = typeof options.serverName === 'string' && options.serverName.trim()
      ? options.serverName.trim()
      : 'agy2dsh-tools'
    this.#exposeResources = options.exposeResources === true
    this.#allowMultipleConnections = options.allowMultipleConnections === true

    this.#server = net.createServer((socket) => {
      if (this.#closed || (!this.#allowMultipleConnections && this.#sockets.size > 0)) {
        socket.destroy()
        return
      }
      const state = {
        buffer: '',
        decoder: new StringDecoder('utf8'),
        closed: false,
        requests: new Set(),
        endedResolve: null,
        endedPromise: null,
      }
      state.endedPromise = new Promise((resolve) => {
        state.endedResolve = resolve
      })
      this.#sockets.add(socket)

      const finish = () => {
        if (state.closed) return
        state.closed = true
        state.endedResolve()
        const owned = this.#sockets.delete(socket)
        if (owned && !this.#closed && this.#sockets.size === 0) {
          for (const waiter of [...this.#listWaiters]) {
            waiter.done(false)
          }
          try {
            onDisconnect?.()
          } catch {
            /* isolate */
          }
        }
      }

      socket.on('data', (chunk) => {
        if (state.closed) return
        state.buffer += state.decoder.write(chunk)
        if (state.buffer.length > MAX_FRAME_BYTES) {
          socket.destroy()
          return
        }
        let nl
        while ((nl = state.buffer.indexOf('\n')) >= 0) {
          const line = state.buffer.slice(0, nl).trim()
          state.buffer = state.buffer.slice(nl + 1)
          if (line) this.#handleLine(socket, state, line, onCall)
        }
      })
      socket.on('close', finish)
      socket.on('error', () => socket.destroy())
    })
  }

  get port() {
    return this.#port
  }

  get serverName() {
    return this.#serverName
  }

  get connected() {
    return !this.#closed && this.#sockets.size > 0
  }

  get listCalls() {
    return this.#listCalls
  }

  get tools() {
    return this.#tools
  }

  async listen() {
    if (this.#port) return this.#port
    await new Promise((resolve, reject) => {
      this.#server.once('error', reject)
      this.#server.listen(0, '127.0.0.1', () => {
        this.#server.off('error', reject)
        const addr = this.#server.address()
        this.#port = typeof addr === 'object' && addr ? addr.port : 0
        resolve()
      })
    })
    return this.#port
  }

  /**
   * Update the advertised tool catalog in place and push MCP
   * `notifications/tools/list_changed` (plus `notifications/resources/list_changed`
   * when exposing schema resources) over active socket(s).
   *
   * Resolves `{ refreshed: true, listCalls }` once AGY re-fetches `tools/list`,
   * or `{ refreshed: false }` if no client is connected or the refresh times out.
   */
  async updateTools(nextTools, { waitForRefreshMs = DEFAULT_REFRESH_TIMEOUT_MS } = {}) {
    const prevSnapshot = stableStringify(this.#tools)
    const catalog = buildToolCatalog(nextTools)
    const nextSnapshot = stableStringify(catalog.list)
    this.#tools = catalog.list
    this.#byName = catalog.byName

    if (this.#closed || this.#sockets.size === 0) {
      return { refreshed: false, listCalls: this.#listCalls }
    }
    if (prevSnapshot === nextSnapshot) {
      return { refreshed: true, unchanged: true, listCalls: this.#listCalls }
    }

    const waitPromise = waitForRefreshMs > 0
      ? new Promise((resolve) => {
          const waiter = {
            done: (refreshed) => {
              clearTimeout(timer)
              this.#listWaiters.delete(waiter)
              resolve({ refreshed, listCalls: this.#listCalls })
            },
          }
          const timer = setTimeout(() => waiter.done(false), waitForRefreshMs)
          if (typeof timer.unref === 'function') timer.unref()
          this.#listWaiters.add(waiter)
        })
      : Promise.resolve({ refreshed: true, listCalls: this.#listCalls })

    const toolsChangedFrame = `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n`
    const resourcesChangedFrame = this.#exposeResources
      ? `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' })}\n`
      : null

    let sent = 0
    for (const socket of this.#sockets) {
      if (socket.destroyed) continue
      try {
        socket.write(toolsChangedFrame)
        if (resourcesChangedFrame) socket.write(resourcesChangedFrame)
        sent += 1
      } catch {
        socket.destroy()
      }
    }
    if (sent === 0) {
      for (const waiter of [...this.#listWaiters]) waiter.done(false)
      return { refreshed: false, listCalls: this.#listCalls }
    }
    return await waitPromise
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    for (const waiter of [...this.#listWaiters]) {
      waiter.done(false)
    }
    for (const socket of this.#sockets) {
      socket.destroy()
    }
    this.#sockets.clear()
    try {
      this.#server.close()
    } catch {
      /* ignore */
    }
  }

  #handleLine(socket, state, line, onCall) {
    let request
    try {
      request = JSON.parse(line)
    } catch {
      return
    }
    if (!isRecord(request) || request.jsonrpc !== '2.0') return
    const id = request.id
    if (typeof id !== 'string' && !(typeof id === 'number' && Number.isSafeInteger(id))) return

    const reply = (body) => {
      if (state.closed || socket.destroyed) return
      try {
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`)
      } catch {
        socket.destroy()
      }
    }

    const params = isRecord(request.params) ? request.params : {}
    switch (request.method) {
      case 'server/discover':
        reply({ result: {} })
        return
      case 'initialize':
        reply({
          result: {
            protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: true },
              ...(this.#exposeResources ? { resources: { listChanged: true } } : {}),
            },
            serverInfo: { name: this.#serverName, version: AGY2DSH_VERSION },
          },
        })
        return
      case 'ping':
        reply({ result: {} })
        return
      case 'tools/list': {
        this.#listCalls += 1
        reply({ result: { tools: this.#tools } })
        for (const waiter of [...this.#listWaiters]) {
          waiter.done(true)
        }
        return
      }
      case 'resources/list': {
        if (!this.#exposeResources) {
          reply({ result: { resources: [] } })
          return
        }
        // In unified 1.5.26+ mode, omit eager `alwaysLoad` tools from `resources/list`
        // so the resource catalog stays focused on lazy/deferred tools (while still
        // serving `resources/read` for any registered tool in `#byName`).
        const resourceTools = this.#tools.filter(
          (tool) => tool?._meta?.['antigravity/alwaysLoad'] !== true,
        )
        const resources = resourceTools.map((tool) => ({
          uri: mcpSchemaResourceUri(this.#serverName, tool.name),
          name: `${tool.name}.json`,
          description: (tool.description || '').split('\n')[0].slice(0, 160),
          mimeType: 'application/json',
        }))
        reply({ result: { resources } })
        return
      }
      case 'resources/read': {
        if (!this.#exposeResources) {
          reply({ error: { code: -32601, message: 'Resources not enabled' } })
          return
        }
        const uri = typeof params.uri === 'string' ? params.uri : ''
        const prefix = `mcp-schema://${this.#serverName}/`
        let toolName
        if (uri.startsWith(prefix) && uri.endsWith('.json')) {
          try {
            toolName = decodeURIComponent(uri.slice(prefix.length, -'.json'.length))
          } catch {
            toolName = undefined
          }
        }
        const tool = toolName ? this.#byName.get(toolName) : undefined
        if (!tool) {
          reply({
            error: {
              code: -32602,
              message: `Unknown schema resource: ${uri.slice(0, 160)}`,
            },
          })
          return
        }
        reply({
          result: {
            contents: [
              {
                uri,
                mimeType: 'application/json',
                text: JSON.stringify(
                  {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.inputSchema,
                  },
                  null,
                  2,
                ),
              },
            ],
          },
        })
        return
      }
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : undefined
        const tool = name ? this.#byName.get(name) : undefined
        if (!tool) {
          reply({
            error: { code: -32602, message: name ? `Unknown tool: ${name.slice(0, 128)}` : 'Unknown tool' },
          })
          return
        }
        const args = params.arguments === undefined ? {} : params.arguments
        if (state.requests.has(id)) {
          reply({ error: { code: -32600, message: 'Duplicate request id' } })
          return
        }
        const meta = isRecord(params._meta) ? params._meta : {}
        const conversationId = meta['antigravity.google/conversation_id']
        if (conversationId !== undefined && typeof conversationId !== 'string') {
          reply({ error: { code: -32602, message: 'Invalid conversation id' } })
          return
        }
        state.requests.add(id)
        void Promise.race([
          Promise.resolve().then(() => onCall(tool.name, args, conversationId)),
          state.endedPromise.then(() => undefined),
        ])
          .then(
            (output) => {
              if (output) reply({ result: output })
            },
            () => reply({ result: { content: [{ type: 'text', text: 'Tool transport failed' }], isError: true } }),
          )
          .finally(() => state.requests.delete(id))
        return
      }
      default:
        reply({ error: { code: -32601, message: 'Method not found' } })
    }
  }
}
