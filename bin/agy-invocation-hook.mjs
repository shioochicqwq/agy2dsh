import { createConnection } from 'node:net'

// AGY command hook. Do not log or forward prompts, transcript paths, arguments
// or tool output. Outside an opted-in worker the hook has no effect.
async function handle(path) {
  let input = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) input += chunk
  if (!path) return
  const { conversationId, hookEventName, toolCall, invocationNum, terminationReason, fullyIdle } = JSON.parse(input)
  if (!['PostToolUse', 'PreInvocation', 'Stop'].includes(hookEventName)) return
  const socket = createConnection(path)
  socket.setTimeout(90_000, () => socket.destroy())
  socket.write(JSON.stringify({ conversationId, hookEventName, id: toolCall?.id, name: toolCall?.name,
    invocationNum, terminationReason, fullyIdle }) + '\n')
  let reply = ''
  try {
    for await (const chunk of socket) reply += chunk
  } catch { /* an admitted invocation requires an explicit release */ }
  if (hookEventName === 'PreInvocation' && reply.startsWith('hold\n') && reply !== 'hold\n{}') {
    return { terminationBehavior: 'terminate' }
  }
}

const response = await handle(process.env.AGY2DSH_INVOCATION).catch(() => undefined)
process.stdout.write(JSON.stringify(response ?? {}))
