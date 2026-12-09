# AGY Optimized Preview and offline review

## Decision

Keep E2 byte-for-byte unchanged and try a separate prompt arm, `agy-optimized-preview`. Do not compare a different prompt and a different tool roster in the same trial. Use the existing MCP process and permissions for the preview, no extra registry or policy engine.

| Reference | Adopt | Avoid |
|---|---|---|
| Pi edit and coding-agent guidance (pinned source in NOTICE) | Native reads, precise old-text matching, batched related edits, and a small validation loop | Porting its renderer/harness or replacing upstream DSH capabilities |
| AGY 1.5.26 native (DS report §§3–4) | An explicit collaboration and review contract; rich native harness as a control | Copying its full prompt into DSH or simulating approvals from prose |
| DSH alpha.3 official presets (DS report §2, regenerated from the npm distribution) | Restore stock plan mode, delegation, skill provider, shell guidance, and platform checks; let tools describe their own contracts | Deleting whole capability blocks to shrink the prompt |
| OMP ACP adapter (pinned source in NOTICE) | Keep provider-specific details at the transport boundary | Assuming OMP's 175-byte agent frontmatter is the native AGY prompt |
| Pareto/E2 (DS report §3) | Freeze the measured arm, keep batching and limited retries | Adopt the minimal guidelines as the product default or extrapolate quality from text length |

The preview covers evidence gathering, tool selection and repair, interpretation of exit status, verification, and reporting. E2 is the prompt-control arm; AGY Native is a separate reference for native features. A possible second arm can add bounded source search (`grep`/`glob`) if shell discovery causes measurable latency or errors, but should not be mixed into this comparison. DSH Native continues to receive the full upstream roster independently of this experiment.

## Follow-up protocol

Run the three presets in fresh, separate native ACP sessions on the same model, binary, effective permissions and pinned fixture commits. Run serially per AGY config root (the preexisting E2 overlay writes an MCP config); avoid reusing state or introducing real project secrets. Use paired AB/BA order and record pass/fail, input/output/cached usage, wall time, tool-call failures, avoidable repeats, and plan-review correctness. Compare effectiveness first, then cost; do not promote the preview based on prompt character count. No live benchmark was done here.

## Review notes

- Canonical presets and legacy session IDs are generated from the published alpha.3 source. Minimal's canonical configuration is upstream verbatim. Where Pi mounts, it replaces exactly one same-name registration; `apply_patch` stays intact. The loader's later profile/home/CLI layers can replace the entire generated config. Independent presets and compaction remain scoped.
- Identity substitution happens once on the resolved system string before ACP metadata and history reconciliation, never on user text. Only the Antigravity Gemini route's known DSH default is replaced. No AGY artifacts instructions are added to the DSH bridge.
- Artifacts use immutable DSH file snapshots and the native deliverable event, not model-visible messages, raw AGY data paths, new external endpoints or arbitrary HTML. Reads are limited to regular, single-link, bounded files under the active native UUID; only public sidecars count. Permission review sends `allow_once` only after an explicit, current review, and checks that the same bytes/metadata remain available before replying. Missing/ambiguous/revised plans or absent UI do not approve anything. No CLI directory permission is widened.
- Synthetic ACP and actual alpha.3 DSH HTTP/Typert entry points cover only the contracts observable without AGY. The RCM checkout had no AGY executable. Native AGY 1.5.26 permission/elicitation frames, actual plan mode entry, and end-to-end browser render on a live native turn remain acceptance gaps; no native mode switch or fictitious feedback response was added. The review bridge currently handles a named `exit_plan_mode` permission request rather than inventing handling for a hypothetical frame.
