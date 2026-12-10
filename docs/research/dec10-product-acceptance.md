# Dec 10 release acceptance: all mock routes and live AGY Native pass

Baseline: `ef11649`, DSH `0.2.3-alpha.3`, AGY `1.5.26`. Do not treat the bare ACP Sonnet result in [the prior report](./final-candidate-acp.md) as an agy2dsh result. The first real product Sonnet turn was through AGY Native, recorded below. No runtime upgrade, production plugin deployment, or account reconfiguration was performed.

## What changed

The Native and Optimized Preview ACP agent previously skipped an unadvertised selection; the DSH LLM bridge accepted an explicitly contradictory model acknowledgment. Both could send a prompt and attribute its output to the requested route. Both now stop before `session/prompt` on an advertised-model mismatch or a conflicting acknowledged active model. Native/Preview snapshot model selection for a turn, so changing the UI selection cannot retarget that turn or mislabel its pending events. When Native/Preview get no model selector, an explicitly selected nondefault model must be acknowledged before prompting. Old ACP responses that omit an acknowledgment are not independent proof of model routing.

The regular offline regression suite is still zero-model. A separate opt-in extension to the official Web host smoke exercises `session/create`, `session/selectModel`, `session/prompt` and `session/wait` over the authenticated DSH API, asserting exact output in a committed assistant message. Its wire-contract fixtures test matching and failure/cancellation behavior independently of the DSH installation. The smoke does not exercise model tools or approvals; it stops after the first failed wait or unexpected marker and requests cancellation without sending another prompt.

## Operator run, isolated test only

Use the already-installed exact alpha.3 runtime and existing AGY 1.5.26. The runtime directory must contain `node_modules/@deepseek-ai/dsh/lib/bin.js`; use the host's existing Node 24 and npm/pnpm. The command packs/installs the development plugin into a temporary DSH_HOME, starts DSH Web on loopback, disables auxiliary title generation and leaves production host actions off. The model catalogue handshake is permitted for Sonnet but does not send a prompt. The optional smoke admits at most one short user turn per requested mode; that is not a token cap.

Supply a **separate**, independently authenticated disposable AGY test HOME, with `.agy2dsh-disposable-profile` present, and an operator-controlled executable wrapper to run the pinned AGY in that environment. The wrapper must honor this isolation and `--version`; do not use the production HOME, bind/unlink production session or credential files, or route through a paid BYOK endpoint. This test intentionally does not arrange authentication. A profile marker is a preflight guard, not a sandbox; isolate filesystem and service access at the operator boundary.

```sh
AGY_BIN=/nonexistent \
AGY2DSH_DSH_ALPHA3_DIR=/path/to/existing/pinned-alpha3-app \
AGY2DSH_PRODUCT_PROBE=sonnet \
AGY2DSH_PRODUCT_AGY_WRAPPER=/path/to/isolated/agy-1.5.26-wrapper \
AGY2DSH_PRODUCT_TEST_HOME=/path/to/independent-test-home \
AGY2DSH_PRODUCT_ISOLATION_CONFIRMED=1 \
node --test test/dsh-alpha3-plugin-integration.test.mjs
```

Default: **AGY Native only**. To check all six product paths in an approved run, set `AGY2DSH_PRODUCT_MODES=agy-native,standard,ptc,minimal,cordis,agy-optimized-preview`. Creator's canonical ID is `cordis`. For a zero-live-usage run, supply an independently isolated real AGY wrapper wired only to the local deterministic Gemini endpoint and set `AGY2DSH_PRODUCT_PROBE=mock`. The two paths expect different markers. No experimental E2 prompt is submitted. For mock coverage, run each mode in a fresh test HOME and private network namespace to avoid native process state contention. In a sandbox, the current UID must have a resolvable account HOME distinct from the marked test HOME; use an isolated account record and empty home, not the working account's home.

### Explicit existing-login exception: AGY Native only

When the account owner explicitly authorizes a Sonnet turn using their existing AGY login, add `AGY2DSH_PRODUCT_EXISTING_LOGIN_NATIVE_ONLY=1` and `AGY2DSH_PRODUCT_MODES=agy-native`. The DSH test HOME, DSH_HOME, and workspace remain disposable. Only the wrapper starts the native binary with the already authorized login's HOME. It must allow only `--version` and `acp --stdio --sandbox --disable-telemetry`, refuse overlay, override, full-access, and login/logout flags, and use the existing pinned executable without auto-update. Do not read, copy or rebind credentials. Ordinary AGY session/cache and OAuth refresh state may be persisted by AGY under the existing profile; the test does not remove that state or edit production DSH config. Do not run this beside a conflicting AGY profile lock.

The provider is explicitly `antigravity-acp`, so this does not use the existing DSH API key and must not forward it. No installed AGY custom-agent overlay is needed for Native. Preview and the DSH-to-ACP bridge write AGY agent files and are not allowed through this exception; they need a separately isolated writable AGY state path before live testing.

### Standard: bounded real read/edit/check, manual compaction, and continuation

After the owner authorizes this separate workflow, use the pinned host toolchain from a clean checkout. Pass the existing AGY executable and login HOME plus the existing native DSH credentials file **by path**, not by value:

```sh
AGY2DSH_OPERATOR_APPROVED_EXISTING_LOGIN=1 \
  bash test/fixtures/run-standard-existing-login-host.sh \
  /pinned/alpha3-app /pinned/agy /existing/agy-home /existing/dsh/.credentials.yaml
```

The command uses a temporary DSH HOME/workspace and a private mount namespace. It redirects only the AGY bridge agent directory to disposable storage, keeps normal AGY native application state on its existing path, and makes the DSH credential file read-only. The pinned native DSH resolver alone opens that file, with watching disabled and no export of the key. A missing existing mount target or a credentials format needing migration is a stop condition; do not create production directories or migrate/copy the file for this smoke.

The Standard probe retains the installed tool roster, disables the Web-only `harness-dev-context` (known incompatible on the AGY upstream route) and background title generation in the test profile, and configures Standard's stock compactor for `deepseek-official/deepseek-flash`. It submits at most two small Sonnet user turns, runs the real Web `/compact` once between them, and requires successful durable tool results, byte-verifiable fixture change, and a correlated DeepSeek compaction summary before resuming the same session. Tool rounds can entail more than two provider invocations; the count is an admission limit, not a token cap. On any failed assertion the next phase is not sent. Set `AGY2DSH_STANDARD_PRODUCT_PROBE=tools` only when intentionally validating the first turn without summary/continuation (the last argument is ignored in that mode). For a zero-model startup check with the same full profile and read-only vault, use `AGY2DSH_STANDARD_PRODUCT_PROBE=preflight`. If startup fails to publish the authenticated Web entry, the test reports only fixed diagnosis tags, output byte counts, and whether the local listener responded. It never prints raw stdout/stderr or a launch token.

## Evidence and remaining gates

- The RCM sandbox has Node 24 but cannot read the exact DSH alpha.3 runtime or AGY 1.5.26. An available alpha.2 runtime is not a substitute. After the host bridge became available, a clean archive at `b07af5234d6b3f7c450a8565b11f4ffd2f800333` ran the **pinned official DSH 0.2.3-alpha.3 Web test** against its existing installation (Node 24.22.3, npm 11.19, pnpm 12.26): **1 passed, 0 failed, 0 skipped**. This covers local pack/install, authenticated Web API/settings and diagnostics checks, canonical/legacy and third-party preset session creation, and removal. The run used a disposable HOME/DSH_HOME, disabled live model discovery, selected only the Web test, and submitted no model prompts. No runtime download was needed. That run did not use AGY login or submit Sonnet.
- Offline: `AGY_BIN=/nonexistent AGY2DSH_DISABLE_LIVE_PROBE=1 node --test test/*.test.mjs`: 52 passed, 0 failed, 9 integration skips (missing runtime/binary). This includes the model guard, probe contract, transactional compaction, permissions and artifact fixtures, and WebUI host-action policy tests.
- The first real-AGY Web/mock attempt exited after about 90 ms with zero requests. The follow-up confirmed that the isolated process lacked a resolvable account HOME. With an isolated UID record, separate test HOME, and a private network namespace, the retry passed.
- **Official Web product path, real AGY 1.5.26 with local Gemini mock: 6/6 passed.** AGY Native, AGY Optimized Preview, DSH Standard, PTC, Minimal, and Creator (`cordis`) each completed with Node exit 0 and the exact committed assistant marker `MOCK_AGY_BYOK_OK`. AGY Native's successful run took 15.8 seconds. Each mode used a fresh test HOME and isolated network namespace; there were two localhost requests per mode, **12 total**, no external requests, and no real model usage. The five follow-up modes passed without retries. This verifies the official route from DSH session RPCs through the real AGY binary to the deterministic response, not Sonnet. The prompt explicitly requested no tools, so this does not verify tool execution, compaction, artifacts, permissions, approval, cancellation, or resume.
- **Live Sonnet 5.5 through AGY Native: passed.** A clean archive of `1e046d3dffd232425318c94a34a244b9ef4e0527` submitted one real prompt via official DSH Web alpha.3 and AGY 1.5.26, using the owner's authorized existing native AGY login. Node exit 0; **1 passed, 0 failed, 0 skipped**; 23.209 seconds. The committed assistant text matched `ACP_PRODUCT_OK` exactly (`reason: idle`, `markerMatched: true`, `authScope: existing-login-native-only`). DSH installation and config were temporary; no DSH API key was forwarded, no explicit OAuth/profile rewrite was performed, and no other mode was submitted. This is a single no-tool text turn, not a tool or recovery acceptance run.
- Earlier branch evidence establishes one real **bare ACP** Sonnet turn and three adapter-boundary mock checks. The earlier bare turn, the six Web/mock turns, and the live AGY Native product turn above are separate results.
- Still **release-blocking**: real Sonnet through the five remaining product paths (Preview and DSH Standard/PTC/Minimal/Creator), stock and third-party tool execution; manual/auto/cross-provider compaction plus task continuation; live permissions, artifacts, plan approval, cancellation and resume; and authorized install/update/login and edit-tool selection in the official WebUI. Keep those runs separate from the one-marker smoke and use isolated fixtures, accounts and state. Android, large benchmarks and production changes were deliberately excluded.
