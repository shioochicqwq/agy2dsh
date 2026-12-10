#!/usr/bin/env bash
# Operator-only existing-account smoke. No model request before mount/preflight checks.
set -Eeuo pipefail
set +x
umask 077
phase=runner-entered
printf 'STD_EARLY=%s\n' "$phase"
mark() { phase=$1; printf 'STD_EARLY=%s\n' "$phase"; }
gate() { printf 'STD_GATE=%s\n' "$1" >&2; exit 2; }
trap 'rc=$?; printf "STD_RUNNER_FAIL phase=%s status=%s\n" "$phase" "$rc" >&2' ERR

if [[ $# != 4 || ! ${AGY2DSH_OPERATOR_APPROVED_EXISTING_LOGIN:-} == 1 ]]; then
  echo 'Usage (explicit operator opt-in required): run-standard-existing-login-host.sh ALPHA3_APP AGY_BIN AGY_LOGIN_HOME DSH_CREDENTIALS_FILE' >&2
  exit 2
fi
stage=${AGY2DSH_STANDARD_PRODUCT_PROBE:-full}
[[ $stage == preflight || $stage == full || $stage == tools ]] || { echo 'Expected preflight, tools or full' >&2; exit 2; }
route_mode=${AGY2DSH_STANDARD_EXISTING_DEEPSEEK_ROUTE_MODE:-loopback}
[[ $route_mode == loopback || $route_mode == official-default ]] || gate deepseek-route-mode-invalid
if [[ $stage == full ]]; then
  [[ ${AGY2DSH_STANDARD_EXISTING_DEEPSEEK_ROUTE_CONFIRMED:-} == 1 ]] || gate deepseek-existing-route-unverified
  if [[ $route_mode == official-default ]]; then
    [[ ${AGY2DSH_STANDARD_OFFICIAL_DEFAULT_ENV_VERIFIED:-} == 1 ]] || gate deepseek-official-default-env-unverified
  fi
fi
for cmd in node npm bwrap python3; do
  command -v "$cmd" >/dev/null || gate "toolchain-$cmd-missing"
done
node_bin=$(realpath -e -- "$(command -v node)") || gate toolchain-node-path
pnpm_entry=
pnpm_exe=
if [[ -n ${AGY2DSH_STANDARD_PNPM_ENTRY:-} ]]; then
  pnpm_entry=$(realpath -e -- "$AGY2DSH_STANDARD_PNPM_ENTRY") || gate toolchain-pnpm-entry-missing
  [[ -r $pnpm_entry && -f $pnpm_entry && $pnpm_entry == *.mjs ]] || gate toolchain-pnpm-entry-invalid
else
  pnpm_exe=$(command -v pnpm) || gate toolchain-pnpm-missing
  [[ -x $pnpm_exe && $pnpm_exe == /* ]] || gate toolchain-pnpm-path-invalid
fi
mark toolchain-ready
runtime=$(realpath -e -- "$1") || gate dsh-runtime-path-missing
real_agy=$(realpath -e -- "$2") || gate agy-executable-path-missing
login_home=$(realpath -e -- "$3") || gate agy-login-home-missing
root=$(realpath -e -- "$login_home/.gemini") || gate agy-root-path-missing
[[ -r $runtime/node_modules/@deepseek-ai/dsh/lib/bin.js && -x $real_agy ]] ||
  gate pinned-runtime-or-executable-missing

# Mount destinations must already exist. Do not mkdir or copy anything in the
# owner profile. A symlinked state directory also requires separate inspection.
[[ -d $root/antigravity-cli && -d $root/config/agents &&
   $(realpath -e -- "$root/antigravity-cli") == "$root/antigravity-cli" &&
   $(realpath -e -- "$root/config/agents") == "$root/config/agents" ]] ||
  gate agy-mount-targets-missing

vault=
active_web_patch=
if [[ $stage != tools ]]; then
  vault=$(realpath -e -- "$4") || gate credential-path-missing
  [[ -f $vault && -r $vault ]] || gate credential-path-unreadable
  mode=$(stat -c '%a' -- "$vault") || gate credential-mode-unavailable
  [[ $mode =~ ^[0-7]{3,4}$ ]] && (( (8#$mode & 077) == 0 )) || gate credential-not-owner-only
  [[ ${AGY2DSH_STANDARD_ACTIVE_WEB_PATCH:-} == /* ]] || gate configured-web-patch-required
  active_web_patch=$(realpath -e -- "$AGY2DSH_STANDARD_ACTIVE_WEB_PATCH") || gate configured-web-patch-missing
  [[ -f $active_web_patch && -r $active_web_patch ]] || gate configured-web-patch-unreadable
fi

mark existing-mount-paths-ready
corepack_home=${COREPACK_HOME:-$login_home/.cache/node/corepack}
# Use a fresh known writable mount, not an inherited stale TMPDIR.
scratch=$(mktemp -d /tmp/agy2dsh-standard-host.XXXXXX) || gate scratch-create-failed
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch"/{bin,home,agents,tmp,cache,data,state,run,config,npm-cache,pnpm-home,pnpm-store}
touch "$scratch/home/.agy2dsh-disposable-profile"
receipt="$scratch/standard-receipt.ndjson"
: > "$receipt"
receipt_output=${AGY2DSH_STANDARD_RECEIPT_OUTPUT:-}
if [[ -n $receipt_output ]]; then
  [[ $receipt_output == /* ]] || gate receipt-output-not-absolute
  # Caller chooses a new output path. Never replace a prior result or follow
  # a symlink, and bind only the newly created non-secret evidence file.
  python3 - "$receipt_output" <<'PYRECEIPT' || gate receipt-output-not-new
import os, sys
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
os.close(fd)
PYRECEIPT
fi

# The usual ACP child has a restricted inherited environment. The wrapper
# conveys only known paths, no keys. Preserve the product's compaction hint.
python3 - "$scratch" "$real_agy" "$login_home" "$root" "$node_bin" "$pnpm_entry" "$pnpm_exe" <<'PY'
import pathlib, shlex, sys
d, binary, home, root, node, pnpm_entry, pnpm_exe = sys.argv[1:]
shim = pathlib.Path(d) / 'bin' / 'pnpm'
command = [node, pnpm_entry] if pnpm_entry else [pnpm_exe]
shim.write_text('#!/bin/sh\nexec ' + shlex.join(command) + ' "$@"\n')
shim.chmod(0o700)
p = pathlib.Path(d) / 'agy-wrapper'
fixed = ('/usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 AGY_CLI_DISABLE_AUTO_UPDATE=1 HOME=' +
         shlex.quote(home) + ' TMPDIR=' + shlex.quote(d + '/tmp') +
         ' AGY_CLI_AUTO_COMPACT_OVERRIDE="${AGY_CLI_AUTO_COMPACT_OVERRIDE-}" ' + shlex.quote(binary))
p.write_text("""#!/bin/sh
set -eu
case "$#" in
  1) [ "$1" = --version ] || exit 2 ;;
  6) [ "$1/$2/$3/$4/$5" = 'acp/--stdio/--sandbox/--disable-telemetry/--gemini-dir' ] &&
     [ "$6" = ROOT_VALUE ] || exit 2 ;;
  8) [ "$1/$2/$3/$4/$5/$6/$7" = 'acp/--stdio/--dangerously-skip-permissions/--disable-telemetry/--agent/agy2dsh-bridge/--gemini-dir' ] &&
     [ "$8" = ROOT_VALUE ] || exit 2 ;;
  *) exit 2 ;;
esac
""".replace('ROOT_VALUE', shlex.quote(root)) + 'exec ' + fixed + ' "$@"\n')
p.chmod(0o700)
PY
mark scratch-shims-ready

# Only generated bridge definition and disposable DSH files are redirected.
# AGY's ordinary native state is writable at its original path; DSH's
# credential vault is resolved through the native loader on a read-only mount.
isolation=(--ro-bind / /
  --dev /dev --proc /proc --die-with-parent
  --bind "$scratch" "$scratch"
  --bind "$root/antigravity-cli" "$root/antigravity-cli"
  --bind "$scratch/agents" "$root/config/agents")
if [[ -n $vault ]]; then
  isolation+=(--ro-bind "$vault" "$vault" --ro-bind "$active_web_patch" "$active_web_patch")
fi
if [[ $stage == preflight ]]; then isolation+=(--unshare-net); fi
if [[ -n $receipt_output ]]; then isolation+=(--bind "$receipt_output" "$receipt"); fi

mark namespace-requested
status=0
bwrap "${isolation[@]}" -- env -u DEEPSEEK_API_KEY -u DEEPSEEK_BASE_URL \
  -u AGY2DSH_STANDARD_PRIVATE_NATIVE_VAULT -u AGY2DSH_STANDARD_PRIVATE_NATIVE_VALIDATE_ONLY \
  -u AGY2DSH_STANDARD_PRIVATE_ACTIVE_WEB_PATCH -u AGY2DSH_STANDARD_PRIVATE_ROUTE_KEY \
  -u AGY2DSH_STANDARD_PRIVATE_ROUTE_MODE \
  -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy -u NODE_USE_ENV_PROXY \
  -u AGY2DSH_PRODUCT_EXISTING_LOGIN_NATIVE_ONLY -u AGY2DSH_STANDARD_RECEIPT_OUTPUT \
  -u AGY2DSH_TEST_CHROME -u AGY2DSH_TEST_SCREENSHOTS -u NODE_TEST_CONTEXT -u NODE_OPTIONS -u NODE_PATH \
  PATH="$scratch/bin:$PATH" AGY2DSH_EXPECTED_PNPM_SHIM="$scratch/bin/pnpm" \
  HOME="$scratch/home" TMPDIR="$scratch/tmp" TMP="$scratch/tmp" TEMP="$scratch/tmp" XDG_CACHE_HOME="$scratch/cache" \
  XDG_DATA_HOME="$scratch/data" XDG_STATE_HOME="$scratch/state" XDG_RUNTIME_DIR="$scratch/run" \
  XDG_CONFIG_HOME="$scratch/config" PNPM_HOME="$scratch/pnpm-home" \
  COREPACK_HOME="$corepack_home" COREPACK_ENABLE_NETWORK=0 COREPACK_DEFAULT_TO_LATEST=0 \
  npm_config_cache="$scratch/npm-cache" npm_config_store_dir="$scratch/pnpm-store" npm_config_offline=true \
  AGY_BIN=/nonexistent AGY2DSH_DSH_ALPHA3_DIR="$runtime" \
  AGY2DSH_PRODUCT_PROBE=sonnet AGY2DSH_PRODUCT_MODES=standard \
  AGY2DSH_PRODUCT_AGY_WRAPPER="$scratch/agy-wrapper" AGY2DSH_PRODUCT_TEST_HOME="$scratch/home" \
  AGY2DSH_PRODUCT_ISOLATION_CONFIRMED=1 AGY2DSH_STANDARD_PRODUCT_PROBE="$stage" \
  AGY2DSH_STANDARD_AGY_ROOT="$root" AGY2DSH_STANDARD_AGENTS_MOUNT="$scratch/agents" \
  AGY2DSH_STANDARD_DSH_CREDENTIALS="$vault" AGY2DSH_STANDARD_NATIVE_VAULT_HANDOFF=1 \
  AGY2DSH_STANDARD_ACTIVE_WEB_PATCH="$active_web_patch" AGY2DSH_STANDARD_EXISTING_DEEPSEEK_ROUTE_MODE="$route_mode" \
  AGY2DSH_STANDARD_PRIVATE_RECEIPT="$receipt" \
  /bin/sh -eu -c '
    printf "%s\n" STD_EARLY=namespace-entered
    [ "$(command -v pnpm)" = "$AGY2DSH_EXPECTED_PNPM_SHIM" ] ||
      { printf "%s\n" STD_GATE=pnpm-shim-not-resolved >&2; exit 2; }
    version=$(pnpm --version 2>/dev/null) ||
      { printf "%s\n" STD_GATE=pnpm-shim-execution-failed >&2; exit 2; }
    [ "$version" = 12.26.0 ] ||
      { printf "%s\n" STD_GATE=pnpm-shim-version-mismatch >&2; exit 2; }
    printf "%s\n" STD_EARLY=pnpm-shim-ready
    exec "$@"
  ' agy2dsh-standard "$node_bin" --test --test-name-pattern='real DSH 0.2.3-alpha.3 install' test/dsh-alpha3-plugin-integration.test.mjs || status=$?

if [[ -n $receipt_output ]]; then
  printf 'STD_RECEIPT_EXPORTED=1\n'
elif [[ -s $receipt ]]; then
  while IFS= read -r row; do printf 'STD_RECEIPT %s\n' "$row"; done < "$receipt"
fi
if (( status != 0 )); then printf 'STD_RUNNER_FAIL phase=%s status=%d\n' "$phase" "$status" >&2; fi
exit "$status"
