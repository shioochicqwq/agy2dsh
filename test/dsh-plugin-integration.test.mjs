/**
 * Real @deepseek-ai/dsh@0.3.0-rc.2 integration & dsh-Go client wire
 * protocol smoke test.
 *
 * Uses an isolated temporary DSH_HOME so it NEVER touches the host's live
 * ~/.dsh profiles or running services:
 *   1. Packs agy2dsh (`npm pack`) into a real installable tarball.
 *   2. Installs it via real `dsh plugin --profile web add <tgz>` on 0.3.0-rc.2.
 *   3. Verifies `dsh --profile web --dump-config` loads both harness groups,
 *      upstream canonical IDs, legacy IDs, and `agy2dsh/agent-factory`.
 *   4. Boots real `dsh web` (0.3.0-rc.2) on loopback, performs exact
 *      `ccch1mneyyy/dsh-Go` (`packages/dsh_client`) auth cookie login +
 *      Typert Remote HTTP RPC calls (`session/list`, `session/create`, `models/catalog` across
 *      AGY Native / DSH Native, historical preset recovery, model catalog check).
 *   5. Uninstalls cleanly via real `dsh plugin --profile web remove agy2dsh`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import http from 'node:http'
import { proto } from '../src/acp/protobuf.mjs'
import { ddl as AGY_1528_DDL } from './fixtures/sqlite-seed.mjs'
import {verifyWebSettings} from './fixtures/verify-web-settings.mjs'
import {captureWebSettings} from './fixtures/capture-web-settings.mjs'
import { requestedProductProbe, runProductModelProbe } from './fixtures/product-model-probe.mjs'
import { openFixtureApprovalEvents } from './fixtures/standard-fixture-approvals.mjs'
import { createWebStartupDiagnostics } from './fixtures/web-startup-diagnostics.mjs'
import {
  createStandardFixture, makeStandardProductOverlay, requestedStandardProductProbe, runStandardProductProbe, standardWorkflow,
} from './fixtures/standard-product-probe.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const standardRequested = Boolean(process.env.AGY2DSH_STANDARD_PRODUCT_PROBE)
function earlyPhase(phase) {
  if (standardRequested) console.log(`STD_EARLY=${phase}`)
}
function standardOperation(phase, operation) {
  if (!standardRequested) return operation()
  try {
    return operation()
  } catch (error) {
    const diagnostics = createWebStartupDiagnostics()
    if (typeof error?.message === 'string') diagnostics.observe('stderr', error.message)
    if (typeof error?.stack === 'string') diagnostics.observe('stderr', error.stack)
    if (error?.stdout) diagnostics.observe('stdout', error.stdout)
    if (error?.stderr) diagnostics.observe('stderr', error.stderr)
    const errno = ['ENOENT', 'EACCES', 'EPERM', 'EROFS', 'ETIMEDOUT', 'UV_EINVAL'].includes(error?.code) ? error.code : 'none'
    const status = Number.isInteger(error?.status) ? error.status : 'none'
    throw new Error(`STD_SETUP_FAIL stage=${phase} status=${status} errno=${errno} ${diagnostics.summary(undefined)}`)
  }
}
earlyPhase('node-module-loaded')
const productProbe = standardOperation('product-opt-in', () => requestedProductProbe())
const standardProductProbe = standardOperation('generated-agents-bind', () => requestedStandardProductProbe(process.env, productProbe))
earlyPhase('generated-agents-bind-verified')
const DSH_BIN = [
  process.env.AGY2DSH_DSH_DIR,
  join(homedir(), '.local/lib/dsh-runtimes/0.3.0-rc.2/app'),
  join(homedir(), '.cache/agy2dsh-dsh-0.3.0-rc.2'),
]
  .filter(Boolean)
  .map((dir) => join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
  .find((p) => existsSync(p)) ?? join(homedir(), '.local/lib/dsh-runtimes/0.3.0-rc.2/app/node_modules/@deepseek-ai/dsh/lib/bin.js')

function httpRequest(url, { method = 'GET', headers = {}, body, timeout = 40_000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, timeout }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    req.on('timeout', () => req.destroy(new Error('DSH loopback HTTP timed out')))
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function stopWeb(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const stopped = new Promise((resolve) => child.once('close', resolve))
  const force = setTimeout(() => child.kill('SIGKILL'), 4000)
  try {
    child.kill('SIGTERM')
    await stopped
  } finally {
    clearTimeout(force)
  }
}

function loopbackStatus(port) {
  return new Promise(resolve => {
    const request = http.get({ host: '127.0.0.1', port, path: '/', timeout: 750 }, response => {
      response.resume()
      resolve(response.statusCode)
    })
    request.once('timeout', () => { request.destroy(); resolve(undefined) })
    request.once('error', () => resolve(undefined))
  })
}

async function waitForWebLaunch(child, { diagnosticPort, timeoutMs = 35_000 } = {}) {
  // Never put a launch token or child stderr into assertion output.
  const diagnostics = diagnosticPort && createWebStartupDiagnostics()
  const onErrData = chunk => diagnostics?.observe('stderr', chunk)
  child.stderr.on('data', onErrData)
  let buffered = ''
  try {
    return await new Promise((resolve, reject) => {
      const clean = () => {
        clearTimeout(timer)
        child.stdout.off('data', onOut)
        child.stderr.off('data', onErrData)
        child.stderr.resume()
        child.off('exit', onExit)
        child.off('error', onError)
        child.stdout.resume()
      }
      const fail = async (description) => {
        clean()
        const observed = diagnostics && await loopbackStatus(diagnosticPort)
        reject(new Error(diagnostics ? `${description}; ${diagnostics.summary(observed)}` : description))
      }
      const timer = setTimeout(() => void fail('dsh web startup timeout'), timeoutMs)
      const onExit = (code) => fail(`dsh web exited early (${code})`)
      const onError = () => fail('could not start dsh web')
      const onOut = (chunk) => {
        diagnostics?.observe('stdout', chunk)
        buffered = (buffered + chunk.toString('utf8')).slice(-16_384)
        const m = /https?:\/\/127\.0\.0\.1:\d+\/\?token=\S+/.exec(buffered)
        if (m) { clean(); resolve(m[0]) }
      }
      child.stdout.on('data', onOut)
      child.once('exit', onExit)
      child.once('error', onError)
    })
  } catch (error) {
    await stopWeb(child)
    throw error
  }
}

test('real DSH 0.3.0-rc.2 install, dump-config, remote wire protocol, and uninstall', { timeout: standardProductProbe?.stage === 'full' ? 600_000 : standardProductProbe ? 330_000 : productProbe ? 300_000 : 120_000 }, async (t) => {
  if (!existsSync(DSH_BIN)) {
    if (standardProductProbe) console.log('STD_GATE=pinned-dsh-runtime-not-visible-inside-namespace')
    if (productProbe) assert.fail('Explicit product probe requires the installed pinned DSH 0.3.0-rc.2 runtime')
    t.skip(`DSH 0.3.0-rc.2 runtime not staged at ${DSH_BIN}`)
    return
  }

  earlyPhase('pinned-dsh-runtime-visible')
  if (productProbe) {
    let version
    try {
      version = execFileSync(productProbe.wrapper, ['--version'], {
        env: { ...process.env, HOME: productProbe.home }, encoding: 'utf8', timeout: 8_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    } catch {
      if (standardProductProbe) console.log('STD_GATE=agy-wrapper-execution-failed')
      assert.fail('isolated AGY wrapper did not report its version')
    }
    const validVersion = /(?:^|\s)1\.5\.26(?:$|\s)/.test(version)
    if (standardProductProbe && !validVersion) console.log('STD_GATE=agy-wrapper-version-mismatch')
    assert.ok(validVersion, 'product probe requires wrapper for AGY 1.5.26')
    earlyPhase('agy-wrapper-version-verified')
  }

  const workDir = standardOperation('dsh-scratch', () => mkdtempSync(join(tmpdir(), 'agy2dsh-web-e2e-')))
  earlyPhase('dsh-scratch-ready')
  const dshHome = join(workDir, 'dsh-home')
  const packDir = join(workDir, 'pack')
  const installerPaths = standardProductProbe && {
    XDG_CACHE_HOME: join(workDir, 'pkg-cache'),
    XDG_CONFIG_HOME: join(workDir, 'pkg-config'),
    XDG_DATA_HOME: join(workDir, 'pkg-data'),
    XDG_STATE_HOME: join(workDir, 'pkg-state'),
    XDG_RUNTIME_DIR: join(workDir, 'pkg-runtime'),
    TMPDIR: join(workDir, 'pkg-tmp'),
    PNPM_HOME: join(workDir, 'pnpm-home'),
    npm_config_cache: join(workDir, 'npm-cache'),
    npm_config_store_dir: join(workDir, 'pnpm-store'),
    npm_config_state_dir: join(workDir, 'pnpm-state'),
    npm_config_cache_dir: join(workDir, 'pnpm-cache'),
  }
  const env = {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_TELEMETRY_DISABLED: '1',
    AGY2DSH_DISABLE_LIVE_PROBE: '1',
    ...(productProbe ? { HOME: productProbe.home, AGY_BIN: productProbe.wrapper } : { HOME: workDir, USERPROFILE: workDir }),
    ...(installerPaths ? {
      ...installerPaths, npm_config_offline: 'true', COREPACK_ENABLE_NETWORK: '0',
      npm_config_userconfig: join(installerPaths.XDG_CONFIG_HOME, 'npm-user.conf'),
      npm_config_globalconfig: join(installerPaths.XDG_CONFIG_HOME, 'npm-global.conf'),
    } : {}),
    AGY2DSH_WEB_ACTIONS: '',
    AGY2DSH_WEB_ACTION_ORIGIN: '',
  }

  // Only the probe parent may write the receipt; subprocesses never see its path.
  if (standardProductProbe) delete env.AGY2DSH_STANDARD_PRIVATE_RECEIPT
  if (!productProbe) {
    delete env.DSH_PROFILE_DIR
    assert.equal(existsSync(join(env.HOME, '.gemini')), false)
    assert.equal(existsSync(dshHome), false)
    console.log('Initial DSH and AGY homes empty, no plugin configuration or agent definition')
  }

  const runDsh = (args) => execFileSync(process.execPath, [DSH_BIN, ...args], {
    cwd: workDir,
    env,
    ...(standardProductProbe ? { stdio: ['ignore', 'pipe', 'pipe'] } : {}),
    encoding: 'utf8',
    timeout: 60_000,
  })

  try {
    if (installerPaths) {
      standardOperation('installer-state', () => {
        for (const directory of Object.values(installerPaths)) mkdirSync(directory, { mode: 0o700 })
        writeFileSync(env.npm_config_userconfig, '')
        writeFileSync(env.npm_config_globalconfig, '')
      })
      earlyPhase('installer-state-ready')
      standardOperation('pnpm-store-path', () => {
        const store = execFileSync('pnpm', ['store', 'path', '--store-dir', installerPaths.npm_config_store_dir, '--offline'], {
          cwd: workDir, env, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'],
        }).trim()
        assert.ok(store === installerPaths.npm_config_store_dir || store.startsWith(installerPaths.npm_config_store_dir + '/'),
          'Standard probe requires pnpm store, cache and locks under temporary writable state')
      })
      earlyPhase('pnpm-store-path-verified')
    }

    // Verify exact pinned version 0.3.0-rc.2
    standardOperation('dsh-version', () => assert.equal(runDsh(['--version']).trim(), '0.3.0-rc.2'))
    earlyPhase('dsh-version-verified')

    // 1. Pack agy2dsh as a real npm tarball
    standardOperation('npm-pack-directory', () => mkdirSync(packDir, { recursive: true }))
    const packArgs = installerPaths ? ['pack', ROOT, '--pack-destination', packDir, '--offline'] :
      ['pack', '--pack-destination', packDir]
    // Windows npm.cmd is not executable via execFileSync without a shell.
    const npmCli = process.platform === 'win32' && (process.env.npm_execpath ||
      join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'))
    const packOut = standardOperation('npm-pack', () => execFileSync(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...packArgs] : packArgs, {
      cwd: installerPaths ? workDir : ROOT,
      ...(installerPaths ? { env, stdio: ['ignore', 'pipe', 'pipe'] } : {}),
      encoding: 'utf8',
      timeout: 30_000,
    }).trim())
    const tgzName = packOut.split('\n').pop().trim()
    const packed = join(packDir, tgzName)
    standardOperation('npm-pack-artifact', () => assert.ok(existsSync(packed), 'tarball not created'))
    const tgzPath = !productProbe && process.env.AGY2DSH_TEST_TARBALL || packed
    if (tgzPath !== packed) {
      const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
      const sha256 = digest(tgzPath)
      assert.equal(sha256, digest(packed), 'delivery tarball differs from this checkout')
      console.log(`Installing verified delivery tarball SHA-256 ${sha256}`)
    }
    earlyPhase('npm-pack-verified')

    // 2. Real DSH plugin install into isolated web profile
    const previous = !productProbe && process.env.AGY2DSH_PREVIOUS_TARBALL
    const installed = join(dshHome, 'profiles/web/node_modules/agy2dsh')
    const verifyInstall = () => {
      for (const file of ['package.json', 'src/index.mjs', 'src/dsh-plugin/legacy-native-source.mjs', 'src/acp/compatible-runtime.mjs']) {
        assert.deepEqual(readFileSync(join(installed, file)), readFileSync(join(ROOT, file)), file)
      }
    }
    if (previous) {
      runDsh(['plugin', '--profile', 'web', 'add', previous])
      assert.match(runDsh(['--profile', 'web', '--dump-config']), /agy2dsh\/agent-factory/)
      console.log('Previous version', JSON.parse(readFileSync(join(installed, 'package.json'))).version)
    }
    standardOperation('dsh-plugin-add', () => runDsh(['plugin', '--profile', 'web', 'add', tgzPath,
      ...(installerPaths ? ['--store-dir', installerPaths.npm_config_store_dir, '--offline'] : [])]))
    earlyPhase('dsh-plugin-add-verified')
    if (!productProbe) verifyInstall()
    if (standardProductProbe) console.log('DSH Standard startup: private installer completed')

    // 3. Real DSH --dump-config verification
    const dump = standardOperation('dsh-config-dump', () => runDsh(['--profile', 'web', '--dump-config']))
    assert.match(dump, /agy2dsh\/agent-factory/)
    assert.match(dump, /agy2dsh\/llm-provider/)
    assert.doesNotMatch(dump, /includeHarnessIdentity:\s*false/)
    for (const preset of ['agy-native', 'standard', 'ptc', 'minimal', 'cordis', 'agy-dsh-standard', 'agy-dsh-ptc', 'agy-dsh-minimal', 'agy-dsh-cordis', 'agy-optimized-e2', 'agy-optimized-preview']) {
      assert.ok(dump.includes(preset), `dumped config missing preset ${preset}`)
    }

    const standardRow = (yml) => yml.split('\n- id: preset-standard\n')[1]?.split('\n- ')[0]
    assert.match(standardRow(dump) ?? '', /agy2dsh\/profile-fs/)
    assert.match(standardRow(dump) ?? '', /id: skill-filesystem/)
    assert.match(standardRow(dump) ?? '', /id: planning/)
    const overlay = join(workDir, 'custom-standard.patch.yml')
    writeFileSync(overlay, [
      '- id: preset-standard',
      '  config:',
      '    id: standard',
      '    order: 1',
      '    name: Site-specific Standard',
      '    plugins: []',
      '',
    ].join('\n'))
    const siteOverride = standardRow(runDsh(['--profile', 'web', '--patch', overlay, '--dump-config']))
    assert.match(siteOverride ?? '', /name: ["']?Site-specific Standard/)
    assert.doesNotMatch(siteOverride, /agy2dsh\/profile-fs|id: tool-fs/)

    // 4. Start real DSH 0.3.0-rc.2 `dsh web` on ephemeral loopback port and verify dsh-Go wire protocol
    const codingFixture = standardProductProbe && join(workDir, 'coding-fixture')
    let fixtureTarget
    if (codingFixture) {
      mkdirSync(codingFixture)
      fixtureTarget = createStandardFixture(codingFixture)
    }
    const port = 34000 + Math.floor(Math.random() * 4000)
    const liveOverlay = join(workDir, 'product-probe.patch.yml')
    const browserProbe = !productProbe && env.AGY2DSH_TEST_CHROME && env.AGY2DSH_TEST_SCREENSHOTS
    const formal = ['standard', 'ptc', 'minimal', 'cordis', 'agy-native']
    const legacy = ['agy-dsh-standard', 'agy-dsh-ptc', 'agy-dsh-minimal', 'agy-dsh-cordis']
    const retired = ['agy-optimized-e2', 'agy-optimized-preview']
    const historical = productProbe ? retired.filter(id => productProbe.modes.includes(id)) : [...legacy, ...retired]
    const seeded = historical.map(presetId => ({ sessionId: randomUUID(), presetId }))
    const seedPatch = seeded.length ? [
      '- insert:',
      '    - id: test-preset-history',
      `      name: ${JSON.stringify(new URL('./fixtures/preset-history.mjs', import.meta.url).href)}`,
      `      config: ${JSON.stringify({ cwd: workDir, sessions: seeded })}`,
      '',
    ].join('\n') : ''
    // Keep the browser's first-use workspace in the fixture, even without xdg-user-dir.
    const workspacePatch = browserProbe ? `- id: workspace-controller\n  config:\n    documentsDirectory: ${JSON.stringify(workDir)}\n` : ''
    if (!productProbe) writeFileSync(liveOverlay, workspacePatch + seedPatch)
    if (productProbe) {
      const extra = standardProductProbe ? makeStandardProductOverlay(dump, standardProductProbe) : ''
      writeFileSync(liveOverlay, '- id: session-title-llm\n  disabled: true\n' + seedPatch + extra)
      const probeConfig = runDsh(['--profile', 'web', '--patch', liveOverlay, '--dump-config'])
      const titleGenerator = probeConfig.split('\n- id: session-title-llm\n')[1]?.split('\n- ')[0]
      assert.ok(!titleGenerator || /\bdisabled:\s*true\b/.test(titleGenerator),
        'the background title model must be off before allowing inference')
      if (standardProductProbe) {
        const devContext = probeConfig.split('\n- id: harness-dev-context\n')[1]?.split('\n- ')[0]
        assert.ok(!devContext || /\bdisabled:\s*true\b/.test(devContext), 'the incompatible Web developer context must be disabled')
        if (standardProductProbe.stage !== 'tools') {
          const standard = standardRow(probeConfig)
          assert.ok(standard && /summarizationProvider:\s*['"]?deepseek-official/.test(standard) &&
            /summarizationModel:\s*['"]?deepseek-flash/.test(standard), 'pinned Standard did not compose its intended summary route')
        }
        console.log('DSH Standard startup: disposable profile composition verified')
      }
    }
    const nativeKeyImport = standardProductProbe?.credentialsInMemory ?
      ['--import', new URL('./fixtures/standard-native-deepseek-key.mjs', import.meta.url).href] : []
    const child = spawn(process.execPath, [...nativeKeyImport, DSH_BIN, 'web', '--patch', liveOverlay,
      '--host', '127.0.0.1', '--port', String(port),
      '--no-open'], {
      cwd: workDir,
      env: { ...env,
        ...(standardProductProbe?.credentialsInMemory ?
          { AGY2DSH_STANDARD_PRIVATE_NATIVE_VAULT: standardProductProbe.credentials,
            AGY2DSH_STANDARD_PRIVATE_ACTIVE_WEB_PATCH: standardProductProbe.activeWebPatch,
            AGY2DSH_STANDARD_PRIVATE_ROUTE_MODE: standardProductProbe.routeMode,
            AGY2DSH_STANDARD_PRIVATE_NATIVE_VALIDATE_ONLY: standardProductProbe.stage === 'preflight' ? '1' : '0' } : {}),
        ...(productProbe?.kind === 'sonnet' && standardProductProbe?.stage !== 'preflight' ?
          { AGY2DSH_DISABLE_LIVE_PROBE: '0' } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const history = new Map()
    const launchUrl = await waitForWebLaunch(child, standardProductProbe ?
      { diagnosticPort: port, timeoutMs: 55_000 } : undefined)
    if (standardProductProbe) console.log('DSH Standard startup: authenticated launch entry published')
    if (standardProductProbe?.credentialsInMemory) {
      const preflight = standardProductProbe.stage === 'preflight'
      const official = standardProductProbe.routeMode === 'official-default'
      console.log(preflight ?
        (official ? 'STD_AUTH=configured-official-default-validated-no-injection' :
          'STD_AUTH=configured-loopback-and-native-reference-validated-no-injection') :
        (official ? 'STD_AUTH=configured-official-default-native-in-memory' : 'STD_AUTH=configured-loopback-native-in-memory'))
    }

    function webRpc(base, authCookie) {
      let rpcSeq = 0
      return async (endpoint, args = {}, timeout) => {
        const rpcId = `dshgo-test-${++rpcSeq}`
        const res = await httpRequest(`${base}/api/${endpoint}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: authCookie, host: new URL(base).host },
          body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
          timeout,
        })
        const envelope = JSON.parse(res.body)
        return { status: res.status, rpcId, envelope, result: envelope?.result }
      }
    }
    async function verifyPicker(rpc, extra = [], defaultId = 'standard') {
      const { result } = await rpc('agentPresets/list')
      assert.equal(result?.ok, true, JSON.stringify(result))
      const rows = result.value.presets
      const expected = ['standard', 'chat', ...formal.slice(1), ...extra]
      assert.deepEqual(rows.map(row => row.id), expected)
      assert.deepEqual(rows.filter(row => row.broken !== undefined), [])
      assert.deepEqual(rows.filter(row => row.isDefault).map(row => row.id), [defaultId])
      assert.deepEqual(rows.slice(0, 5).map(row => row.name), Array(5).fill(undefined))
      assert.equal(rows[5].name, 'AGY Native')
    }
    async function records(rpc, sessionId) {
      const { result } = await rpc('session/events', { request: { address: { kind: 'session', sessionId } } })
      assert.equal(result?.ok, true, JSON.stringify(result))
      return result.value.records
    }
    try {
      // Exact ccch1mneyyy/dsh-Go DshHttpCarrier launch-token login -> signed cookie
      const loginRes = await httpRequest(launchUrl)
      assert.ok(loginRes.status >= 200 && loginRes.status < 400, `launch login status ${loginRes.status}`)
      const setCookies = loginRes.headers['set-cookie'] || []
      const authCookie = setCookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('dsh-auth-'))
      assert.ok(authCookie, 'expected dsh-auth-* cookie')

      const base = `http://127.0.0.1:${port}`
      const rpc = webRpc(base, authCookie)
      if (!productProbe) await verifyPicker(rpc)

      if (standardProductProbe) {
        // Do not run generic host/auth diagnostics on an explicitly reused AGY root.
        const created = await rpc('session/create', { request: { cwd: codingFixture, agentPreset: 'standard' } })
        const selected = created.result
        assert.ok(created.status === 200 && selected?.ok === true &&
          selected.value?.agentPreset === 'standard', 'Standard product probe could not create its test session')
        standardWorkflow('standard-session-created')
        if (standardProductProbe.stage === 'preflight') {
          console.log('DSH Standard startup: official profile and Standard session ready; no model probe')
          return
        }
        const approvals = await openFixtureApprovalEvents({
          base, authCookie, dshBin: DSH_BIN, sessionId: selected.value.sessionId,
        }).catch(() => undefined)
        standardWorkflow(approvals ? 'fixture-approval-channel-ready' : 'fixture-approval-channel-unavailable')
        try {
          await runStandardProductProbe(rpc, {
            config: standardProductProbe, target: fixtureTarget, sessionId: selected.value.sessionId, approvals,
          })
        } finally { approvals?.close() }
        return
      }
      const hostPath = `${base}/api/agy2dsh.host-actions`
      const statusHeaders = { 'Content-Type': 'application/json', 'X-Agy2dsh-Action': '1', Origin: base }
      const noCookie = await httpRequest(hostPath, { method: 'POST', headers: statusHeaders, body: '{"action":"status"}' })
      assert.notEqual(noCookie.status, 200, 'host diagnostics are inside the DSH connection authentication fence')
      const hostStatus = await httpRequest(hostPath, { method: 'POST',
        headers: { ...statusHeaders, Cookie: authCookie }, body: '{"action":"status"}' })
      assert.equal(hostStatus.status, 200, 'enabled bundle exposes the authenticated diagnostics endpoint')
      const safeStatus = JSON.parse(hostStatus.body)
      assert.deepEqual(Object.keys(safeStatus).sort(), ['actions', 'auth', 'binary', 'catalog', 'mcp', 'ok', 'runtime'])
      assert.ok(['idle', 'probing', 'fallback', 'live'].includes(safeStatus.catalog.source))
      assert.ok(Object.keys(safeStatus.catalog).every(key => ['source', 'issue', 'count', 'observed', 'estimated', 'lastCall'].includes(key)))
      assert.ok(Object.keys(safeStatus.runtime).every(key => ['state', 'version', 'intercept', 'code'].includes(key)))
      assert.ok(['pending', 'missing', 'ready', 'error'].includes(safeStatus.runtime.state))
      assert.equal(safeStatus.runtime.version, '1.5.28')
      assert.equal(safeStatus.runtime.intercept, false)
      if (process.env.AGY2DSH_CHECK_PREPARATION === '1') {
        const deadline = Date.now() + 45_000
        while (safeStatus.runtime.state === 'pending' && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 300))
          const next = await httpRequest(hostPath, { method: 'POST',
            headers: { ...statusHeaders, Cookie: authCookie }, body: '{"action":"status"}' })
          safeStatus.runtime = JSON.parse(next.body).runtime
        }
        assert.equal(safeStatus.runtime.state, 'ready', JSON.stringify(safeStatus.runtime))
        const runtime = JSON.parse(readFileSync(join(dshHome, 'agy2dsh/runtime/1.5.28/linux_amd64/original/runtime.json')))
        assert.equal(runtime.sha256, 'ac7c7ffdd49aad6a38cf7c71177782c29d2e8d6d7c7508951ba8674cca3dfb16')
        assert.ok(existsSync(join(env.HOME, '.gemini/config/agents/agy2dsh-bridge.md')))
        console.log(`Official Web ${previous ? 'upgrade' : 'fresh install'} ready, worker ${runtime.version} ${runtime.sha256}`)
      }
      if (safeStatus.runtime.code !== undefined) assert.match(safeStatus.runtime.code, /^[A-Z0-9_]+$/)
      assert.deepEqual(Object.keys(safeStatus.binary).sort(), ['found', 'source', 'version'])
      assert.deepEqual(safeStatus.actions, { install: false, update: false, login: false })
      const refusedInstall = await httpRequest(hostPath, { method: 'POST',
        headers: { ...statusHeaders, Cookie: authCookie }, body: '{"action":"install"}' })
      assert.equal(refusedInstall.status, 403, 'no mutation is allowed without an explicit host opt-in')
      if (!productProbe) {
        const nativeConvDir = join(env.HOME, '.gemini', 'antigravity-cli', 'conversations')
        mkdirSync(nativeConvDir, { recursive: true })
        const sourceNativeId = randomUUID()
        const sourceTrajectoryId = randomUUID()
        const sourceDbPath = join(nativeConvDir, `${sourceNativeId}.db`)
        const workUri = pathToFileURL(workDir).href
        const seedDb = new DatabaseSync(sourceDbPath)
        try {
          seedDb.exec(AGY_1528_DDL)
          seedDb.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)').run(sourceTrajectoryId, sourceNativeId)
          seedDb.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(proto(
            [1, proto([1, workUri])], [3, randomUUID()], [4, proto([1, ''])], [6, sourceNativeId], [7, workUri],
          ))
          const m0 = proto([20, proto([1, sourceTrajectoryId], [2, 0], [4, sourceNativeId])])
          seedDb.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (0, 14, 3, ?, ?)')
            .run(m0, proto([1, 14], [4, 3], [5, m0], [19, proto([2, 'Imported native session e2e check'], [3, proto([1, 'Imported native session e2e check'])])]))
          const m1 = proto([20, proto([1, sourceTrajectoryId], [2, 1], [4, sourceNativeId])])
          seedDb.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (1, 15, 3, ?, ?)')
            .run(m1, proto([1, 15], [4, 3], [5, m1], [20, proto([1, 'Acknowledged from native AGY.'], [8, 'Acknowledged from native AGY.'])]))
        } finally {
          seedDb.close()
        }
        const sourceShaBefore = createHash('sha256').update(readFileSync(sourceDbPath)).digest('hex')

        const listedNative = await httpRequest(hostPath, {
          method: 'POST',
          headers: { ...statusHeaders, Cookie: authCookie },
          body: JSON.stringify({ action: 'list-native-sessions' }),
        })
        assert.equal(listedNative.status, 200, listedNative.body)
        const listedNativeJson = JSON.parse(listedNative.body)
        assert.equal(listedNativeJson.ok, true)
        assert.ok(listedNativeJson.sessions.some((s) => s.nativeId === sourceNativeId && s.title === 'Imported native session e2e check'))

        const adoptedRes = await httpRequest(hostPath, {
          method: 'POST',
          headers: { ...statusHeaders, Cookie: authCookie },
          body: JSON.stringify({ action: 'import-native-session', nativeId: sourceNativeId, presetId: 'agy-native' }),
        })
        assert.equal(adoptedRes.status, 200, adoptedRes.body)
        const adoptedJson = JSON.parse(adoptedRes.body)
        assert.equal(adoptedJson.ok, true)
        assert.equal(adoptedJson.session.presetId, 'agy-native')
        assert.notEqual(adoptedJson.session.adoptedNativeId, sourceNativeId)
        assert.equal(createHash('sha256').update(readFileSync(sourceDbPath)).digest('hex'), sourceShaBefore,
          'source native AGY .db must stay byte-identical after live dsh web import')

        // Verify the newly imported session appears immediately in real DSH session/list
        const afterImportList = await rpc('session/list', { _request: {} })
        assert.equal(afterImportList.status, 200)
        assert.equal(afterImportList.result?.ok, true)
        const foundRow = (afterImportList.result.value?.items ?? []).find((row) => row.sessionId === adoptedJson.session.sessionId)
        assert.ok(foundRow, `imported session ${adoptedJson.session.sessionId} missing from session/list`)
        assert.equal(foundRow.blank, false)

        // Second import of the same source UUID must be blocked as 409 already-imported
        const dupRes = await httpRequest(hostPath, {
          method: 'POST',
          headers: { ...statusHeaders, Cookie: authCookie },
          body: JSON.stringify({ action: 'import-native-session', nativeId: sourceNativeId, presetId: 'agy-native' }),
        })
        assert.equal(dupRes.status, 409)
        assert.equal(JSON.parse(dupRes.body).code, 'already-imported')
      }
      await verifyWebSettings({rpc,httpRequest,base,authCookie})
      await captureWebSettings({base,authCookie})

      // Verify the exact cch1mneyyy/dsh-Go server-response envelope on session/list
      const listed = await rpc('session/list', { _request: {} })
      assert.equal(listed.status, 200)
      assert.equal(listed.envelope.type, 'server-response')
      assert.equal(listed.envelope.rpcId, listed.rpcId)
      assert.equal(listed.result?.ok, true, `session/list failed: ${JSON.stringify(listed.envelope)}`)

      // Verify antigravity-acp provider and models appear in DSH 0.3.0-rc.2 model catalog
      const catalog = await rpc('models/catalog', {})
      assert.equal(catalog.status, 200)
      assert.equal(catalog.result?.ok, true, `models/catalog failed: ${JSON.stringify(catalog.envelope)}`)
      assert.ok(
        (catalog.result.value?.routableProviders ?? []).includes('antigravity-acp'),
        `expected antigravity-acp in ${JSON.stringify(catalog.result.value)}`,
      )
      const agyGroup = (catalog.result.value?.groups ?? []).find((g) => g.id === 'antigravity-acp')
      assert.ok(agyGroup && agyGroup.models.length > 0, 'antigravity-acp group should advertise models')

      // Exercise the same Remote creation boundary used by Web and dsh-Go.
      const createdIds = []
      const sessionsForProbe = new Map()
      const presetsToCreate = productProbe?.existingLoginNativeOnly ? ['agy-native'] : [...formal, ...(!productProbe ? ['chat'] : [])]
      for (const presetId of presetsToCreate) {
        const created = await rpc('session/create', { request: { cwd: workDir, agentPreset: presetId } })
        assert.equal(created.status, 200, `session/create ${presetId}: ${JSON.stringify(created.envelope)}`)
        assert.equal(created.envelope.type, 'server-response')
        assert.equal(created.result?.ok, true, `session/create ${presetId} ok: ${JSON.stringify(created.envelope)}`)
        assert.equal(created.result.value.agentPreset, presetId)
        createdIds.push(created.result.value.sessionId)
        sessionsForProbe.set(presetId, created.result.value.sessionId)
        if (productProbe) continue
        if (!presetId.startsWith('agy-')) {
          const { sessionId } = created.result.value
          const selected = await rpc('session/selectModel', { request: {
            sessionId, provider: agyGroup.id, model: agyGroup.models[0].id,
          } })
          assert.equal(selected.result?.value?.selected.provider, 'antigravity-acp', presetId)
          const projection = await rpc('session/projections', { request: { sessionId } })
          assert.equal(projection.result?.value?.values.agentPreset, presetId)
        } else {
          const { sessionId } = created.result.value
          const title = `Before restart ${presetId}`
          assert.equal((await rpc('session/rename', { request: { sessionId, title } })).result?.ok, true)
          const before = await records(rpc, sessionId)
          assert.ok(before.length > 0)
          history.set(sessionId, { presetId, before })
        }
      }

      for (const { sessionId, presetId } of seeded) {
        const before = await records(rpc, sessionId)
        assert.equal(before[0]?.event.type, 'session/title', presetId)
        const projection = await rpc('session/projections', { request: { sessionId } })
        assert.equal(projection.result?.value?.values.agentPreset, presetId)
        if (productProbe) sessionsForProbe.set(presetId, sessionId)
        else history.set(sessionId, { presetId, before })
      }
      if (productProbe) await runProductModelProbe(rpc, { config: productProbe, sessions: sessionsForProbe })

      // Verify sessions are persisted and visible in session/list (dsh-Go reconnect/resync contract)
      const listedAfter = await rpc('session/list', { _request: {} })
      assert.equal(listedAfter.result?.ok, true)
      const items = listedAfter.result.value?.items ?? []
      for (const id of createdIds) {
        const row = items.find((s) => s.sessionId === id)
        assert.ok(row, `expected created session ${id} in session/list items`)
        assert.equal(row.agentAvailable, true, `expected agentAvailable=true for ${id}`)
      }
      if (!productProbe) {
        const sessionId = sessionsForProbe.get('standard')
        for (const agentPreset of retired) {
          for (const request of [{ cwd: workDir, agentPreset }, { cwd: workDir, agentPreset, sessionId }]) {
            const denied = await rpc('session/create', { request })
            assert.equal(denied.result?.error?.code, 'agent-preset/invalid', agentPreset)
          }
          const selected = await rpc('agentPresets/select', { agentId: sessionId, agentPreset })
          assert.equal(selected.result?.error?.code, 'agent-preset/invalid', agentPreset)
          const projection = await rpc('session/projections', { request: { sessionId } })
          assert.equal(projection.result?.value?.values.agentPreset, 'standard')
          const oldDefault = await rpc('settings/update', { ns: 'agent-preset-registry', patch: { selectedDefault: agentPreset } })
          assert.equal(oldDefault.result?.ok, true)
          await verifyPicker(rpc, [], 'agy-native')
          const implicit = await rpc('session/create', { request: { cwd: workDir } })
          assert.equal(implicit.result?.value?.agentPreset, 'agy-native')
        }
        const saved = await rpc('settings/update', { ns: 'agent-preset-registry', patch: { selectedDefault: 'agy-dsh-ptc' } })
        assert.equal(saved.result?.ok, true, JSON.stringify(saved.result))
      }
    } finally {
      await stopWeb(child)
    }

    // 4b. Install independent third-party DSH plugins (ZERO agy2dsh code) alongside agy2dsh
    //     using REAL `dsh plugin --profile web add`, verify preset appears in `--dump-config`
    //     and creates a live session on real `dsh web` over the same Typert Remote surface!
    const thirdPartyToolDir = join(ROOT, 'test', 'fixtures', 'acme-third-party-tools')
    const thirdPartyPresetDir = join(ROOT, 'test', 'fixtures', 'acme-third-party-preset')
    if (previous && env.AGY2DSH_CHECK_PREPARATION === '1') {
      runDsh(['plugin', '--profile', 'web', 'remove', 'agy2dsh'])
      assert.doesNotMatch(runDsh(['--profile', 'web', '--dump-config']), /agy2dsh\//)
      assert.ok(existsSync(join(dshHome, 'agy2dsh/runtime/1.5.28/linux_amd64/original/agy')))
      runDsh(['plugin', '--profile', 'web', 'add', tgzPath])
      verifyInstall()
      console.log('Reinstalled verified candidate before reopening persisted sessions')
    }
    runDsh(['plugin', '--profile', 'web', 'add', thirdPartyToolDir])
    runDsh(['plugin', '--profile', 'web', 'add', thirdPartyPresetDir])

    const dumpWithThirdParty = runDsh(['--profile', 'web', '--dump-config'])
    assert.ok(dumpWithThirdParty.includes('acme-third-party-tools'))
    assert.ok(dumpWithThirdParty.includes('acme-custom-harness'))

    const port2 = 34000 + Math.floor(Math.random() * 4000)
    const child2 = spawn(process.execPath, [DSH_BIN, 'web', '--no-open', '--host', '127.0.0.1', '--port', String(port2)], {
      cwd: workDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const launchUrl2 = await waitForWebLaunch(child2)
    try {
      const login2 = await httpRequest(launchUrl2)
      const cookie2 = (login2.headers['set-cookie'] || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('dsh-auth-'))
      assert.ok(cookie2)
      const rpc = webRpc(`http://127.0.0.1:${port2}`, cookie2)
      if (!productProbe && env.AGY2DSH_CHECK_PREPARATION === '1') {
        verifyInstall()
        const base = `http://127.0.0.1:${port2}`
        const deadline = Date.now() + 45_000
        for (;;) {
          const status = await httpRequest(`${base}/api/agy2dsh.host-actions`, { method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Agy2dsh-Action': '1', Origin: base, Cookie: cookie2 }, body: '{"action":"status"}' })
          const { runtime } = JSON.parse(status.body)
          if (runtime.state === 'ready' && runtime.intercept === false && runtime.version === '1.5.28') break
          assert.ok(runtime.state === 'pending' && Date.now() < deadline)
          await new Promise(resolve => setTimeout(resolve, 300))
        }
        const binary = join(dshHome, 'agy2dsh/runtime/1.5.28/linux_amd64/original/agy')
        const hash = createHash('sha256').update(readFileSync(binary)).digest('hex')
        assert.equal(hash, 'ac7c7ffdd49aad6a38cf7c71177782c29d2e8d6d7c7508951ba8674cca3dfb16')
        console.log('Reopened Web ready, verified executable', binary, hash, 'sessions to verify', history.size)
      }
      if (!productProbe) {
        await verifyPicker(rpc, ['acme-custom-harness'], 'ptc')
        const implicit = await rpc('session/create', { request: { cwd: workDir } })
        assert.equal(implicit.result?.value?.agentPreset, 'ptc')
      }
      const created = await rpc('session/create', { request: { cwd: workDir, agentPreset: 'acme-custom-harness' } })
      assert.equal(created.status, 200)
      assert.equal(created.result?.ok, true, JSON.stringify(created.result))
      assert.equal(created.result.value.agentPreset, 'acme-custom-harness')
      for (const [sessionId, { presetId, before }] of history) {
        // rename resumes by persisted projection, without supplying a preset or prompting a model.
        assert.deepEqual(await records(rpc, sessionId), before)
        const resumed = await rpc('session/rename', { request: { sessionId, title: `Resumed ${presetId}` } })
        assert.equal(resumed.result?.ok, true, `${presetId}: ${JSON.stringify(resumed.result)}`)
        const projection = await rpc('session/projections', { request: { sessionId } })
        assert.equal(projection.result?.value?.values.agentPreset, presetId)
        const after = await records(rpc, sessionId)
        assert.deepEqual(after.slice(0, before.length), before)
        const appended = after.slice(before.length).map(row => row.event.type)
        // First restore persists resolved permission defaults for these unmounted seeds.
        const defaults = before.some(row => row.event.type === 'permission/preset') ? [] : ['permission/preset', 'sandbox/mode', 'approval/policy']
        assert.deepEqual(appended, ['session/end-seed', ...defaults, 'session/title'], presetId)
        console.log(`Cold resume preserved ${presetId} and ${before.length} original records`)
        assert.equal(after.at(-1).event.seq, resumed.result.value.seq)
      }
    } finally {
      await stopWeb(child2)
    }

    // 5. Real DSH plugin uninstall & clean rollback check
    runDsh(['plugin', '--profile', 'web', 'remove', 'acme-third-party-preset'])
    runDsh(['plugin', '--profile', 'web', 'remove', 'acme-third-party-tools'])
    runDsh(['plugin', '--profile', 'web', 'remove', 'agy2dsh'])
    const afterDump = runDsh(['--profile', 'web', '--dump-config'])
    assert.ok(!afterDump.includes('agy2dsh/agent-factory'), 'agy2dsh should be cleanly removed after uninstall')
    assert.ok(!afterDump.includes('acme-custom-harness'), 'third-party preset should be cleanly removed after uninstall')
    assert.match(standardRow(afterDump), /@deepseek-ai\/dsh-tool-fs/)
    assert.doesNotMatch(afterDump, /agy2dsh\//)
    assert.match(afterDump, /id: preset-chat/)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('real local agy ACP protocol probe: binary/auth inspection, live model catalog, and --ide-mcp-port dynamic tools/list (zero inference tokens)', { timeout: 30_000 }, async (t) => {
  if (productProbe) return t.skip('explicit product probe owns the only allowed ACP sessions')
  const { inspectAgyBinary } = await import('../src/acp/agy-binary.mjs')
  const { inspectAgyAuth } = await import('../src/acp/agy-auth.mjs')
  const { probeAgyModelCatalog } = await import('../src/dsh-plugin/llm-provider.mjs')
  const { startDefaultBridgeTransport } = await import('../src/acp/agy-bridge-host.mjs')

  const bin = await inspectAgyBinary()
  if (!bin.found) {
    t.skip('local agy binary not installed')
    return
  }
  const auth = await inspectAgyAuth()
  if (auth.status !== 'authenticated') {
    t.skip(`local agy auth status is ${auth.status}`)
    return
  }

  // 1. Dynamic model discovery against real local agy 1.5.25
  const probed = await probeAgyModelCatalog({ executable: bin.path })
  assert.ok(probed && probed.models.length > 0, 'real agy ACP should advertise models')
  assert.ok(probed.models.every((m) => m.context?.contextWindow > 0 && Array.isArray(m.inputModalities)))

  // 2. Real agy acp --agent agy2dsh-bridge with BOTH eager (--ide-mcp-port) and lazy
  //    (session/new stdio dsh-deferred) channels + live same-PID notifications/tools/list_changed!
  const initialEager = [
    {
      name: 'acme_calc',
      description: 'Third-party arithmetic calculator',
      inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
    },
  ]
  const initialLazy = [
    {
      name: 'web_search',
      description: 'Deferred Standard web search tool',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    },
  ]
  const transport = await startDefaultBridgeTransport({
    executable: bin.path,
    cwd: tmpdir(),
    eagerTools: initialEager,
    lazyTools: initialLazy,
    progressiveDisclosure: 'native',
    signal: new AbortController().signal,
    onCall: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    onUpdate: () => {},
  })
  let sid
  try {
    assert.ok(Number.isInteger(transport.pid) && transport.pid > 0, 'real agy acp pid should be recorded')
    assert.equal(transport.hasEagerBridge, true)
    assert.equal(transport.hasLazyBridge, true)
    assert.equal(transport.sessionMcpServers.length, 1)

    const hello = await transport.connection.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agy2dsh-test', version: '0.2.0' },
    })
    assert.equal(hello.agentInfo.name, 'Antigravity ACP Server')
    assert.equal(hello.agentCapabilities?._meta?.antigravity?.systemPrompt?.append, true)

    const created = await transport.connection.newSession({
      cwd: tmpdir(),
      mcpServers: transport.sessionMcpServers,
      _meta: { antigravity: { systemPrompt: { append: 'DSH real bridge probe prompt' } } },
    })
    sid = created.sessionId
    assert.ok(sid, 'real agy bridge session/new should succeed')

    // 3. Push live notifications/tools/list_changed on BOTH eager & lazy bridges on the SAME PID!
    const refreshed = await transport.updateTools({
      eagerTools: [
        ...initialEager,
        {
          name: 'acme_dynamic_v2',
          description: 'Dynamically registered eager tool',
          inputSchema: { type: 'object', properties: { tag: { type: 'string' } } },
        },
      ],
      lazyTools: [
        ...initialLazy,
        {
          name: 'acme_lazy_v2',
          description: 'Dynamically registered lazy tool',
          inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
        },
      ],
      eagerChanged: true,
      lazyChanged: true,
      timeoutMs: 5000,
    })
    assert.equal(refreshed.refreshed, true, 'real agy 1.5.25 must refresh both eager and lazy bridges via list_changed on same PID')
  } finally {
    if (sid) await transport.connection.closeSession({ sessionId: sid }).catch(() => {})
    transport.close()
  }
})
