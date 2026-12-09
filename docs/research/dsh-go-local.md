# DSH Go · on-device Local (2026-12-09)
Separate target: Android → DSH Go Ubuntu/PRoot → Node + pinned DSH → agy2dsh → Linux ARM64 AGY subprocess. No Remote host needed; a live model and OAuth still require provider connectivity. [Upstream installation and runtime](https://github.com/ccch1mneyyy/dsh-go/blob/acda7284388d0da4ff2d71688e81a8ab7df0faac/README.en.md#install). Use the default compatible PRoot startup; a successful Termux, desktop Linux or direct-start run is not device acceptance.

From a copy of this checkout inside the app runtime, run `node scripts/dsh-go-local-preflight.mjs` with AGY_BIN pointing to the installed executable. It checks Linux ARM64, actual in-memory SQLite query, executable version exit status, and child stdio. It neither reads tokens nor invokes a model. It is not an ACP handshake, PRoot detector, OAuth confirmation or sandbox test.

Device queue (record app build, ABI, AGY/Node/DSH versions and results):
- Install plugin under the app's DSH profile, verify discovery, update and uninstall/reinstall without deleting private state. Open official settings in local WebUI; record locale/theme.
- Launch version and ACP initialization, verify stdio framing, loopback MCP socket, working directory and writable session storage. Never assume PRoot is a security boundary.
- Sign in through native Google flow with owner present; cold-start, verify login state without logging credentials. Test denied/cancelled auth.
- Check write denial, accepted scoped edits, shell cancellation; manual/automatic compression and model persistence; stop/resume under screen lock, background kill and cold restart. Verify work survives, pending approvals never replay, files are not duplicated.
- Local diagnostics/test-host mocks are not Android validation; no paired device, app-runtime ACP, OAuth, APK or lifecycle was tested here. No Android runtime redesign.
