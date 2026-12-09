# DSH Web settings integration (0.2.3-alpha.3)
Settings → Plugins → Installed → agy2dsh. The bundle owns a keyed `plugins.bundle.config` contribution, not an item in the official plugin list. It uses the host browser module loader, session model catalogue, shared React, SettingsForm, Menu, Switch and Button. No separate web application, iframe, custom stylesheet, patched DSH distribution, or copied component.

## Persistence and model selection
The active root Cordis row is named agy2dsh. The DSH settings service exposes only volatile schema leaves as an authenticated, revision-fenced form. One explicit Save writes all edited paths. A summary model change sets provider/model together. There is no separate effort field on the pinned engine; no nonfunctional effort control is presented. This uses the same Menu primitive and catalogue as upstream's subagent settings picker; invoking the composer picker directly would change the primary session model. English and Chinese dictionaries ship inside the browser module. Reuse of upstream components provides theme and layout styling; it is not evidence of a mobile visual test.

The host controls the executable and credential directories: the form deliberately cannot set either. Click **Open host DSH configuration** to ask the official settings controller to open the document in a native host editor; a headless host might not have an opener. Use the host terminal for CLI diagnostics (`agy2dsh check`) and interactive `agy acp --login`. No command is run merely by opening this page, and it does not read OAuth tokens. The page does not yet display live authentication/CLI diagnostics or initiate OAuth. It doesn't introduce a second permission editor. These limitations should be reported, not described as verified functionality.

Runtime behavior: adapter fallback preset does not override the DSH session creation dialog. Identity and disclosure apply at the next invocation, transport selection on a new ACP host, startup-composed fields on profile reload. Native/Preview summary defaults do not replace DSH Native scoped/third-party configuration. Verify reported effects against live host runtime before deployment.

## Upstream references
Pinned published sources:
- [Installed bundle slot contract](https://unpkg.com/@deepseek-ai/dsh-client-ui-plugin-manager@0.2.3-alpha.3/src/client/slot-contract.ts) and [renderer](https://unpkg.com/@deepseek-ai/dsh-client-ui-plugin-manager@0.2.3-alpha.3/src/client/PluginManagerPage.tsx).
- [Host roster scanner and revisioned browser resources](https://unpkg.com/@deepseek-ai/dsh-client-modules@0.2.3-alpha.3/src/index.ts).
- [Volatile forms](https://unpkg.com/@deepseek-ai/dsh-settings@0.2.3-alpha.3/src/schema.ts), [configuration controller](https://unpkg.com/@deepseek-ai/dsh-api-settings-controller@0.2.3-alpha.3/src/index.ts).
- [Official scoped settings picker](https://unpkg.com/@deepseek-ai/dsh-client-ui-settings-subagent@0.2.3-alpha.3/src/client/SubagentModelSelectionFields.tsx).

## Evidence and limits
The portable test exercises module registration, official dependencies, staging, atomic revision-fenced writes, unregister disposal and live reference reads with a simulated client. The integration probe in test/fixtures/verify-web-settings.mjs is designed for the real alpha.3 disposable profile: inspect the actual boot manifest, fetch the published revisioned script, describe the settings, mutate, reject stale edits, restore original state and reject an executable-path write. Neither test alone proves browser pixels, Google OAuth, mobile layout or live model behavior.

### Real host and rendered browser smoke
Verified on the pinned official alpha.3 runtime in an isolated temporary profile with Antigravity disabled. The actual boot graph advertises and serves the bundle, settings mutations persist and reject stale revisions and executable path writes, and the original settings are restored. Chromium opened the installed bundle, rendered the official form and staged an identity change without saving from the browser. Screenshots: [desktop, 1280 px](evidence/settings-desktop.png) and [mobile viewport, 390 px](evidence/settings-mobile.png). The desktop toast is from the disposable profile's default folder auto-creation, not a settings error. The mobile screenshot is browser emulation, not the native Android client.
