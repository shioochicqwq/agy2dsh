// Startup output may contain a one-use URL or provider diagnostics. Never emit
// the lines themselves. The fixed vocabulary is safe for host-run reporting.
const NATIVE_HANDOFF_REASONS = new Set([
  'handoff-ambient-conflict', 'handoff-unclassified',
  'route-mode-invalid', 'route-native-profile-path', 'route-native-compose-unavailable', 'route-native-default-not-effective',
  'route-parser-unavailable', 'credential-parser-unavailable', 'credential-parser-version',
  'route-patch-path', 'route-patch-open', 'route-patch-stat', 'route-patch-type', 'route-patch-mode',
  'route-patch-size', 'route-patch-read', 'route-yaml-schema', 'route-root-not-list',
  'route-root-id-missing', 'route-root-id-ambiguous', 'route-provider-name', 'route-provider-disabled',
  'route-config-type', 'route-api-key-reference', 'route-base-url-missing', 'route-base-url-type',
  'route-loopback-grammar', 'route-loopback-url', 'route-loopback-origin', 'route-localhost-lookup',
  'credential-file-path', 'credential-file-open', 'credential-file-stat', 'credential-file-type',
  'credential-file-mode', 'credential-file-size', 'credential-file-read', 'credential-vault-schema',
  'credential-ref-missing', 'credential-ref-format',
])

export function nativeHandoffReason(value) {
  return NATIVE_HANDOFF_REASONS.has(value) ? value : 'handoff-unclassified'
}

const RULES = [
  ['startup-native-credential-handoff', /STD_GATE=deepseek-native-in-memory-handoff-failed/i],
  ['setup-package-manager-missing', /spawn(?:Sync)? pnpm ENOENT|pnpm(?:\.mjs)?: not found|Missing existing host tool: pnpm/i],
  ['setup-pnpm-offline-artifact', /ERR_PNPM_NO_OFFLINE|absent from the store|cannot .*offline/i],
  ['setup-pnpm-option', /ERR_PNPM_CONFIG|Unknown option|unsupported package manager option/i],
  ['setup-pnpm-install', /ERR_PNPM_|pnpm add|package manager exited/i],
  ['setup-npm-pack', /npm (?:error|ERR!)|npm pack/i],
  ['setup-mount-guard', /verified writable scratch agents bind|read-only mount|bwrap:.*(?:mount|bind)/i],
  ['setup-account-home', /explicit disposable HOME|marked independent test HOME|uv_os_get_passwd/i],
  ['startup-required-plugin', /startup failed|required plugins? did not activate|plugin tree failed to load/i],
  ['startup-inactive-plugin', /failed plugins|entries? did not activate|waiting for services|failed to import/i],
  ['startup-module-resolution', /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|cannot find (?:package|module)|is not resolvable/i],
  ['startup-patch-or-schema', /invalid entry options|disabled expression failed|unknown patch target|failed to (?:parse|read) (?:patches|overlay|config)|(?:config|YAML) (?:schema|validation) error/i],
  ['startup-credential-loader', /credentials-local|\.credentials\.(?:yaml|yml)|file backed credential|credential (?:document|source)|owner.only/i],
  ['startup-storage-lock', /ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK|lock timeout|acquire.{0,36}lock|lockfile|\.credentials\.yaml\.lock/i],
  ['startup-migration', /migrat(?:e|ing|ion|ed).{0,100}(?:credentials|flat layout)|credentials.{0,100}migrat/i],
  ['startup-readonly', /EROFS|read-only file system/i],
  ['startup-permission', /EACCES|EPERM|permission denied|operation not permitted/i],
  ['startup-bwrap-or-namespace', /bwrap:|bubblewrap|cannot unshare|failed to unshare|user namespace|namespace creation/i],
  ['startup-listener-conflict', /EADDRINUSE|address already in use|EADDRNOTAVAIL/i],
  ['startup-launch-url-like', /https?:\/\/127\.0\.0\.1:\d+[^\s]*[?&]token=/i],
  ['startup-browser-handoff', /opening the default browser|could not open the default browser/i],
]

export function createWebStartupDiagnostics() {
  const states = { stdout: { bytes: 0, tail: '' }, stderr: { bytes: 0, tail: '' } }
  const tags = new Set()
  return {
    observe(channel, data) {
      const stream = states[channel]
      if (!stream) return
      stream.bytes += Buffer.byteLength(data)
      const scan = stream.tail + data.toString('utf8').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      for (const [label, rule] of RULES) {
        if (rule.test(scan)) tags.add(label)
      }
      for (const match of scan.matchAll(/STD_GATE=deepseek-native-in-memory-handoff-failed reason=([a-z-]+)(?=[\s'"])/g)) {
        tags.add('startup-native-' + nativeHandoffReason(match[1]))
      }
      stream.tail = scan.slice(-512)
    },
    summary(httpStatus) {
      const status = Number.isInteger(httpStatus) ? String(httpStatus) : 'unreachable'
      return `stdoutBytes=${states.stdout.bytes} stderrBytes=${states.stderr.bytes} loopbackHTTP=${status} hints=${[...tags].join(',') || 'none'}`
    },
  }
}
