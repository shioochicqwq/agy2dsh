/**
 * Builds AGY CLI agent definitions and ACP MCP server specs.
 *
 *   - AGY Native (`agy-native`): returns null (ZERO --agent, ZERO MCP override,
 *     100% unmodified Antigravity native harness/prompt/tools).
 *   - AGY Optimized (Experimental · Frozen E2, `agy-optimized-e2`):
 *     builds the exact frozen E2 agent definition (`tools: [read_file]`, `mcp_e2_*`),
 *     materialized at `<baseDir>/config/agents/<name>.md` (real `agy 1.5.25` path).
 *   - DSH Native & Third-Party Presets: run on stock DSH `ReactLoopAgent` via
 *     `agy2dsh/llm-provider` (`AgyBridgeHost` + `--ide-mcp-port` dynamic bridge),
 *     so they inherit DSH's live resolved system prompt and ToolRegistry directly!
 *     Legacy helpers (`DSH_NATIVE_TOOL_ROSTERS`, `buildDshNativePrompt`, etc.)
 *     are retained for backwards compatibility and standalone tests.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDshNativeMode, parsePresetId } from '../harness-groups.mjs'
import { stripDshHarnessIdentity } from './prompt-compat.mjs'
import { buildMcpToolEagerness } from './progressive-tools.mjs'
import {
  FROZEN_E2_AGENT_NAME,
  FROZEN_E2_MCP_SERVER,
  FROZEN_E2_MCP_TOOLS,
  renderFrozenE2AgentMarkdown,
} from '../e2/frozen-e2.mjs'

import { OPTIMIZED_AGENT_NAME, renderOptimizedAgentMarkdown } from './optimized-preview.mjs'
import { nodeRuntimeEnv } from '../node-runtime.mjs'
import { windowsPwshEnv } from './windows-pwsh.mjs'
import { resolveHostShell, withShellTool } from './host-shell.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const MCP_HOST_SCRIPT = join(HERE, 'mcp-host.mjs')

/** Reference tool rosters matching upstream DSH 0.3.0-rc.2 presets/*.patch.yml */
export const DSH_NATIVE_TOOL_ROSTERS = Object.freeze({
  standard: Object.freeze([
    'read', 'edit', 'write', 'read_image',
    'bash', 'job_list', 'job_output', 'job_kill',
    'glob', 'grep', 'discover_tools',
    'subagent', 'subagent_fork', 'send_message', 'wait_agent', 'list_agents',
    'workflow', 'schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete',
    'goal_create', 'goal_update', 'todo_write', 'web_search', 'web_fetch',
    'cordis_inspect', 'present', 'document_read', 'plugin_manager', 'skill',
    'ask_user_question', 'exit_plan_mode',
  ]),
  ptc: Object.freeze([
    'run_code', 'read', 'edit', 'write', 'read_image',
    'bash', 'job_list', 'job_output', 'job_kill', 'glob', 'grep',
    'subagent', 'subagent_fork', 'todo_write', 'web_search', 'web_fetch',
    'schedule_create', 'schedule_list', 'goal_create', 'present', 'document_read',
    'plugin_manager', 'skill', 'ask_user_question', 'exit_plan_mode',
  ]),
  minimal: Object.freeze([
    'persistent_bash', 'read_image',
  ]),
  cordis: Object.freeze([
    'read', 'edit', 'write', 'read_image',
    'bash', 'job_list', 'job_output', 'job_kill', 'glob', 'grep',
    'subagent', 'subagent_fork', 'workflow', 'todo_write', 'web_search', 'web_fetch',
    'cordis_inspect', 'schedule_create', 'schedule_list', 'goal_create',
    'present', 'plugin_manager', 'plugin_market', 'skill', 'ask_user_question', 'exit_plan_mode',
  ]),
})

export function buildDshNativePrompt(modeId, { model = 'current', rawSystemPrompt } = {}) {
  const mode = getDshNativeMode(modeId)
  if (!mode) throw new Error(`agy2dsh: unknown DSH Native mode "${modeId}"`)
  if (typeof rawSystemPrompt === 'string' && rawSystemPrompt.length > 0) {
    return stripDshHarnessIdentity(rawSystemPrompt)
  }
  const interpolated = mode.personaPrefix.replace(/\{\{model\}\}/g, model)
  return stripDshHarnessIdentity(interpolated)
}

export function renderDshNativeAgentMarkdown(modeId, { model = 'current', rawSystemPrompt } = {}) {
  const mode = getDshNativeMode(modeId)
  if (!mode) throw new Error(`agy2dsh: unknown DSH Native mode "${modeId}"`)
  const agentName = `agy2dsh-dsh-${mode.id}`
  const { text: promptBody } = buildDshNativePrompt(modeId, { model, rawSystemPrompt })
  return {
    agentName,
    promptBody,
    markdown: [
      '---',
      `name: ${agentName}`,
      `description: ${mode.description}`,
      'mainAgent: true',
      'subagent: false',
      'excludeDefaultComponents: true',
      'tools: []',
      '---',
      '',
      promptBody,
      '',
    ].join('\n'),
  }
}

export function resolveHarnessAcpOverlay(presetId, {
  cwd,
  dshHome,
  permissionPreset = 'workspace-write',
  model = 'current',
  nodeBin = process.execPath,
  rawSystemPrompt,
  optimizedIdentity = '',
  shell = resolveHostShell(),
} = {}) {
  const preset = parsePresetId(presetId)
  if (preset.group === 'agy-native') {
    return null
  }

  if (preset.group === 'agy-optimized') {
    const serverName = FROZEN_E2_MCP_SERVER
    // The preview arm follows the host shell; the frozen E2 arm keeps its
    // original bash-only condition and roster on every platform.
    const mode = preset.frozenArm ? 'e2' : 'optimized'
    const tools = [...(mode === 'optimized' ? withShellTool(FROZEN_E2_MCP_TOOLS, shell.dialect) : FROZEN_E2_MCP_TOOLS)]
    return {
      presetId: preset.presetId,
      group: preset.group,
      experimental: true,
      agentName: preset.frozenArm ? FROZEN_E2_AGENT_NAME : OPTIMIZED_AGENT_NAME + (optimizedIdentity ? '-gemini' : ''),
      agentMarkdown: preset.frozenArm
        ? renderFrozenE2AgentMarkdown()
        : renderOptimizedAgentMarkdown(optimizedIdentity, { shell: shell.dialect }),
      mcpServerName: serverName,
      mcpTools: tools,
      mcpToolEagerness: Object.fromEntries(tools.map((t) => [t, { eager: true }])),
      acpMcpServers: [
        {
          name: serverName,
          command: nodeBin,
          args: [MCP_HOST_SCRIPT, '--mode', mode, '--workspace', cwd],
          env: [
            ...nodeRuntimeEnv(),
            ...(mode === 'optimized' && shell.dialect === 'pwsh' ? windowsPwshEnv(shell) : []),
            { name: 'AGY2DSH_MODE', value: mode },
            { name: 'AGY2DSH_WORKSPACE', value: cwd },
            { name: 'DSH_PERMISSION_MODE', value: permissionPreset },
            ...(dshHome ? [{ name: 'DSH_HOME', value: dshHome }] : []),
          ],
        },
      ],
    }
  }

  const modeId = preset.dshNativeMode
  const rendered = renderDshNativeAgentMarkdown(modeId, { model, rawSystemPrompt })
  const serverName = `dsh_${modeId}`
  const tools = [...DSH_NATIVE_TOOL_ROSTERS[modeId]]
  const eagerness = buildMcpToolEagerness(modeId, tools)
  return {
    presetId: preset.presetId,
    group: preset.group,
    dshNativeMode: modeId,
    experimental: false,
    agentName: rendered.agentName,
    agentMarkdown: rendered.markdown,
    promptBody: rendered.promptBody,
    mcpServerName: serverName,
    mcpTools: tools,
    mcpToolEagerness: eagerness,
    acpMcpServers: [
      {
        name: serverName,
        command: nodeBin,
        args: [MCP_HOST_SCRIPT, '--mode', `dsh-${modeId}`, '--workspace', cwd],
        env: [
          ...nodeRuntimeEnv(),
          { name: 'AGY2DSH_MODE', value: `dsh-${modeId}` },
          { name: 'AGY2DSH_WORKSPACE', value: cwd },
          { name: 'DSH_PERMISSION_MODE', value: permissionPreset },
          ...(dshHome ? [{ name: 'DSH_HOME', value: dshHome }] : []),
        ],
      },
    ],
  }
}

/**
 * Materialize an agent markdown at `<baseDir>/config/agents/<agentName>.md`
 * (matching real `agy 1.5.25` agent discovery).
 */
export function materializeAgentBundle(overlay, { baseDir, sessionMcp = false }) {
  if (!overlay) return null
  const agentsDir = join(baseDir, 'config', 'agents')
  const agentFile = join(agentsDir, `${overlay.agentName}.md`)
  // ACP already receives the workspace-scoped server in session/new. Publishing
  // it globally would also expose this workspace's tools to other presets.
  if (sessionMcp) {
    mkdirSync(agentsDir, { recursive: true })
    writeFileSync(agentFile, overlay.agentMarkdown, 'utf8')
    return { agentFile }
  }
  const mcpConfigFile = join(baseDir, 'mcp_config.json')
  let existing = { mcpServers: {} }
  try {
    existing = JSON.parse(readFileSync(mcpConfigFile, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('AGY mcp_config.json is not valid JSON; refusing to overwrite it', { cause: error })
    if (error?.code !== 'ENOENT') throw error
  }
  if (!existing || typeof existing !== 'object' || Array.isArray(existing) ||
      (existing.mcpServers !== undefined && (typeof existing.mcpServers !== 'object' ||
        existing.mcpServers === null || Array.isArray(existing.mcpServers)))) {
    throw new Error('AGY mcp_config.json has an unsupported shape; refusing to overwrite it')
  }
  const mcpConfig = {
    ...existing,
    mcpServers: {
      ...existing.mcpServers,
      [overlay.mcpServerName]: {
        command: overlay.acpMcpServers[0].command,
        args: overlay.acpMcpServers[0].args,
        cwd: overlay.acpMcpServers[0].env.find((e) => e.name === 'AGY2DSH_WORKSPACE')?.value ?? process.cwd(),
        env: Object.fromEntries(overlay.acpMcpServers[0].env.map((e) => [e.name, e.value])),
        enabledTools: overlay.mcpTools,
        tools: overlay.mcpToolEagerness,
      },
    },
  }
  mkdirSync(agentsDir, { recursive: true })
  writeFileSync(agentFile, overlay.agentMarkdown, 'utf8')
  writeFileSync(mcpConfigFile, JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8')
  return { agentFile, mcpConfigFile }
}
