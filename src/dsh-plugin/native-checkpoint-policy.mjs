/**
 * Shared decision policy and DSH native interactive prompt when an AGY native
 * auto-checkpoint leaks through in low-risk original mode (`interceptNativeAutoCheckpoint: false`).
 *
 * Uses DSH 0.3.0-rc.2/rc.3's native `ctx.userQuestions.ask()` surface with
 * `intent: { kind: 'approval', ... }` (no custom frontend modal). In headless,
 * scheduled, subagent, `approval.policy === 'never'`, or other non-interactive
 * environments without a live answerer, deterministically falls back to
 * `'dsh-recompact'` so unattended runs never hang.
 */

export const NATIVE_CHECKPOINT_QUESTION_ID = 'agy-native-checkpoint-decision'
export const NATIVE_CHECKPOINT_HEADER = 'AGY 原生自动检查点'
export const NATIVE_CHECKPOINT_QUESTION =
  '检测到 AGY 原生自动检查点已触发，可能已按 10 KiB 截断历史或当轮用户消息'
export const OPTION_DSH_RECOMPACT = '使用 DSH 重新压缩'
export const OPTION_KEEP_AGY = '沿用本次 AGY 检查点'
export const NATIVE_CHECKPOINT_DETAIL =
  '请选择如何处理本次 AGY 原生自动检查点：\n' +
  `1. ${OPTION_DSH_RECOMPACT}：作废本次 AGY 原生会话，保留 DSH 侧完整原始历史，由 DSH 压缩器生成摘要后重建 SQLite 继续。\n` +
  `2. ${OPTION_KEEP_AGY}：接受 AGY 已生成的检查点继续热会话，并在 DSH 侧登记已确认边界，避免下一轮重复重建。`

/**
 * Build a durable boundary token identifying one user-confirmed AGY native
 * auto-checkpoint on a specific AGY conversation.
 */
export function makeAcceptedCheckpoint(conversationId, boundary, digest) {
  if (!conversationId) return null
  return {
    conversationId: String(conversationId),
    checkpointIndex: Number.isSafeInteger(boundary?.checkpointIndex) ? boundary.checkpointIndex : -1,
    startStepIndex: Number.isSafeInteger(boundary?.startStepIndex) ? boundary.startStepIndex : 0,
    generation: Number.isSafeInteger(boundary?.generation) ? boundary.generation : null,
    ...(typeof digest === 'string' && digest ? { digest } : {}),
  }
}

/**
 * Check whether an observed SQLite boundary belongs to an already-confirmed
 * AGY native auto-checkpoint on the same conversation.
 */
export function matchesAcceptedCheckpoint(accepted, conversationId, boundary) {
  if (!accepted || !conversationId || accepted.conversationId !== String(conversationId)) return false
  if (!boundary || boundary.classification !== 'checkpoint') return true
  const acceptedIdx = Number.isSafeInteger(accepted.checkpointIndex) ? accepted.checkpointIndex : -1
  const currentIdx = Number.isSafeInteger(boundary.checkpointIndex) ? boundary.checkpointIndex : -1
  if (acceptedIdx >= 0 && currentIdx >= 0) {
    return acceptedIdx === currentIdx && accepted.startStepIndex === boundary.startStepIndex
  }
  if (accepted.startStepIndex > 0 && boundary.startStepIndex > 0) {
    return accepted.startStepIndex === boundary.startStepIndex
  }
  return false
}

/**
 * Resolve how to handle an unacknowledged AGY native auto-checkpoint according
 * to `compactor.nativeCheckpointPolicy` (`'ask' | 'dsh-recompact' | 'keep-agy'`).
 *
 * Always resolves to `'dsh-recompact'` or `'keep-agy'`. Never throws or hangs
 * when no interactive frontend is attached.
 */
export async function resolveNativeCheckpointDecision({
  policy = 'ask',
  ctx,
  agent,
  session,
  signal,
} = {}) {
  if (policy === 'dsh-recompact') return 'dsh-recompact'
  if (policy === 'keep-agy') return 'keep-agy'
  if (signal?.aborted) return 'dsh-recompact'

  const getService = (key) => (typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key])
  const targetSession = session ?? agent?.session

  // Respect explicit unattended/non-interactive session approval policies.
  const approval = getService('approval')
  const approvalPolicy =
    (targetSession && typeof approval?.overrideOf === 'function' ? approval.overrideOf(targetSession) : undefined) ??
    approval?.config?.policy
  if (approvalPolicy === 'never') return 'dsh-recompact'

  // Delegated subagents cannot prompt a human directly.
  if (targetSession?.header?.origin === 'subagent') return 'dsh-recompact'

  const userQuestions = getService('userQuestions')
  if (!userQuestions || typeof userQuestions.ask !== 'function') return 'dsh-recompact'

  const liveAgent =
    agent ??
    (targetSession?.id ? getService('agents')?.get?.(targetSession.id) : undefined)
  if (!liveAgent) return 'dsh-recompact'

  try {
    const result = await userQuestions.ask({
      agent: liveAgent,
      signal,
      questions: [{
        id: NATIVE_CHECKPOINT_QUESTION_ID,
        header: NATIVE_CHECKPOINT_HEADER,
        question: NATIVE_CHECKPOINT_QUESTION,
        detail: NATIVE_CHECKPOINT_DETAIL,
        options: [
          {
            label: OPTION_DSH_RECOMPACT,
            description: '作废本次 AGY 原生会话，保留 DSH 侧完整原始历史，由 DSH 压缩器生成摘要后重建 SQLite 继续。',
          },
          {
            label: OPTION_KEEP_AGY,
            description: '接受 AGY 已生成的检查点继续热会话，并在 DSH 侧登记已确认边界，避免下一轮重复重建。',
          },
        ],
        intent: {
          kind: 'approval',
          approve: OPTION_DSH_RECOMPACT,
          reject: OPTION_KEEP_AGY,
        },
      }],
    })
    if (signal?.aborted) return 'dsh-recompact'
    const answers = result?.answers?.filter((item) => item?.id === NATIVE_CHECKPOINT_QUESTION_ID)
    if (answers?.length === 1 && answers[0].selected?.length === 1 && !answers[0].custom?.trim()) {
      if (answers[0].selected[0] === OPTION_KEEP_AGY) return 'keep-agy'
      if (answers[0].selected[0] === OPTION_DSH_RECOMPACT) return 'dsh-recompact'
    }
    return 'dsh-recompact'
  } catch {
    // Headless / scheduled / Remote Coding MCP / NO_PROVIDER / ASK_CANCELLED /
    // DELEGATED_CALLER / CALLER_NOT_LIVE -> fail safe to DSH recompaction.
    return 'dsh-recompact'
  }
}
