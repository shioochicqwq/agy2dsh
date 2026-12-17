/**
 * Native Antigravity CLI Google OAuth status inspection & login guidance.
 *
 * Security & lifecycle rules:
 *   - NEVER copies, stages, logs, or exports plaintext access/refresh tokens.
 *   - Reuses AGY's own native credential store (`<geminiDir>/<appDataDir>/antigravity-oauth-token`)
 *     and official terminal login (`agy acp --login`) / ACP `auth/logout`.
 *   - Never bypasses authentication, quota, or rate limits.
 */
import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { homedir } from 'node:os'
import * as path from 'node:path'
import { openAgyAcp } from './agy-acp.mjs'
import { resolveAgyBinary } from './agy-binary.mjs'
import { AGY2DSH_VERSION } from '../version.mjs'
import { DEFAULT_APP_DATA_DIR } from '../config.mjs'

export { DEFAULT_APP_DATA_DIR }
export const NATIVE_TOKEN_FILENAME = 'antigravity-oauth-token'

function asRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function decodeJwtMetadataOnly(idToken) {
  if (typeof idToken !== 'string') return {}
  try {
    const parts = idToken.split('.')
    if (parts.length < 2 || !parts[1]) return {}
    const claims = asRecord(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')))
    return {
      email: typeof claims?.email === 'string' && claims.email.trim() ? claims.email.trim() : undefined,
      accountId: typeof claims?.sub === 'string' && claims.sub.trim() ? claims.sub.trim() : undefined,
    }
  } catch {
    return {}
  }
}

export function nativeTokenPath({ geminiDir, appDataDir = DEFAULT_APP_DATA_DIR } = {}) {
  const root = geminiDir || path.join(homedir(), '.gemini')
  return path.join(root, appDataDir, NATIVE_TOKEN_FILENAME)
}

/**
 * Inspect native AGY OAuth status strictly read-only.
 * Returns only non-secret metadata (status, authMethod, email, expiry).
 */
export async function inspectAgyAuth({ geminiDir, appDataDir = DEFAULT_APP_DATA_DIR, now = Date.now() } = {}) {
  const tokenFile = nativeTokenPath({ geminiDir, appDataDir })
  let raw
  try {
    const st = await fs.stat(tokenFile)
    if (st.size > 1024 * 1024) {
      return { status: 'invalid', tokenFile, reason: 'Credential file exceeds 1 MiB safety bound' }
    }
    raw = await fs.readFile(tokenFile, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        status: 'unauthenticated',
        tokenFile,
        guidance: formatLoginGuidance({ geminiDir }),
      }
    }
    return { status: 'invalid', tokenFile, reason: `Cannot read credential file: ${err?.code || err?.message}` }
  }

  let parsed
  try {
    parsed = asRecord(JSON.parse(raw))
  } catch {
    return { status: 'invalid', tokenFile, reason: 'Credential file is not valid JSON' }
  }

  const authMethod = typeof parsed?.auth_method === 'string' ? parsed.auth_method : undefined
  const token = asRecord(parsed?.token)
  const expiryMs = typeof token?.expiry === 'string' ? Date.parse(token.expiry) : Number.NaN
  const hasAccessToken = typeof token?.access_token === 'string' && token.access_token.trim().length > 0
  const hasRefreshToken = typeof token?.refresh_token === 'string' && token.refresh_token.trim().length > 0
  const claims = decodeJwtMetadataOnly(parsed?.id_token)
  const email = claims.email || (typeof parsed?.id_token_email === 'string' ? parsed.id_token_email : undefined)

  if (!hasAccessToken && !hasRefreshToken) {
    return {
      status: 'unauthenticated',
      tokenFile,
      authMethod,
      guidance: formatLoginGuidance({ geminiDir }),
    }
  }

  const expired = Number.isFinite(expiryMs) ? expiryMs <= now : false
  return {
    status: expired && !hasRefreshToken ? 'expired' : 'authenticated',
    tokenFile,
    authMethod: authMethod || 'unknown',
    email: email || null,
    accountId: claims.accountId || null,
    expiresAt: Number.isFinite(expiryMs) ? new Date(expiryMs).toISOString() : null,
    accessTokenExpired: expired,
    refreshable: hasRefreshToken,
  }
}

export function formatLoginGuidance({ geminiDir } = {}) {
  const dirFlag = geminiDir ? ` --gemini-dir ${JSON.stringify(geminiDir)}` : ''
  return `Antigravity CLI is not signed in. Run \`agy acp --login${dirFlag}\` (or \`agy2dsh auth login${dirFlag}\`) to complete official Google OAuth sign-in.`
}

/**
 * Query authMethods & logout capability from AGY ACP `initialize` without starting a session.
 */
export async function probeAgyAuthMethods({ executable, geminiDir, connect = openAgyAcp } = {}) {
  const bin = executable || (await resolveAgyBinary())
  const conn = connect({ executable: bin, cwd: process.cwd(), geminiDir, permissionPreset: 'workspace-write' })
  try {
    const hello = await conn.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'agy2dsh', version: AGY2DSH_VERSION },
      },
      15_000,
    )
    return {
      agentInfo: hello?.agentInfo ?? null,
      authMethods: Array.isArray(hello?.authMethods) ? hello.authMethods : [],
      supportsLogout: Boolean(hello?.agentCapabilities?.auth?.logout),
    }
  } finally {
    await conn.shutdown().catch(() => {})
  }
}

/**
 * Launch AGY's official interactive terminal Google login (`agy acp --login`).
 */
export async function runNativeAgyLogin({ executable, geminiDir, spawnChild = spawn, signal } = {}) {
  const bin = executable || (await resolveAgyBinary())
  const args = ['acp', '--login', ...(geminiDir ? ['--gemini-dir', geminiDir] : [])]
  return await new Promise((resolve, reject) => {
    const child = spawnChild(bin, args, { stdio: 'inherit', shell: false, ...(signal ? { signal } : {}) })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve({ ok: true, code: 0 })
      else reject(new Error(`agy acp --login exited with code ${code}`))
    })
  })
}

/**
 * Invoke AGY ACP's native `auth/logout` RPC when supported.
 */
export async function logoutAgy({ executable, geminiDir, connect = openAgyAcp } = {}) {
  const bin = executable || (await resolveAgyBinary())
  const conn = connect({ executable: bin, cwd: process.cwd(), geminiDir, permissionPreset: 'workspace-write' })
  try {
    const hello = await conn.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'agy2dsh', version: AGY2DSH_VERSION },
      },
      15_000,
    )
    if (!hello?.agentCapabilities?.auth?.logout) {
      throw new Error('This Antigravity CLI version does not advertise ACP auth/logout')
    }
    return await conn.request('auth/logout', {}, 15_000)
  } finally {
    await conn.shutdown().catch(() => {})
  }
}
