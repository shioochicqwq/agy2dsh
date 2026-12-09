# DSH Go · official Remote (2026-12-09)
Scope: unmodified DSH Go → DSHarness Remote connection (not SSH) → ds-harness-remote host plugin → pinned DSH 0.2.3-alpha.3 + agy2dsh. Do not select Remote's standalone Antigravity backend: it does not exercise this adapter.

[Client capability matrix](https://github.com/ccch1mneyyy/dsh-go/blob/acda7284388d0da4ff2d71688e81a8ab7df0faac/docs/guide/en/03-engine-hosts.md) · [client README](https://github.com/ccch1mneyyy/dsh-go/blob/acda7284388d0da4ff2d71688e81a8ab7df0faac/README.en.md#features) · [server supported clients](https://github.com/liguobao/ds-harness-remote/blob/9ad3404468a3ca0937cf43758a379d57b31b9566/README.md#supported-clients). Sources consulted Dec 9; mutable upstream docs are not device build identifiers.

Host installs and enables both plugins before pairing. The app documents image-only attachments, no embedded WebUI in this connection type, and enable/disable only for plugin management. Image upload support is NOT evidence that delivered Markdown or historical revisions render. Use official host WebUI for settings and to cross-check artifact versions. A server-side adapter cannot add an embedded settings screen to this client.

End-to-end acceptance still open (no paired Android client). Record host package versions, app build/ABI, session ID and observed outcome for each:
1. Pair non-production host, enumerate all presets and model/effort values; select nondefault values and verify after reconnect.
2. Start each product mode, stream an answer and a tool result; disconnect mid-turn, resume same history; cancel, ensuring no duplicate execution.
3. For a harmless workspace edit, deny then inspect unchanged file; repeat with explicit one-time approval. Answer a user question. Cancel pending approval and reconnect.
4. Create and revise a Markdown plan. Inspect both revisions, submit feedback, deny then approve only the latest revision. Do not treat ordinary message text or image preview as a native delivery card.
5. Compact, confirm selected summary provider and unchanged main model, continue same logical session and inspect state after reconnect.
6. Capture actual Remote traffic or app screenshots without tokens/pairing codes. Direct Typert/HTTP tests are host-only evidence. No relay, production pairing or model exercised by this report.

**Offline official host-carrier probe (pass, not app E2E).** Ran [upstream unmodified TypeScript dispatcher](https://github.com/liguobao/ds-harness-remote/blob/9ad3404468a3ca0937cf43758a379d57b31b9566/packages/plugin/src/plugin-route-dispatcher.ts) under Node with --experimental-strip-types. Called createPluginRouteDispatcher with a fake authenticated peer and recording DSH shared Fetch handler; synthetic Markdown upload arrived byte-for-byte, peer identity was forwarded, and a pre-aborted second call rejected before another handler invocation. Server package version 0.6.10. No actual authenticated Remote connection, gateway backend, physical device or interactive tool permission was exercised. The synthetic upload demonstrates a carrier facility, not download/render support in DSH Go.
