/**
 * Remote compatibility helpers for upstream `ccch1mneyyy/dsh-Go` (v1.7.0, AGPL-3.0)
 * and `liguobao/ds-harness-remote` (0.6.9, MIT).
 *
 * ZERO new wire protocol is created here:
 *   - A `dsh-Go`-style client connects to DSH Web (`dsh web`) over SSH tunnel OR
 *     through the upstream `ds-harness-remote` Host plugin (Noise_IK E2EE over
 *     Relay / WebRTC), speaking the DSH 0.3.0-rc.1 Typert Remote API. 0.3.0-rc.1
 *     moved the model catalog to the `models` namespace, so the catalog call is
 *     `models/catalog`; clients still calling `session/modelCatalog` need that
 *     one rename before the connection works unchanged.
 *   - Because `agy2dsh` projects ACP sessions onto native DSH Sessions,
 *     AgentRegistry, `agent/assistant-stream`, `ctx.approval`, `ctx.userQuestions`,
 *     `ctx.permission`, and `ctx.llm`, unmodified `dsh-Go` receives sessions,
 *     streaming deltas, tool status, diffs, approvals, cancel, reconnect, and
 *     resume automatically.
 */

export const UPSTREAM_DSH_GO = Object.freeze({
  repo: 'https://github.com/ccch1mneyyy/dsh-Go',
  verifiedRelease: 'v1.7.0',
  license: 'AGPL-3.0',
  remoteClientPackage: 'packages/dsh_client + packages/dsh_remote',
  hostRelayPlugin: {
    name: 'ds-harness-remote',
    repo: 'https://github.com/liguobao/ds-harness-remote',
    verifiedNpmVersion: '0.6.9',
    license: 'MIT',
    transport: 'Noise_IK_25519_ChaChaPoly_SHA256 over Server Relay or WebRTC DataChannel',
  },
  transports: Object.freeze([
    {
      id: 'ssh-tunnel',
      name: 'SSH Tunnel to dsh web',
      requiresExtraPlugin: false,
      protocol: 'Official DSH 0.3.0-rc.1 HTTP + WebSocket Typert Remote (/api/<ns>/<method>, launch-token cookie auth)',
      // The session/tool/approval surface is unchanged, but the catalog moved to
      // `models/catalog` in this release; see catalogRename below.
      unmodifiedClientSupported: false,
      catalogRename: 'session/modelCatalog -> models/catalog',
    },
    {
      id: 'ds-harness-remote',
      name: 'DSH Remote (ds-harness-remote E2EE Relay / WebRTC)',
      requiresExtraPlugin: true,
      installCommand: 'dsh plugin --profile web add ds-harness-remote',
      protocol: 'ds-harness-remote Noise_IK tunnel carrying standard DshClient Typert Remote RPC/streams',
      unmodifiedClientSupported: false,
      catalogRename: 'session/modelCatalog -> models/catalog',
    },
  ]),
})

/**
 * Verify that a live DSH 0.3.0-rc.1 profile has the services a remote client needs.
 */
export function inspectDshGoCompatibility(ctx) {
  const checks = {
    sessions: Boolean(ctx?.get?.('sessions')),
    agents: Boolean(ctx?.get?.('agents')),
    agentPresets: Boolean(ctx?.get?.('agentPresets')),
    llm: Boolean(ctx?.get?.('llm')),
    approval: Boolean(ctx?.get?.('approval')),
    userQuestions: Boolean(ctx?.get?.('userQuestions')),
    typertGateway: Boolean(ctx?.get?.('typertGateway')),
    sessionController: Boolean(ctx?.get?.('sessionController')),
  }
  const missing = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([k]) => k)
  return {
    compatible: missing.length === 0,
    checks,
    missing,
    upstream: UPSTREAM_DSH_GO,
  }
}
