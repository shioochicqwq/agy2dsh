# Dec 10: focused AGY Sonnet 429 diagnosis

Scope: one short text turn per route with the existing host login; no new acceptance framework, production deployment, compaction, or tool-use acceptance. Product checkout: `e79927e609aa4e7132299a895e8bc3030c55c279`, official DSH Web `0.2.3-alpha.3`. The current host executable self-reported AGY `1.5.28`; the earlier Standard incident was on `1.5.26`.

| Route | Observed |
| --- | --- |
| Stock AGY CLI | Host reported Sonnet success, process exit 0, 14,433 input and 19 output tokens. The exact stock CLI argv, active model acknowledgment, and binary hash were not retained, so this is not independent proof of an exact matched model request. |
| Official Web, AGY Native | Live catalogue showed eight models and included `claude-sonnet-5-5`. The model selector returned the exact ID; Web acknowledged the prompt, reached idle, and the committed assistant text matched `PING`. No retry 429 was captured. |
| Official Web, DSH Standard | The Standard preset and exact model were selected; `session/prompt` returned `accepted: true`. The first wait reported idle, but the committed assistant marker was **not verified**. No 429 was captured by the diagnostic. The terminal event, assistant-part counts and actual ACP launch arguments were not retained; do not count this as verified inference or yet a matched ACP request. |

The first Native model selection failed before admission with `session/model-unavailable` in the disposable environment. After attaching the working existing-login AGY wrapper and enabling the live catalog, model selection and inference worked; it was not evidence that Sonnet was removed from the catalog.

## Distinctions that matter

- Native passes the user turn into the native AGY loop. Standard uses the DSH ReactLoopAgent and, in the normal bridge path, starts a generated AGY bridge agent, attaches the DSH MCP tool catalogue, and appends the resolved DSH system prompt via ACP session metadata. Different context and tool declarations mean the same user text is not an identical provider request. The actual upstream HTTP request and error body were not captured.
- The Standard operator did not apply the planned private agents-directory mount. Read-only metadata showed the existing host bridge definition and directory timestamps predated this run; this is not a byte comparison. The reported wrapper allows Native-shaped ACP arguments; the source's expected Standard launch includes a custom bridge-agent argument and a distinct permission mode. Without the invocation trace we cannot establish whether the wrapper allowed the Standard child to start.
- The previous `1.5.26` Standard run did record a DSH retry classification of `RATE_LIMIT` / `429`. The original upstream error and backoff details were not retained. The code distinguishes AGY-streamed retry notices from a JSON-RPC error mapped to a generic label, but the old receipt does not distinguish which one was seen. The current run neither reproduces nor explains that event. The operator reported remaining Claude allowance (weekly 95.75%, five-hour 98.75%); **quota exhaustion is not established**.

No source behavior was changed. No additional model request was sent to recover deleted diagnostic scratch/logs.
