/**
 * The host's own shell selection.
 *
 * DSH chooses the shell by composition: the stock presets mount
 * `@deepseek-ai/dsh-bash-sandbox` on POSIX and `dsh-pwsh-sandbox` on Windows,
 * and the matching `dsh-tool-bash` / `dsh-tool-pwsh` row. The only public
 * runtime fact about that choice is `ctx.shell.program`
 * (`{ dialect, executable }`, documented on the `ShellExecutor` seam).
 *
 * Read it here once and pass the result everywhere AGY needs a shell. The
 * platform fallback exists only for standalone callers that have no host
 * context (tests, direct library use); it is not a second selection policy.
 */
export const SHELL_DIALECTS = Object.freeze(['bash', 'pwsh'])

function validProgram(program) {
  if (!program || !SHELL_DIALECTS.includes(program.dialect)) return undefined
  const executable = typeof program.executable === 'string' && program.executable.length > 0
    ? program.executable
    : undefined
  return { dialect: program.dialect, executable }
}

export function resolveHostShell(ctx) {
  const host = validProgram(ctx?.get?.('shell')?.program)
  if (host) return { ...host, source: 'host' }
  return {
    dialect: process.platform === 'win32' ? 'pwsh' : 'bash',
    executable: undefined,
    source: 'platform-fallback',
  }
}

/** Model-facing name of the shell tool for a dialect. */
export function shellToolName(dialect) {
  return dialect === 'pwsh' ? 'pwsh' : 'bash'
}

/** Replace the shell row of a tool roster with the host dialect's tool name. */
export function withShellTool(tools, dialect) {
  const name = shellToolName(dialect)
  return tools.map((tool) => (tool === 'bash' || tool === 'pwsh' ? name : tool))
}
