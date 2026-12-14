# Native ACP agents on DSH 0.3.0-rc.2

## Product ownership

| Mode | Loop/prompt/tools | Compaction | Permissions |
|---|---|---|---|
| AGY Native | Original AGY ACP; no `--agent` override | Scoped upstream DSH engine and command | DSH session policy + ACP translation |
| DSH Native | Actual DSH ReactLoopAgent and ToolRegistry. ACP only runs inference and uses the existing parked MCP calls as boundaries. | Unmodified preset-selected DSH engine | Original DSH execution path |
| AGY Optimized Preview | AGY ACP loop; separate Preview prompt and E2-derived tool surface | Same scoped upstream DSH engine and command as AGY Native | Same DSH session policy and ACP translation as AGY Native |
| Frozen E2 (experiment) | Original checkpoint fixture/prompt and tool surface | Experimental native behavior, not an alternate production mode | Frozen launch behavior |

### Compaction

Product ACP agents mirror messages, tool calls and results, and the selected route into the DSH session. The preset scope mounts the upstream `BasicCompactionEngine`. A completed native step calls scoped `compactIfNeeded(agent, "pressure", signal)` while the owning DSH turn is open. Manual compaction uses `compactNow` and the agent's idle maintenance fence. DSH measures pressure from the visible history. The engine selects its own `summarizationProvider` and `summarizationModel` independently of the main route.

After DSH commits a replacement surface, the agent validates the retained history and attachments before switching to a distinct ACP session. The next real prompt carries the checkpoint as history. No bootstrap model turn is needed. A failed candidate setup keeps the previous binding. Once tools have run, DSH keeps their results and rebuilds from that history. AGY's `100%` internal limit hint remains **unverified on real ACP**. DSH cannot guarantee that its own pressure policy always triggers first.

### Permissions

ACP reads the same `sandboxPolicy.resolve({session})` used by native DSH tools and checks it at the next turn; a launch policy change reopens the existing native session instead of resetting it. Incoming permissions use stock `ApprovalService.request` with the real `toolName` field and accept only `allowed-once`; denial, cancel, missing approver, and late replies never form a grant. If the deployment combines full filesystem mode with ask, the bridge remains more restrictive rather than bypassing asks. Read-only refuses AGY launch without a configured OS sandbox. In workspace-write mode, native AGY's own sandbox and optional bubblewrap are still responsible for execution, not DSH ToolRegistry or a claim of identical OS isolation. In-flight ACP operations do not retroactively change filesystem grants when the DSH picker changes.

### Composition and provenance

The canonical preset generation stays byte-for-byte unchanged from the first task apart from the explicitly separate newly mounted AGY Native/Preview scope. Alpha.3 offers the effective ToolDefinition, but does not identify the plugin owning it through the public ToolsService. The adapter observes registrations through Cordis's scoped service accessor, records the exact definitions originating from the pinned host plugin callbacks, and defaults only those secondary stock tools to lazy in Standard. A third-party definition that wins the scope never inherits that default by name. Explicit `deferLoading` takes priority; missing provenance stays eager. Same-scope duplicate tools fail at Cordis registration; no parallel registry masks or overrides them. Emit the official stock-edit profile patch with `node scripts/generate-presets.mjs <dsh-web-app-package-dir> --stock-edit-overlay`. Profile/home/CLI precedence remains unchanged.

### Native Artifacts and identity

Snapshots and history use DSH attachments, deliverables, and stored event IDs. A plan authorization must originate in the current ACP session and match the exact plan text or an explicit named artifact. A changed artifact or cancelled request invalidates the decision before the upstream reply. The active worker's data directory determines where to look for its artifacts and tasks.

Preview applies the configured generic identity for `antigravity-acp` and its own opening for other providers. A change of identity rotates the internal ACP projection at the turn boundary. The DSH session stays open. Both AGY modes append the scoped DSH persona through ACP. DSH Native applies its exact-persona replacement at the provider boundary. Frozen E2 retains its original launch path.

### Verification limits

With AGY 1.5.28 and DSH rc.2, the opt-in live fixture verified persona delivery at the external adapter, a real Preview edit approval, tool results, manual compaction, cancellation and route selection. Native plan review, Windows host confinement and AGY internal auto-compaction still require separate checks.
