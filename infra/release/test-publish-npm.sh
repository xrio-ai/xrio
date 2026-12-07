#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks retrying a partial npm release with a stand-in for npm. It makes
# no registry request and never needs a real token.
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() { echo "test-publish-npm.sh: $*" >&2; exit 1; }

mkdir -p "$work/bin" "$work/packages" "$work/home" "$work/fallback"
cat >"$work/bin/npm" <<'NPM'
#!/usr/bin/env bash
set -euo pipefail
[[ $NODE_AUTH_TOKEN == fixture-npm-token ]]
[[ $(<"$NPM_CONFIG_USERCONFIG") == '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}' ]]
[[ $* == *--registry=https://registry.npmjs.org/* ]]
case $1 in
  publish)
    [[ $* == *--ignore-scripts* && $* == *--provenance=false* ]]
    archive=${2##*/}
    echo "$archive" >>"$NPM_CALLS"
    if [[ $archive == xrio-contract-0.1.0.tgz ]]; then exit 1; fi
    if [[ $NPM_STATE == newer ]]; then
      if [[ $* == *--tag=release-0.1.0* ]]; then
        echo "$archive" >>"$NPM_OLDER_UPLOADS"
        exit 0
      fi
      # npm refuses an older implicit latest. An explicit latest would
      # replace the newer version.
      if [[ $* == *--tag=latest* ]]; then echo 0.1.0 >"$NPM_LATEST"; fi
      exit 1
    fi
    [[ $* == *--tag=latest* ]]
    ;;
  view)
    case $3 in
      dist-tags.latest)
        case $NPM_STATE in
          newer) printf '"%s"\n' "$(<"$NPM_LATEST")" ;;
          missing) echo '{"error":{"code":"E404"}}'; exit 1 ;;
          unavailable) echo '{"error":{"code":"E503"}}'; exit 1 ;;
          *) echo '"0.0.9"' ;;
        esac
        ;;
      dist.integrity)
        [[ $2 == xrio-contract@0.1.0 ]]
        printf '"%s"\n' "$NPM_INTEGRITY"
        ;;
      *) exit 1 ;;
    esac
    ;;
  *) exit 1 ;;
esac
NPM
chmod +x "$work/bin/npm"
cat >"$work/fallback/npm" <<'NPM'
#!/usr/bin/env bash
echo "unexpected npm call" >>"$NPM_CALLS"
exit 1
NPM
chmod +x "$work/fallback/npm"
for name in xrio-contract xrio-dev xrio-sdk; do printf '%s\n' "$name" >"$work/packages/$name-0.1.0.tgz"; done
hash=$(openssl dgst -sha512 -binary "$work/packages/xrio-contract-0.1.0.tgz" | openssl base64 -A)

run() {
  local PATH=$work/bin:$PATH
  : >"$work/calls"
  if [[ $(command -v npm) != "$work/bin/npm" ]]; then
    echo "npm did not resolve to the fixture" >"$work/stderr"
    return 1
  fi
  env -i PATH="$PATH" HOME="$work/home" NPM_CONFIG_USERCONFIG=/dev/null NPM_CONFIG_GLOBALCONFIG=/dev/null \
    NPM_CONFIG_REGISTRY=https://registry.invalid/ NPM_CONFIG_OFFLINE=true HTTPS_PROXY=http://127.0.0.1:1 \
    NODE_AUTH_TOKEN="${TOKEN-fixture-npm-token}" NPM_CALLS="$work/calls" NPM_INTEGRITY="$1" \
    NPM_STATE="${2:-older}" NPM_LATEST="$work/latest" NPM_OLDER_UPLOADS="$work/older-uploads" \
    bash "$here/publish-npm.sh" v0.1.0 "$work/packages" >"$work/stdout" 2>"$work/stderr"
}
echo 0.1.1 >"$work/latest"
run "sha512-$hash" newer || { cat "$work/stderr" >&2; fail "could not finish the older release"; }
[[ $(<"$work/older-uploads") == $'xrio-dev-0.1.0.tgz\nxrio-sdk-0.1.0.tgz' ]] ||
  fail "the older archives were not uploaded under their release tag"
[[ $(<"$work/latest") == 0.1.1 ]] || fail "moved latest backward"

run "sha512-$hash" || { cat "$work/stderr" >&2; fail "could not resume a partial release"; }
[[ $(<"$work/calls") == $'xrio-contract-0.1.0.tgz\nxrio-dev-0.1.0.tgz\nxrio-sdk-0.1.0.tgz' ]] ||
  fail "did not publish the packages in order"
if run "sha512-wrong"; then fail "accepted a different archive of the same version"; fi
[[ $(<"$work/calls") == "xrio-contract-0.1.0.tgz" ]] || fail "continued past a different archive"
run "sha512-$hash" missing || fail "could not publish a package with no registry entry"
if run "sha512-$hash" unavailable; then fail "continued without knowing latest"; fi
[[ ! -s $work/calls ]] || fail "attempted an upload after a registry read error"
if TOKEN='' run "sha512-$hash"; then fail "accepted no token"; fi
[[ ! -s $work/calls ]] || fail "called npm without a token"
chmod -x "$work/bin/npm"
if PATH="$work/fallback:$PATH" run "sha512-$hash"; then fail "accepted a non-executable fixture"; fi
[[ $(<"$work/stderr") == "npm did not resolve to the fixture" && ! -s $work/calls ]] ||
  fail "did not reject the non-executable fixture before invoking the publisher"
echo "publish-npm.sh retries matching archives and preserves latest when completing older releases"
