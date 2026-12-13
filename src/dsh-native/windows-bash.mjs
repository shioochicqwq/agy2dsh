import { statSync } from 'node:fs'
import { win32 as path } from 'node:path'
import { importHostModule } from '../node-runtime.mjs'

// Only these launch hints need to cross AGY's environment filter. Never copy
// the host environment into the on-disk MCP configuration.
export function windowsBashEnv() {
  const entry = process.env.DSH_INSTALL_DIR ? path.join(process.env.DSH_INSTALL_DIR, 'package.json') : process.argv[1]
  return Object.entries({
    AGY2DSH_HOST_ENTRY: entry,
    AGY2DSH_BASH: process.env.AGY2DSH_BASH,
    MSYSTEM: process.env.MSYSTEM,
    MSYS2_ROOT: process.env.MSYS2_ROOT,
  }).filter(([, value]) => value).map(([name, value]) => ({ name, value }))
}

export function resolveWindowsBash(env, isFile = p => statSync(p, { throwIfNoEntry: false })?.isFile()) {
  const valid = p => p && /^[a-z]:[\\/]/i.test(p) && /^bash\.exe$/i.test(path.basename(p)) &&
    !/[\\/](system32|windowsapps)[\\/]/i.test(p) && isFile(p)
  if (env.AGY2DSH_BASH) {
    if (valid(env.AGY2DSH_BASH)) return env.AGY2DSH_BASH
    throw new Error('AGY2DSH_BASH must point to an installed Windows bash.exe (absolute path)')
  }
  if (valid(env.SHELL)) return env.SHELL
  const candidates = []
  if (env.MSYS2_ROOT) candidates.push(path.join(env.MSYS2_ROOT, 'usr/bin/bash.exe'))
  for (const item of (env.PATH ?? '').split(';')) {
    const dir = path.normalize(item.trim().replace(/^"(.*)"$/, '$1'))
    if (!path.isAbsolute(dir)) continue
    candidates.push(path.join(dir, 'bash.exe'))
    if (/[\\/](ucrt64|mingw64)[\\/]bin\\?$/i.test(dir)) candidates.push(path.join(dir, '../../usr/bin/bash.exe'))
    if (/\\cmd\\?$/i.test(dir)) candidates.push(path.join(dir, '../bin/bash.exe'))
  }
  if (env.SystemDrive) candidates.push(path.join(env.SystemDrive + '\\', 'msys64/usr/bin/bash.exe'))
  if (env.ProgramFiles) candidates.push(path.join(env.ProgramFiles, 'Git/bin/bash.exe'))
  if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'Programs/Git/bin/bash.exe'))
  const bash = candidates.find(valid)
  if (!bash) throw new Error('Windows Bash unavailable. Configure MSYS2 or Git Bash on PATH or set AGY2DSH_BASH to an absolute bash.exe path.')
  return bash
}

// The stdio helper has no host Context. Compose the installed DSH providers
// here, retaining their deadlines, Job Objects, output limits and ACL runner.
export async function openWindowsBash(workspace, mode) {
  if (mode !== 'workspace-write' && mode !== 'danger-full-access') throw new Error(`Windows Bash blocked in ${mode} mode`)
  const bash = resolveWindowsBash(process.env)
  const bin = path.dirname(bash)
  const env = { PATH: `${bin};${process.env.PATH ?? ''}` }
  if (/\\usr\\bin$/i.test(bin) && statSync(path.join(bin, '../../ucrt64/bin'), { throwIfNoEntry: false })?.isDirectory()) {
    env.MSYSTEM = process.env.MSYSTEM || 'UCRT64'
    if (env.MSYSTEM === 'UCRT64') env.PATH = `${path.join(bin, '../../ucrt64/bin')};${env.PATH}`
  }
  const load = name => importHostModule(`@deepseek-ai/${name}`, process.env.AGY2DSH_HOST_ENTRY)
  const [{ Context }, { LocalBashExecutor }, subprocess, sandbox, { classifyRunnerFailure }] = await Promise.all([
    load('cordis'), load('dsh-bash-local'), load('dsh-subprocess-local'), load('dsh-sandbox-local'), load('dsh-sandbox'),
  ])
  // The stock executor uses bare 'bash'. Supply an absolute argv so Windows
  // cannot pick a workspace executable or the System32 WSL launcher instead.
  class WindowsBash extends LocalBashExecutor {
    static inject = ['subprocess', 'sandbox']
    async execute(spec) {
      const argv = [bash, '-c', spec.command]
      if (mode === 'danger-full-access') return this.executeArgv(spec, argv)
      let confined
      const execution = await this.executeArgv(spec, async signal => {
        confined = await this.ctx.sandbox.confine(argv, { mode, workspaceRoot: workspace }, signal)
        return confined.argv
      })
      // Forward DSH's diagnostics. MSYS can also fail during DLL startup
      // (STATUS_DLL_INIT_FAILED), before Bash gets to run the command.
      const result = execution.result.bind(execution)
      execution.result = async () => {
        const run = await result()
        if (confined && !run.aborted && !run.timedOut && (run.exitCode === 0xc0000142 ||
            classifyRunnerFailure(run.exitCode, run.stderr.text, confined.runnerFailureRules))) {
          throw new Error(`Windows Bash unavailable under ${mode} (exit_code=${run.exitCode}). No unrestricted retry.\n${run.stderr.text}`)
        }
        return run
      }
      return execution
    }
  }
  const ctx = new Context()
  try {
    await ctx.plugin(subprocess.default)
    await ctx.plugin(sandbox.default)
    await ctx.plugin(WindowsBash)
    return {
      execute: request => ctx.shell.execute(ctx.shell.resolve({ ...request, workdir: workspace, env })),
      close: () => ctx.fiber.dispose(),
    }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}
