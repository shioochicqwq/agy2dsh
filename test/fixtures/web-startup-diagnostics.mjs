// Startup output may contain a one-use URL or provider diagnostics. Never emit
// the lines themselves. The fixed vocabulary is safe for host-run reporting.
const RULES = [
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
      stream.tail = scan.slice(-512)
    },
    summary(httpStatus) {
      const status = Number.isInteger(httpStatus) ? String(httpStatus) : 'unreachable'
      return `stdoutBytes=${states.stdout.bytes} stderrBytes=${states.stderr.bytes} loopbackHTTP=${status} hints=${[...tags].join(',') || 'none'}`
    },
  }
}
