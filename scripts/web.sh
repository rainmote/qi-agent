#!/bin/sh
# Shared by bb web and the managed launcher. Build in the application checkout,
# but register the invoking directory with the Web Host.
set -eu

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

installed=false
if [ "${1:-}" = --installed ]; then
  installed=true
  shift
fi
case ${1:-} in
  -h|--help)
    printf '%s\n' 'Start the local Web UI [--workspace /absolute/project] [--port 3080]' \
      'The first launch runs npm ci in the application directory. Open the private URL printed by the host.'
    exit 0 ;;
esac

command -v bb >/dev/null 2>&1 || fail 'Install Babashka 1.13+ from https://babashka.org/ and put bb on PATH.'
node_hint='Install node (Node.js 22.12+) and npm from https://nodejs.org/ and check both on PATH.'
command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 || fail "$node_hint"
version=$(node --version) || fail "$node_hint"
version=${version#v}
major=${version%%.*}
minor=${version#*.}
[ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "${minor%%.*}" -ge 12 ]; } || fail "$node_hint"

set -- --workspace "$PWD" "$@"
CDPATH='' cd -P "$(dirname "$0")/.."
if [ "$installed" = false ]; then
  bb tui-build
else
  # The launcher exports only custom homes. Later explicit options still win.
  set -- --config "${QI_AGENT_HOME:-$HOME/.qi-agent}/agent.edn" "$@"
fi
[ -x apps/tui-rs/target/release/qi-agent ] || fail 'Missing Rust executable. Run bb tui-build in the checkout or qi-agent upgrade for a managed install.'

# npm ci removes node_modules. Never auto-replace an existing dependency tree.
if [ ! -e node_modules ] && [ ! -L node_modules ]; then
  printf 'Installing locked Web dependencies in %s (npm ci)...\n' "$PWD"
  npm ci --include=dev --no-audit --no-fund || fail "Web dependency installation failed in $PWD. Check npm's output, then run npm ci --include=dev there and retry."
fi
[ -x node_modules/.bin/vite ] && [ -x node_modules/.bin/tsx ] ||
  fail "Web dependencies are incomplete in $PWD. Run npm ci --include=dev there to replace node_modules, then retry."
npm run web:build
exec node --import tsx apps/web-host/server.ts "$@"
