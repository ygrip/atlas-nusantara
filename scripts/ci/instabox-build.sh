#!/usr/bin/env bash
set -euo pipefail

# Install this wrapper outside the checkout; never execute it as root.
if [[ $# -ne 1 || ! "$1" =~ ^[0-9a-f]{40}$ ]]; then
  echo 'usage: instabox-build.sh <current-main-sha>' >&2
  exit 2
fi
if (( EUID == 0 )); then
  echo 'Atlas validation must run as a dedicated unprivileged user.' >&2
  exit 2
fi

# Do not inherit ingress tokens, Git credentials, or deployment settings.
# Keep all writes in a fresh per-run workspace (including HOME and npm cache).
umask 077
work=$(mktemp -d /tmp/atlas-instabox.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/home" "$work/tmp"
env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$work/home" TMPDIR="$work/tmp" \
  CI=true LANG=C.UTF-8 GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 \
  npm_config_cache="$work/npm-cache" PLAYWRIGHT_BROWSERS_PATH="$work/playwright" \
  /usr/bin/timeout --signal=TERM --kill-after=20s 25m /usr/bin/bash --noprofile --norc -s -- "$work" "$1" <<'BUILD'
set -euo pipefail
cd "$1"
expected=$2
node -e 'const [major,minor] = process.versions.node.split(".").map(Number); if (major !== 22 || minor < 12) throw new Error("Node 22.12+ (major 22) required");'
git init -q checkout
cd checkout
git -c credential.helper= fetch --depth=1 --no-tags https://github.com/ygrip/atlas-nusantara.git refs/heads/main
actual=$(git rev-parse --verify 'FETCH_HEAD^{commit}')
if [[ "$actual" != "$expected" ]]; then
  echo 'Requested SHA is no longer the tip of Atlas main; start a fresh validation.' >&2
  exit 2
fi
git -c advice.detachedHead=false checkout --detach "$expected"
test "$(git rev-parse HEAD)" = "$expected"

# Match the hosted validation; the Turnstile site key is public and not a credential.
export VITE_TURNSTILE_SITE_KEY=0x4AAAAAAFpTFqEhiXanSRaa
node scripts/check-committed-secrets.mjs
node scripts/check-deployment-config.mjs
npm ci --no-audit --no-fund
npm run check:locales
npm run check
npm run worker:check
npm test
npm run build
npm run worker:dry-run
# Provision OS packages separately; the job does not need sudo.
npx --no-install playwright install chromium
npx --no-install playwright test --project=chromium --grep '@smoke' --workers=2 --reporter=line
test -f build/index.html
BUILD
