# Antigravity adapter: host actions in DSH Web

Install the bundle in the official DSH 0.2.3-alpha.3 Web profile. Open the adapter under installed plugins in Settings. Status is read from the authenticated DSH host connection. It reports binary availability, source and a version where known, cached Google sign-in state, and the expected MCP channel. It never returns account identifiers, credential filenames, environment variables, commands, or raw child-process output.

## Explicit host opt-in

Host-side actions are disabled by default. A host administrator can configure the **DSH Web host process** (not a browser setting) with, for example:

```sh
export AGY2DSH_WEB_ACTION_ORIGIN=https://dsh.example.org
export AGY2DSH_WEB_ACTIONS=version,install,update,login
```

Use the actual browser origin exactly (no trailing slash, path or wildcard). HTTPS is required outside loopback. Only enable the actions needed. The authenticated endpoint additionally checks the request shape and origin; it accepts no executable, command, provider endpoint, or configuration path from the browser. Reload the host process after changing this operator policy. On multi-user or shared hosts, do not opt in unless all browser principals authorized by that DSH host may run these fixed actions.

- **version**: allow the host to run the already configured/detected executable with only `--version` and a bounded timeout. Without this opt-in, the managed install record can still supply a version, but other installed versions are shown as unprobed.
- **install / update**: installs only when no executable is already available. Updates only the plugin's own managed installation, never an executable selected by host configuration or PATH. Uses the official manifest, pinned download hostname, SHA-512 verification, a disk headroom check, and atomic active-record replacement. A live ACP process keeps its current binary; a new process uses the selected version. This action does not pin a new AGY version for service deployment.
- **login**: starts the existing interactive `agy acp --login` in the DSH administrator's attached host terminal, only when that terminal supports interaction. Complete the official Google flow there. OAuth prompts and any device code remain on that terminal. Headless deployments do not expose the button; use the host terminal's `agy2dsh auth login` instead. The WebUI does not broker, copy, display, or forward OAuth credentials.

## File edit selection

The Settings form writes `enhancements.fileEditBackend` to the official DSH configuration. This applies on a profile reload to Standard, PTC, Creator and their legacy aliases:

- `pi` (default): Pi batch `edit`, plus all unaffected stock filesystem tools.
- `stock`: official DSH `edit`.
- `external`: no `edit` registered by this bundle. Use when a third-party plugin owns that name.

Stock `apply_patch` is retained for all three choices. Minimal and independent custom presets are not patched. A later full profile override keeps normal Cordis precedence. The package also includes `scripts/generate-presets.mjs`; `--stock-edit-overlay` emits an upstream-equivalent stock edit composition when a profile owner prefers declarative override.
