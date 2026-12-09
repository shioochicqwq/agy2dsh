const REVIEW_ID = 'agy-native-plan-review'
const APPROVE = 'Approve'
const KEEP_PLANNING = 'Keep planning'
const CANCEL = { outcome: { outcome: 'cancelled' } }

export function isNativePlanPermission(params) {
  return params?.toolCall?.name === 'exit_plan_mode'
}

const select = (option) => ({ outcome: { outcome: 'selected', optionId: option.optionId } })

/** Only translate a live upstream permission request. Metadata is never approval. */
export async function reviewNativePlan({ params, artifacts, ask, signal, isCurrent, readAgain }) {
  const options = Array.isArray(params.options)
    ? params.options.filter((o) => typeof o?.optionId === 'string' && o.optionId.length > 0)
    : []
  const approve = options.find((o) => o.kind === 'allow_once')
  const reject = options.find((o) => o.kind === 'reject_once')
  const declined = reject ? select(reject) : CANCEL
  if (!approve || !ask || !isCurrent() || signal.aborted) return declined

  const raw = params.toolCall?.rawInput
  const explicit = typeof raw?.plan === 'string' ? raw.plan.trim() : undefined
  const reference = raw?.planName ?? raw?.plan_name
  const candidates = artifacts.filter((file) => file.requestFeedback && (
    explicit ? file.markdown.trim() === explicit
      : typeof reference === 'string' && file.name === reference
  ))
  // Do not guess which plan to approve if the request and current artifact
  // observations disagree, or if there are multiple plausible artifacts.
  if (candidates.length !== 1) return declined
  const [artifact] = candidates

  try {
    const answer = await ask({
      signal,
      questions: [{
        id: REVIEW_ID,
        header: 'Plan review',
        question: 'Approve this Antigravity plan?',
        detail: artifact.markdown,
        options: [
          { label: APPROVE, description: 'Allow this plan once.' },
          { label: KEEP_PLANNING, description: 'Do not approve. You can send revision feedback in chat.' },
        ],
        intent: { kind: 'plan-review', approve: APPROVE, callId: params.toolCall?.toolCallId },
      }],
    })
    const answers = answer?.answers?.filter((item) => item?.id === REVIEW_ID)
    if (answers?.length !== 1 || answers[0].selected?.length !== 1 ||
        answers[0].selected[0] !== APPROVE || answers[0].custom !== undefined ||
        signal.aborted || !isCurrent()) return declined
    const current = await readAgain()
    const unchanged = current.some((item) => item.name === artifact.name && item.revision === artifact.revision)
    return unchanged && !signal.aborted && isCurrent() ? select(approve) : declined
  } catch {
    return declined
  }
}
