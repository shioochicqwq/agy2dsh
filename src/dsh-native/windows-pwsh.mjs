/**
 * Windows PowerShell path for AGY Optimized.
 *
 * Composes the installed DSH providers that back the upstream `pwsh` tool:
 * `dsh-subprocess-local`, `dsh-sandbox-local`, the Session services that
 * `dsh-sandbox-policy` injects, `dsh-sandbox-policy` (deployment mode and
 * workspace root) and `dsh-pwsh-sandbox` itself. The executor resolves
 * PowerShell through `@deepseek-ai/dsh-pwsh-local` (PowerShell 7, a PATH
 * install, then Windows PowerShell 5.1) and applies the same ACL confinement,
 * deadlines, output caps and cancellation as DSH's own shell.
 */
import { join } from 'node:path'
import { importHostModule } from '../node-runtime.mjs'

// Only these launch hints cross AGY's environment filter. The dialect and
// executable are the host's own `ctx.shell.program`; the executor re-resolves
// only when the host did not report one.
function hostEntry() {
  return process.env.AGY2DSH_HOST_ENTRY ??
    (process.env.DSH_INSTALL_DIR ? join(process.env.DSH_INSTALL_DIR, 'package.json') : process.argv[1])
}

export function windowsPwshEnv(shell = {}) {
  const entry = hostEntry()
  return Object.entries({
    AGY2DSH_HOST_ENTRY: entry,
    AGY2DSH_SHELL_DIALECT: shell.dialect,
    AGY2DSH_SHELL_EXECUTABLE: shell.executable,
    AGY2DSH_PWSH: process.env.AGY2DSH_PWSH,
  }).filter(([, value]) => value).map(([name, value]) => ({ name, value }))
}

export async function openWindowsPwsh(workspace, mode, executable = process.env.AGY2DSH_SHELL_EXECUTABLE) {
  if (mode !== 'workspace-write' && mode !== 'danger-full-access') throw new Error(`Windows PowerShell blocked in ${mode} mode`)
  const load = name => importHostModule(`@deepseek-ai/${name}`, hostEntry())
  const [
    { Context }, subprocess, sandbox, sessionStore, sessionData, projections,
    sandboxPolicy, pwshSandbox,
  ] = await Promise.all([
    load('cordis'), load('dsh-subprocess-local'), load('dsh-sandbox-local'),
    load('dsh-session-store'), load('dsh-session-data-persisted'), load('dsh-session-projection'),
    load('dsh-sandbox-policy'), load('dsh-pwsh-sandbox'),
  ])
  const ctx = new Context()
  try {
    await ctx.plugin(subprocess.default)
    await ctx.plugin(sandbox.default)
    await ctx.plugin(sessionStore.SessionStore ?? sessionStore.default)
    await ctx.plugin(sessionData.PersistedSessionDataService)
    await ctx.plugin(projections.SessionProjectionRegistry ?? projections.default)
    await ctx.plugin(sandboxPolicy.SandboxPolicyService, { mode, workspaceRoot: workspace })
    await ctx.plugin(pwshSandbox.SandboxPwshExecutor, {
      cwd: workspace,
      ...(process.env.AGY2DSH_PWSH || executable ? { pwshPath: process.env.AGY2DSH_PWSH || executable } : {}),
    })
    return {
      execute: request => ctx.shell.execute(ctx.shell.resolve({ ...request, workdir: workspace })),
      close: () => ctx.fiber.dispose(),
    }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}
