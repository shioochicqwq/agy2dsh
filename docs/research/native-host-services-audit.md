# Native ACP agents on the DSH alpha.3 host

## Product ownership

| Mode | Loop/prompt/tools | Compaction | Permissions |
|---|---|---|---|
| AGY Native | Original AGY ACP; no `--agent` override | Scoped upstream DSH engine and command | DSH session policy + ACP translation |
| DSH Native | Actual DSH ReactLoopAgent and ToolRegistry. ACP only runs inference and uses the existing parked MCP calls as boundaries. | Unmodified preset-selected DSH engine | Original DSH execution path |
| AGY Optimized Preview | AGY ACP loop; separate Preview prompt and E2-derived tool surface | Same scoped upstream DSH engine and command as AGY Native | Same DSH session policy and ACP translation as AGY Native |
| Frozen E2 (experiment) | Original checkpoint fixture/prompt and tool surface | Experimental native behavior, not an alternate production mode | Frozen launch behavior |

### Compaction

Product ACP agents mirror DSH user/assistant messages, tool calls/results, and the selected request route into the canonical DSH session. The preset scope mounts the actual `BasicCompactionEngine` and upstream `/compact`, not a reimplemented summarizer. The completed native step calls scoped `compactIfNeeded(agent, "pressure", signal)` while the owning DSH turn is still open. The official manual entry uses `compactNow` and the agent's idle maintenance fence. DSH determines token pressure and retention from the *mirrored* surface, not hidden AGY instructions. Independent provider/model configuration reuses upstream `summarizationProvider` and `summarizationModel` (native preset mount defaults from the root config; configuring DSH Native/independent presets still uses the official engine's own config). Alpha.3 has no supported summarizer reasoning-effort field or generic stream middleware; no separate route was invented.

A successful DSH compaction writes its surface and durable history first. On the next turn, only an explicit ACP capability for system append enables rotation: bootstrap a distinct candidate without a model turn, quote the DSH checkpoint and retained history as old data, sync the original AGY model and effort, then atomically persist the new native ID. Failure keeps the original ID and reopens/retries normally; candidate cleanup closes its ACP handle, not data. The DSH compaction remains discoverable in its own log. The safety cap, retained media, unavailable protocol support, active native background jobs, or failed candidate setup/persistence all prevent replacing the native ID. The measured occupancy is not artificially reset to zero. AGY's internal limit hint `100%` remains **unverified on real ACP**, and DSH cannot guarantee that its own pressure policy always triggers first.

### Permissions

ACP reads the same `sandboxPolicy.resolve({session})` used by native DSH tools and checks it at the next turn; a launch policy change reopens the existing native session instead of resetting it. Incoming permissions use stock `ApprovalService.request` with the real `toolName` field and accept only `allowed-once`; denial, cancel, missing approver, and late replies never form a grant. If the deployment combines full filesystem mode with ask, the bridge remains more restrictive rather than bypassing asks. Read-only refuses AGY launch without a configured OS sandbox. In workspace-write mode, native AGY's own sandbox and optional bubblewrap are still responsible for execution, not DSH ToolRegistry or a claim of identical OS isolation. In-flight ACP operations do not retroactively change filesystem grants when the DSH picker changes.

### Composition and provenance

The canonical preset generation stays byte-for-byte unchanged from the first task apart from the explicitly separate newly mounted AGY Native/Preview scope. Alpha.3 offers the effective ToolDefinition, but does not identify the plugin owning it through the public ToolsService. The adapter observes registrations through Cordis's scoped service accessor, records the exact definitions originating from the pinned host plugin callbacks, and defaults only those secondary stock tools to lazy in Standard. A third-party definition that wins the scope never inherits that default by name. Explicit `deferLoading` takes priority; missing provenance stays eager. Same-scope duplicate tools fail at Cordis registration; no parallel registry masks or overrides them. Emit the official stock-edit profile patch with `node scripts/generate-presets.mjs <dsh-web-app-package-dir> --stock-edit-overlay`. Profile/home/CLI precedence remains unchanged.

### Native Artifacts and identity

Snapshots and history continue using DSH attachments, deliverables, and stored event IDs. A plan authorization must originate in the current native ACP session and match the exact plan text or an explicit named artifact; marking a file as requesting feedback never grants consent. A disappeared/updated artifact or cancelled request invalidates the decision before the upstream reply. No fabricated plan approval, mode-entry or comment wire command. Preview applies the pinned identity to Antigravity Gemini, never Claude, and requires a new session to cross identity families safely; DSH Native still applies its exact-persona replacement only at the provider boundary. The E2 fixture is untouched.

### Verification limits

Offline tests cover late/missing permission answers, the native request mapping, conditional model hint, scoped pressure dispatch, candidate commit and persistence rollback, explicit tool deferral, and artifact binding. The real AGY ACP permission/plan frames, exact handling of the append metadata, host filesystem isolation, and internal auto-compaction need binary/device checks. None are represented by mock success.
