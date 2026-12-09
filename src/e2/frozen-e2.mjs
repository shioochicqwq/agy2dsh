/**
 * AGY Optimized (Experimental) — Frozen E2 placeholder.
 *
 * Strictly frozen to the existing E2 arm from the local experiment archive
 * (`agy-e2e3-1525/runtime/e2-host.yml`, `arm-bridge.mjs`, `run-trial.mjs`):
 *   - Native AGY Read (`read_file` via `tools: [read_file]`)
 *   - Pi Edit (`edits[]` via vendored earendil-works/pi matching core + atomic write)
 *   - DSH Write (`@deepseek-ai/dsh-tool-fs` with `edit: false, applyPatch: false`)
 *   - DSH Bash + Job (`@deepseek-ai/dsh-tool-bash`, `@deepseek-ai/dsh-tool-jobs`)
 *
 * Explicitly Experimental:
 *   - Does NOT swap to E4 (`exec_command` / `write_stdin`) or redesign E2.
 *   - Does NOT claim superiority over AGY Native.
 */

export const FROZEN_E2_ID = 'agy-optimized-e2'
export const FROZEN_E2_AGENT_NAME = 'agy2dsh-e2'
export const FROZEN_E2_MCP_SERVER = 'e2'
export const FROZEN_E2_EXPERIMENTAL = true

export const FROZEN_E2_NATIVE_TOOLS = Object.freeze(['read_file'])
export const FROZEN_E2_MCP_TOOLS = Object.freeze([
  'edit',
  'write',
  'bash',
  'job_list',
  'job_output',
  'job_kill',
])

/** Verbatim frozen E2 agent prompt body from the local experiment archive (run-trial.mjs) */
export const FROZEN_E2_PROMPT_BODY = [
  '# E2 arm (Experimental · Frozen Placeholder)',
  '',
  'Native read (`read_file`) is provided by AGY. Everything else comes from the `e2` MCP server',
  '(`mcp_e2_*`): `mcp_e2_edit` (Pi edit: path + edits[] with oldText/newText per entry), `mcp_e2_write` (DSH write),',
  '`mcp_e2_bash` (DSH bash; a `description` argument is required), and `mcp_e2_job_list` /',
  '`mcp_e2_job_output` / `mcp_e2_job_kill` for background jobs.',
  '',
  '## Guidelines',
  '- Read files with `read_file`; do not re-read a file you just edited unless something else changed it.',
  '- Prefer `mcp_e2_edit` (`path` + `edits[]`) for surgical edits; use `mcp_e2_write` for new files.',
  '- Run one verification command with `mcp_e2_bash` after editing; use the job tools for long commands.',
  '- Stop retrying a deterministic environment error; report the blocker instead.',
].join('\n')

export function renderFrozenE2AgentMarkdown() {
  return [
    '---',
    `name: ${FROZEN_E2_AGENT_NAME}`,
    'description: Experimental frozen E2 placeholder (native AGY read_file + Pi edit + DSH write + DSH bash/jobs). Not E4; no superiority claimed over AGY Native.',
    'mainAgent: true',
    'subagent: false',
    'excludeDefaultComponents: true',
    `tools: [${FROZEN_E2_NATIVE_TOOLS.join(', ')}]`,
    '---',
    '',
    FROZEN_E2_PROMPT_BODY,
    '',
  ].join('\n')
}
