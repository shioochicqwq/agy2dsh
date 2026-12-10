#!/usr/bin/env bash
# Operator-only existing-account smoke. No model request before mount/preflight checks.
set -euo pipefail
set +x
umask 077

if [[ $# != 4 || ! ${AGY2DSH_OPERATOR_APPROVED_EXISTING_LOGIN:-} == 1 ]]; then
  echo 'Usage (explicit operator opt-in required): run-standard-existing-login-host.sh ALPHA3_APP AGY_BIN AGY_LOGIN_HOME DSH_CREDENTIALS_FILE' >&2
  exit 2
fi
stage=${AGY2DSH_STANDARD_PRODUCT_PROBE:-full}
[[ $stage == preflight || $stage == full || $stage == tools ]] || { echo 'Expected preflight, tools or full' >&2; exit 2; }
for cmd in node npm pnpm bwrap python3; do
  command -v "$cmd" >/dev/null || { echo "Missing existing host tool: $cmd" >&2; exit 2; }
done
runtime=$(realpath -e -- "$1")
real_agy=$(realpath -e -- "$2")
login_home=$(realpath -e -- "$3")
root=$(realpath -e -- "$login_home/.gemini")
[[ -r $runtime/node_modules/@deepseek-ai/dsh/lib/bin.js && -x $real_agy ]] ||
  { echo 'Missing preinstalled pinned DSH runtime or executable AGY' >&2; exit 2; }

# Mount destinations must already exist. Do not mkdir or copy anything in the
# owner profile. A symlinked state directory also requires separate inspection.
[[ -d $root/antigravity-cli && -d $root/config/agents &&
   $(realpath -e -- "$root/antigravity-cli") == "$root/antigravity-cli" &&
   $(realpath -e -- "$root/config/agents") == "$root/config/agents" ]] ||
  { echo 'Existing AGY state and writable-config mount destinations required' >&2; exit 2; }

vault=
if [[ $stage != tools ]]; then
  vault=$(realpath -e -- "$4")
  [[ -f $vault && -r $vault ]] || { echo 'Existing native DSH credential source is not readable by DSH' >&2; exit 2; }
fi

corepack_home=${COREPACK_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}/node/corepack}
scratch=$(mktemp -d "${TMPDIR:-/tmp}/agy2dsh-standard-host.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch"/{home,agents,tmp,cache,data,state,run,config,npm-cache,pnpm-home,pnpm-store}
touch "$scratch/home/.agy2dsh-disposable-profile"

# The usual ACP child has a restricted inherited environment. The wrapper
# conveys only known paths, no keys. Preserve the product's compaction hint.
python3 - "$scratch" "$real_agy" "$login_home" "$root" <<'PY'
import pathlib, shlex, sys
d, binary, home, root = sys.argv[1:]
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

# Only generated bridge definition and disposable DSH files are redirected.
# AGY's ordinary native state is writable at its original path; DSH's
# credential vault is resolved through the native loader on a read-only mount.
isolation=(--ro-bind / /
  --dev /dev --proc /proc --die-with-parent
  --bind "$scratch" "$scratch"
  --bind "$root/antigravity-cli" "$root/antigravity-cli"
  --bind "$scratch/agents" "$root/config/agents")
if [[ -n $vault ]]; then isolation+=(--ro-bind "$vault" "$vault"); fi

bwrap "${isolation[@]}" -- env -u DEEPSEEK_API_KEY -u AGY2DSH_PRODUCT_EXISTING_LOGIN_NATIVE_ONLY \
  -u AGY2DSH_TEST_CHROME -u AGY2DSH_TEST_SCREENSHOTS \
  HOME="$scratch/home" TMPDIR="$scratch/tmp" XDG_CACHE_HOME="$scratch/cache" \
  XDG_DATA_HOME="$scratch/data" XDG_STATE_HOME="$scratch/state" XDG_RUNTIME_DIR="$scratch/run" \
  XDG_CONFIG_HOME="$scratch/config" PNPM_HOME="$scratch/pnpm-home" \
  COREPACK_HOME="$corepack_home" COREPACK_ENABLE_NETWORK=0 COREPACK_DEFAULT_TO_LATEST=0 \
  npm_config_cache="$scratch/npm-cache" npm_config_store_dir="$scratch/pnpm-store" npm_config_offline=true \
  AGY_BIN=/nonexistent AGY2DSH_DSH_ALPHA3_DIR="$runtime" \
  AGY2DSH_PRODUCT_PROBE=sonnet AGY2DSH_PRODUCT_MODES=standard \
  AGY2DSH_PRODUCT_AGY_WRAPPER="$scratch/agy-wrapper" AGY2DSH_PRODUCT_TEST_HOME="$scratch/home" \
  AGY2DSH_PRODUCT_ISOLATION_CONFIRMED=1 AGY2DSH_STANDARD_PRODUCT_PROBE="$stage" \
  AGY2DSH_STANDARD_AGY_ROOT="$root" AGY2DSH_STANDARD_AGENTS_MOUNT="$scratch/agents" \
  AGY2DSH_STANDARD_DSH_CREDENTIALS="$vault" \
  node --test --test-name-pattern='real DSH 0.2.3-alpha.3 install' test/dsh-alpha3-plugin-integration.test.mjs
