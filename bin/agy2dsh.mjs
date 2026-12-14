#!/usr/bin/env node
/**
 * Practical CLI helper for agy2dsh (wraps real DSH 0.3.0-rc.2 commands,
 * official `agy` binary inspection/managed installation, native Google OAuth
 * status/login, and orthogonal profile configuration snippets).
 */
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { resolveBwrap } from '../src/acp/agy-sandbox.mjs'
import {
  defaultManagedBinDir,
  findOnPath,
  inspectAgyBinary,
  updateAgyBinary,
} from '../src/acp/agy-binary.mjs'
import {
  inspectAgyAuth,
  logoutAgy,
  runNativeAgyLogin,
} from '../src/acp/agy-auth.mjs'
import {
  DEFAULT_CONFIG,
  DSH_PINNED_VERSION,
  normalizeConfig,
  resolveEffectiveSessionPolicy,
} from '../src/config.mjs'
import { HARNESS_GROUPS, parsePresetId } from '../src/harness-groups.mjs'
import { UPSTREAM_DSH_GO } from '../src/dsh-plugin/remote-compat.mjs'
import { AGY2DSH_VERSION } from '../src/version.mjs'

function runVersion(bin) {
  try {
    const resolved = findOnPath(bin) ?? bin
    // Windows npm installs a .cmd shim. Use the pinned package's Node entry
    // directly, keeping paths with spaces out of command-shell parsing.
    const shim = process.platform === 'win32' && /\.cmd$/i.test(resolved)
    const entry = shim ? join(dirname(resolved), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js') : resolved
    return execFileSync(shim ? process.execPath : entry, shim ? [entry, '--version'] : ['--version'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
    }).trim()
  } catch {
    return null
  }
}

function parseFlags(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      out[key] = next
      i++
    } else {
      out[key] = true
    }
  }
  return out
}

function cmdGroups() {
  for (const g of HARNESS_GROUPS) {
    console.log(`\n[${g.id}] ${g.name}`)
    console.log(`  ${g.description}`)
    for (const p of g.presets) {
      console.log(`  - ${p.presetId}  (${p.name})`)
    }
  }
  console.log('\n[third-party / stock DSH presets]')
  console.log('  Any installed DSH preset can select an `antigravity-acp` model directly')
  console.log('  and run on stock DSH ReactLoopAgent with full third-party tool/compactor support.')
}

async function cmdCheck(flags) {
  const dshBin = flags['dsh-bin'] || 'dsh'
  const dshVer = runVersion(dshBin)
  const agy = await inspectAgyBinary({ executable: flags['agy-bin'] || DEFAULT_CONFIG.acp.executable })
  const auth = await inspectAgyAuth({ geminiDir: flags['gemini-dir'] })
  const bwrap = resolveBwrap()
  const ncPath = findOnPath('nc')
  const report = {
    pinnedDshVersion: DSH_PINNED_VERSION,
    platform: process.platform,
    arch: process.arch,
    detectedDshBin: dshBin,
    detectedDshVersion: dshVer,
    dshVersionExactMatch: dshVer === DSH_PINNED_VERSION,
    agyBinary: agy,
    agyAuth: auth,
    ncAvailableForBridge: Boolean(ncPath),
    ncRequiredFor: 'Eager tools in dual mode (explicit, AGY < 1.5.26 or unknown version)',
    ncPath: ncPath || null,
    bwrapAvailable: Boolean(bwrap),
    bwrapPath: bwrap || null,
    externalSandboxSupported: process.platform === 'linux',
    remoteUpstream: UPSTREAM_DSH_GO.repo,
    remoteVerifiedRelease: UPSTREAM_DSH_GO.verifiedRelease,
  }
  console.log(JSON.stringify(report, null, 2))
  if (!report.dshVersionExactMatch) {
    console.error(`\nNOTE: agy2dsh is pinned to DSH ${DSH_PINNED_VERSION}; detected "${dshVer ?? 'not found'}".`)
  }
  if (!agy.found) {
    console.error('\nNOTE: Official `agy` binary not found. Run `agy2dsh install-agy` or set `AGY_BIN`.')
  }
  if (auth.status !== 'authenticated') {
    console.error(`\nNOTE: ${auth.guidance || 'Antigravity CLI is not signed in. Run `agy acp --login`.'}`)
  }
}

async function cmdInstallAgy(flags) {
  const dir = flags.dir || defaultManagedBinDir()
  const force = flags.force === true
  const res = await updateAgyBinary(dir, { force })
  console.log(JSON.stringify(res, null, 2))
}

async function cmdAuth(subAction, flags) {
  const geminiDir = flags['gemini-dir']
  const executable = flags['agy-bin']
  if (!subAction || subAction === 'status') {
    const status = await inspectAgyAuth({ geminiDir })
    console.log(JSON.stringify(status, null, 2))
    return
  }
  if (subAction === 'login') {
    await runNativeAgyLogin({ executable, geminiDir })
    const status = await inspectAgyAuth({ geminiDir })
    console.log(JSON.stringify(status, null, 2))
    return
  }
  if (subAction === 'logout') {
    await logoutAgy({ executable, geminiDir })
    console.log(JSON.stringify({ ok: true, status: 'logged-out' }, null, 2))
    return
  }
  console.error(`Unknown auth subcommand "${subAction}" (valid: status, login, logout)`)
  process.exitCode = 1
}

function cmdPatchSnippet(flags) {
  const preset = parsePresetId(flags.preset || 'agy-native')
  const permissionPreset = flags.permission || 'workspace-write'
  const sandboxEnabled = flags.sandbox === true || flags.sandbox === 'true'
  const summarizationProvider = flags['summary-provider'] || ''
  const summarizationModel = flags['summary-model'] || ''
  const executable = flags['agy-bin'] || DEFAULT_CONFIG.acp.executable
  const autoInstall = flags['auto-install'] === true || flags['auto-install'] === 'true'

  const cfg = normalizeConfig({
    defaultPreset: preset.presetId,
    acp: { executable, autoInstall },
    permission: { defaultPreset: permissionPreset, sandbox: { enabled: sandboxEnabled } },
    compactor: { summarizationProvider, summarizationModel },
  })


  console.log(`# Append to ~/.dsh/profiles/web/cordis.patch.yml (after installing agy2dsh)`)
  console.log(`- id: agy2dsh
  config:
    defaultPreset: ${cfg.defaultPreset}
    acp:${cfg.acp.executable ? `\n      executable: ${JSON.stringify(cfg.acp.executable)}` : ''}
      autoInstall: ${cfg.acp.autoInstall}
    permission:
      defaultPreset: ${cfg.permission.defaultPreset}
      sandbox:
        enabled: ${cfg.permission.sandbox.enabled}
    compactor:
      summarizationProvider: ${JSON.stringify(cfg.compactor.summarizationProvider)}
      summarizationModel: ${JSON.stringify(cfg.compactor.summarizationModel)}
`)
}

function cmdRemoteGuide() {
  console.log(`Upstream dsh-Go Remote Compatibility (${UPSTREAM_DSH_GO.repo} ${UPSTREAM_DSH_GO.verifiedRelease})
No custom protocol is required. DSH 0.3.0-rc.2 serves the catalog as models/catalog;
update any client that still calls session/modelCatalog:

Option A — SSH Tunnel to dsh web:
  1. Start DSH Web on this host:
       dsh web --host 127.0.0.1 --port 3080
  2. In unmodified dsh-Go: Settings -> Remote Hosts -> Add SSH Host pointing to this host & port 3080.

Option B — DSH Remote (Noise_IK E2EE Relay / WebRTC via ds-harness-remote):
  1. Install the upstream host plugin into the same DSH profile:
       dsh plugin --profile web add ds-harness-remote
  2. Sign in on host & in unmodified dsh-Go (Settings -> Remote Hosts -> DSH Remote), verify host fingerprint, and connect.
`)
}

function cmdHelp() {
  console.log(`agy2dsh v${AGY2DSH_VERSION} (pinned to DSH ${DSH_PINNED_VERSION})

Usage:
  agy2dsh groups                        List the 3 Harness Groups, 6 selectable presets, and third-party preset support
  agy2dsh check [--dsh-bin ...]         Check DSH 0.3.0-rc.2 pin, agy CLI, Google auth status, nc, and bubblewrap
  agy2dsh install-agy [--dir ...]       Install official SHA-512-verified agy binary into isolated managed directory
  agy2dsh auth status|login|logout      Inspect native AGY auth metadata or launch official \`agy acp --login\`
  agy2dsh patch-snippet [options]       Print orthogonal cordis.patch.yml override snippet
      --preset <id>                       agy-native | standard | ptc | minimal | cordis | agy-optimized-preview
      --permission <mode>                 workspace-write | danger-full-access | read-only
      --sandbox                           Enable optional bubblewrap OS confinement
      --summary-provider <id>             DSH summary provider for AGY product presets
      --summary-model <id>                DSH summary model for AGY product presets
      --agy-bin <path>                    Explicit path to official agy binary
      --auto-install                      Opt into automatic managed agy install if absent
  agy2dsh remote-guide                  Print unmodified ccch1mneyyy/dsh-Go connection steps
`)
}

const [sub, second, ...rest] = process.argv.slice(2)
const flags = parseFlags(sub === 'auth' && second && !second.startsWith('--') ? rest : [second, ...rest].filter(Boolean))
if (sub === 'groups') cmdGroups()
else if (sub === 'check') await cmdCheck(flags)
else if (sub === 'install-agy') await cmdInstallAgy(flags)
else if (sub === 'auth') await cmdAuth(second && !second.startsWith('--') ? second : 'status', flags)
else if (sub === 'patch-snippet') cmdPatchSnippet(flags)
else if (sub === 'remote-guide') cmdRemoteGuide()
else cmdHelp()
