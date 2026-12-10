import test from 'node:test'
import assert from 'node:assert/strict'
import { createWebStartupDiagnostics } from './fixtures/web-startup-diagnostics.mjs'

test('startup diagnostics identify split boot failures without emitting secrets or original lines', () => {
  const d = createWebStartupDiagnostics()
  d.observe('stderr', Buffer.from('credentials-local: legacy flat layout requires migra'))
  d.observe('stderr', Buffer.from('tion: .credentials.yaml.lock EROFS extra=synthetic-secret\n'))
  d.observe('stderr', 'ERR_MODULE_NOT_FOUND: fake-private-path\n')
  d.observe('stdout', 'http://127.0.0.1:37532/?token=synthetic-private-ticket\n')
  d.observe('stderr', 'STD_GATE=deepseek-native-in-memory-handoff-failed reason=route-root-id-missing\n')
  d.observe('stderr', 'STD_GATE=deepseek-native-in-memory-handoff-failed reason=untrusted-synthetic-private-name\n')
  const text = d.summary(401)
  assert.match(text, /stdoutBytes=\d+ stderrBytes=\d+ loopbackHTTP=401/)
  for (const name of ['credential-loader', 'migration', 'storage-lock', 'readonly', 'module-resolution', 'launch-url-like', 'native-route-root-id-missing', 'native-handoff-unclassified']) {
    assert.ok(text.includes('startup-' + name), `missing fixed tag ${name}`)
  }
  for (const privateText of ['synthetic-secret', 'synthetic-private-ticket', 'fake-private-path', '127.0.0.1', '.credentials.yaml', 'untrusted-synthetic-private-name']) {
    assert.ok(!text.includes(privateText), 'diagnostic emitted raw startup content')
  }
})
